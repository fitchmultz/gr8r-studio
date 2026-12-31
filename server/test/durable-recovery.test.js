import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { asRecord, parseJson, rec, recs } from '../../cli/json.js';
import { FetchGr8rClient, createGr8rDurableExtension } from '../../extensions/durable/index.js';
import { executeGr8rAction } from '../../extensions/gr8r-action-core.js';
import { context, inputUrl, lastToolResult, prompt, untilClose, workspace } from './durable-fixture.js';

/** @import { Extension, ToolExecutionResult } from '@earendil-works/pi-durable' */
/** @import { Workspace } from './durable-fixture.js' */

/**
 * @typedef {'read'
 *   | 'receipt'
 *   | 'intent'
 *   | 'dropped'
 *   | 'upgraded'
 *   | 'keys-only-downgraded'
 *   | 'never-reached'
 *   | 'probe-failure'
 *   | 'rolled-back-404'
 * } RestartPhase
 */

/** @param {string} directory */
function clearIdempotencyKeys(directory) {
  const db = new DatabaseSync(join(directory, 'state.sqlite'));
  try {
    db.exec('DELETE FROM idempotency_keys');
  } finally {
    db.close();
  }
}

/** @param {RestartPhase} phase @param {boolean} recovering */
function configOverride(phase, recovering) {
  if (phase === 'upgraded' && !recovering) {
    return { authRequired: true };
  }
  if (phase === 'keys-only-downgraded' && recovering) {
    return { authRequired: true, idempotencyKeys: true };
  }
  return;
}

/**
 * Stop at a real scheduling boundary. Harness.close aborts the blocked invocation without settling it;
 * the next open has only SQLite and the server to recover from.
 * @param {Workspace} fixture
 * @param {RestartPhase} phase
 * @param {() => void} [beforeResume]
 */
async function restart(fixture, phase, beforeResume) {
  /** @type {PromiseWithResolvers<void>} */
  const reached = Promise.withResolvers();
  /** @type {Array<{pathname: string; key: string | null; status: number; task: unknown; replay: string | null; payload: Record<string, unknown> | undefined}>} */
  const writes = [];
  /** @type {ToolExecutionResult[]} */
  const results = [];
  let reads = 0;
  let recovering = false;
  let recoveryRequests = 0;
  let hasReceipt = false;

  /** @param {string} pathname @param {Headers} reqHeaders @param {number} status @param {unknown} task @param {string | null} replay @param {unknown} [body] */
  const pushWrite = (pathname, reqHeaders, status, task, replay, body) => {
    const payload = typeof body === 'string' && body !== '' ? asRecord(parseJson(body)) : undefined;
    writes.push({ pathname, key: reqHeaders.get('idempotency-key'), status, task, replay, payload });
  };

  /** @param {AbortSignal | null | undefined} signal */
  const pauseBeforeClose = async signal => {
    reached.resolve();
    await untilClose(signal);
    signal?.throwIfAborted();
  };

  /** @param {string} pathname @param {Response} response @param {Parameters<typeof fetch>[1]} init */
  const handleWriteResponse = async (pathname, response, init) => {
    const task = rec(asRecord(parseJson(await response.clone().text())), 'task');
    pushWrite(pathname, new Headers(init?.headers), response.status, task['key'], response.headers.get('x-idempotent-replay'), init?.body);
    if (recovering) {
      return;
    }
    if (phase === 'dropped') {
      await response.body?.cancel();
      throw new Error('Connection closed before the response arrived');
    }
    if (phase !== 'receipt') {
      await pauseBeforeClose(init?.signal);
    }
  };

  /** @param {Parameters<typeof fetch>[0]} input @param {Parameters<typeof fetch>[1]} init */
  const beforeFetch = async (input, init) => {
    const url = inputUrl(input);
    if (recovering) {
      recoveryRequests += 1;
      if (phase === 'probe-failure' && url.endsWith('/config')) {
        throw new Error('Connection lost during recovery probe');
      }
      return;
    }
    if (phase === 'never-reached' && url.endsWith('/api/tasks') && init?.method === 'POST') {
      pushWrite('/api/tasks', new Headers(init.headers), 0, undefined, null, init.body);
      await pauseBeforeClose(init.signal);
    }
  };

  /** @type {typeof globalThis.fetch} */
  const transport = async (input, init) => {
    await beforeFetch(input, init);
    const { pathname: targetPath } = new URL(inputUrl(input));
    if (recovering && phase === 'rolled-back-404' && targetPath === '/api/idempotency/replay' && init?.method === 'POST') {
      pushWrite(targetPath, new Headers(init.headers), 404, undefined, null, init.body);
      return Response.json({ error: 'not found' }, { status: 404 });
    }
    const response = await fetch(input, init);
    const { pathname } = new URL(response.url);
    const override = pathname === '/api/config' ? configOverride(phase, recovering) : undefined;
    if (override) {
      await response.body?.cancel();
      return Response.json(override);
    }
    if (pathname === '/api/tasks' && init?.method === 'GET') {
      reads += 1;
    }
    if ((pathname === '/api/tasks' || pathname === '/api/idempotency/replay') && init?.method === 'POST') {
      await handleWriteResponse(pathname, response, init);
    }
    return response;
  };

  const install = () => {
    const extension = createGr8rDurableExtension({ ...fixture.options, fetch: transport });
    const tool = extension.tools?.[0];
    assert.ok(tool);
    /** @type {Extension} */
    const instrumented = {
      ...extension,
      tools: [
        {
          ...tool,
          async execute(args, api, ctx) {
            const result = await tool.execute(args, api, ctx);
            assert.equal(result.kind, undefined);
            results.push(result);
            if (recovering) {
              hasReceipt = (await api.memo('gr8r.receipt', ctx)) !== undefined;
            }
            if ((phase === 'receipt' || phase === 'read' || phase === 'dropped') && !recovering) {
              reached.resolve();
              await untilClose(ctx.abortSignal);
            }
            return result;
          },
        },
      ],
    };
    return instrumented;
  };

  const first = await fixture.open(install());
  const submission = await fixture.submit(first.root, phase === 'read' ? { action: 'tasks' } : { action: 'task_create', project: 'AA', title: 'Exactly once' });
  await Promise.race([reached.promise, submission.wait(context).then(() => assert.fail('Tool settled before interruption'))]);
  await first.harness.close(context);
  recovering = true;
  beforeResume?.();
  const second = await fixture.open(install());
  const resumed = await second.harness.submission(submission.id, context);
  assert.ok(resumed);
  assert.equal((await resumed.wait(context)).status, 'done');
  const result = await lastToolResult(second.root);
  return { result, results, reads, writes, recoveryRequests, hasReceipt, ...second };
}

await test('a pre-settlement read repeats after SQLite reopen', async t => {
  const { result, reads } = await restart(await workspace(t), 'read');
  assert.equal(reads, 2);
  assert.equal(result.isError, false);
  assert.match(result.text, /Tasks/u);
});

await test('a saved write receipt replays exactly without resolving the now-invalid endpoint', async t => {
  const fixture = await workspace(t);
  const { result, results, writes, recoveryRequests } = await restart(fixture, 'receipt', () => {
    fixture.options.url = 'not a server URL';
  });
  assert.equal(writes.length, 1);
  assert.equal(recoveryRequests, 0);
  assert.equal(result.isError, false);
  assert.equal(results.length, 2);
  assert.ok(results[0]?.structuredOutput !== undefined);
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(result.content, results[0].output);
});

await test('an interrupted keyed write recovers the original server receipt and task after multi-day downtime', async t => {
  const fixture = await workspace(t);
  const baseNow = Date.now();
  const { result, results, writes, harness, root, hasReceipt } = await restart(fixture, 'intent', () => {
    t.mock.method(Date, 'now', () => baseNow + 14 * 24 * 60 * 60 * 1000);
  });
  assert.equal(results.length, 1, 'the aborted invocation must reject rather than return a synthetic receipt');
  assert.equal(hasReceipt, true);
  assert.equal(result.isError, false, result.text);
  assert.equal(writes.length, 2);
  assert.ok(typeof writes[0]?.key === 'string');
  assert.match(writes[0].key, /^gr8r-durable-[\x21-\x7e]+$/u);
  assert.equal(writes[0].pathname, '/api/tasks');
  assert.equal(writes[1]?.pathname, '/api/idempotency/replay');
  assert.equal(writes[1].key, writes[0].key);
  assert.equal(writes[1].payload?.['method'], 'POST');
  assert.equal(writes[1].payload['path'], '/api/tasks');
  assert.equal(writes[1].replay, 'true');
  assert.equal(writes[0].task, 'AA-201');
  assert.deepEqual(result.details['keys'], ['AA-201']);
  assert.match(await prompt(harness, root), /AA-201.*Exactly once/u);
  assert.deepEqual(
    recs(await fixture.client.request('GET', '/tasks?project=AA'), 'tasks').map(task => task['key']),
    ['AA-201'],
  );
});

await test('a lost first response leaves the write recoverable until the tool settles', async t => {
  const { result, results, writes, hasReceipt } = await restart(await workspace(t), 'dropped');
  assert.equal(results[0]?.isError, true);
  assert.equal(asRecord(results[0].details)['status'], 'uncertain');
  assert.equal(writes.length, 2);
  assert.equal(writes[1]?.replay, 'true');
  assert.equal(result.isError, false);
  assert.deepEqual(result.details['keys'], ['AA-201']);
  assert.equal(hasReceipt, true);
});

await test('a failed recovery probe preserves the transport error and never repeats the write', async t => {
  const { result, writes, hasReceipt } = await restart(await workspace(t), 'probe-failure');
  assert.equal(writes.length, 1);
  assert.equal(hasReceipt, false);
  assert.equal(result.details['status'], 'uncertain');
  assert.match(result.text, /Connection lost during recovery probe/u);
});

await test('a lost subtask response preserves only the confirmed prefix in the receipt and session', async t => {
  const fixture = await workspace(t);
  await fixture.client.request('POST', '/tasks', { project: 'AA', title: 'Release', subtasks: ['Design', 'Build', 'Ship'] });
  let writes = 0;
  const { root, harness } = await fixture.open(
    createGr8rDurableExtension({
      ...fixture.options,
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (init?.method === 'PATCH' && ++writes === 2) {
          await response.body?.cancel();
          throw new Error('Lost second confirmation');
        }
        return response;
      },
    }),
  );
  const submission = await fixture.submit(root, { action: 'subtask_done', keys: ['AA-201'], all: true });
  assert.equal((await submission.wait(context)).status, 'done');
  const result = await lastToolResult(root);
  assert.equal(writes, 2);
  assert.equal(result.isError, true);
  assert.equal(result.details['status'], 'uncertain');
  assert.equal(result.details['outcomeUnknown'], true);
  assert.deepEqual(result.details['keys'], ['AA-201']);
  assert.equal(result.details['count'], 1);
  assert.match(result.text, /1 subtask already completed on AA-201/u);
  assert.match(result.text, /Lost second confirmation/u);
  assert.match(await prompt(harness, root), /AA-201.*Release/u);
});

for (const mode of /** @type {const} */ (['upgraded', 'keys-only-downgraded'])) {
  await test(`an interrupted write needs replay-only idempotency support at both dispatch and recovery: ${mode}`, async t => {
    const fixture = await workspace(t);
    const { result, writes, hasReceipt } = await restart(fixture, mode);
    assert.equal(writes.length, 1);
    assert.equal(result.isError, true);
    assert.equal(result.details['status'], 'uncertain');
    assert.equal(result.details['outcomeUnknown'], true);
    assert.equal(result.details['idempotencyKey'], writes[0]?.key);
    assert.equal(hasReceipt, false);
    assert.ok(result.text.includes(`Inspect ${fixture.client.apiBase}`));
    assert.match(result.text, /outcome is uncertain.*gr8r action "search" or "tasks" before retrying/u);
  });
}

await test('changing GR8R_AGENT prevents replaying an interrupted write under a different identity', async t => {
  const fixture = await workspace(t);
  const { result, writes, recoveryRequests, hasReceipt } = await restart(fixture, 'intent', () => {
    fixture.options.env = { GR8R_AGENT: 'different claimant' };
  });
  assert.equal(writes.length, 1);
  assert.equal(recoveryRequests, 0);
  assert.equal(result.isError, true);
  assert.equal(result.details['status'], 'uncertain');
  assert.equal(hasReceipt, false);
});

await test('endpoint changes or invalid config on resume preserve the uncertain write warning for the original workspace', async t => {
  const changed = await workspace(t);
  const moved = await restart(changed, 'intent', () => {
    changed.options.url = 'https://other.invalid';
  });
  assert.equal(moved.writes.length, 1);
  assert.equal(moved.recoveryRequests, 0);
  assert.equal(moved.result.isError, true);
  assert.equal(moved.result.details['status'], 'uncertain');
  assert.equal(moved.result.details['apiBase'], changed.client.apiBase);
  assert.ok(moved.result.text.includes(`changed from ${changed.client.apiBase} to https://other.invalid/api`));
  assert.ok(moved.result.text.includes(`Inspect ${changed.client.apiBase}`));

  const broken = await workspace(t);
  const invalid = await restart(broken, 'intent', () => {
    broken.options.url = 'not a server URL';
  });
  assert.equal(invalid.writes.length, 1);
  assert.equal(invalid.recoveryRequests, 0);
  assert.equal(invalid.result.isError, true);
  assert.equal(invalid.result.details['status'], 'uncertain');
  assert.equal(invalid.result.details['apiBase'], broken.client.apiBase);
  assert.equal(invalid.result.details['idempotencyKey'], invalid.writes[0]?.key);
  assert.match(invalid.result.text, /configuration is invalid.*GR8R_URL/u);
  assert.ok(invalid.result.text.includes(`Restore or use ${broken.client.apiBase}`));
  assert.match(invalid.result.text, /verify state there.*before retrying/u);
});

await test('rejected recovery credentials cannot turn a committed write into a no-change receipt', async t => {
  const fixture = await workspace(t);
  const { result, writes, hasReceipt } = await restart(fixture, 'intent', () => {
    fixture.options.token = 'revoked';
  });
  assert.equal(writes.length, 2);
  assert.equal(writes[0]?.task, 'AA-201');
  assert.equal(result.isError, true);
  assert.doesNotMatch(result.text, /No changes made/u);
  assert.equal(result.details['status'], 'uncertain');
  assert.equal(result.details['apiBase'], fixture.client.apiBase);
  assert.ok(result.text.includes(`Inspect ${fixture.client.apiBase}`));
  assert.equal(hasReceipt, false);
});

await test('an interrupted write fails closed without duplicating on replay-only 404 (idempotency_miss, never-reached, or rolled-back server)', async t => {
  /** @param {Awaited<ReturnType<typeof restart>>} run @param {Workspace} fixture @param {string[]} expectedKeys */
  async function assertFailClosed404(run, fixture, expectedKeys) {
    assert.equal(run.writes.length, 2);
    assert.equal(run.writes[0]?.pathname, '/api/tasks');
    assert.equal(run.writes[1]?.pathname, '/api/idempotency/replay');
    assert.equal(run.writes[1].key, run.writes[0].key);
    assert.equal(run.writes[1].status, 404);
    assert.equal(run.writes[1].replay, null);
    assert.equal(run.result.isError, true);
    assert.equal(run.result.details['status'], 'uncertain');
    assert.equal(run.result.details['outcomeUnknown'], true);
    assert.equal(run.hasReceipt, false);
    assert.deepEqual(
      recs(await fixture.client.request('GET', '/tasks?project=AA'), 'tasks').map(task => task['key']),
      expectedKeys,
    );
  }

  const evictedFixture = await workspace(t);
  const evicted = await restart(evictedFixture, 'intent', () => clearIdempotencyKeys(evictedFixture.directory));
  await assertFailClosed404(evicted, evictedFixture, ['AA-201']);
  assert.match(evicted.result.text, /no stored receipt/iu);
  assert.ok(evicted.result.text.includes(`Inspect ${evictedFixture.client.apiBase}`));

  const neverReachedFixture = await workspace(t);
  const neverReached = await restart(neverReachedFixture, 'never-reached');
  assert.equal(neverReached.writes[0]?.status, 0);
  await assertFailClosed404(neverReached, neverReachedFixture, []);
  assert.match(neverReached.result.text, /no stored receipt/iu);

  const rolledBackFixture = await workspace(t);
  const rolledBack = await restart(rolledBackFixture, 'rolled-back-404', () => clearIdempotencyKeys(rolledBackFixture.directory));
  await assertFailClosed404(rolledBack, rolledBackFixture, ['AA-201']);
});

await test('executeGr8rAction rejects replayOnly without an idempotencyKey or on subtask_done before any HTTP request', async () => {
  let requests = 0;
  const client = new FetchGr8rClient({
    url: 'https://example.invalid',
    token: 'test',
    env: {},
    fetch: () => {
      requests += 1;
      return Promise.reject(new Error('unexpected HTTP request'));
    },
  });
  await assert.rejects(
    executeGr8rAction({ action: 'task_create', project: 'AA', title: 'No key' }, client, () => undefined, { replayOnly: true }),
    { name: 'TypeError', message: /replayOnly requires a non-empty idempotencyKey/u },
  );
  await assert.rejects(
    executeGr8rAction({ action: 'task_create', project: 'AA', title: 'Blank key' }, client, () => undefined, {
      idempotencyKey: '   ',
      replayOnly: true,
    }),
    { name: 'TypeError', message: /replayOnly requires a non-empty idempotencyKey/u },
  );
  await assert.rejects(
    executeGr8rAction({ action: 'subtask_done', keys: ['AA-201'], all: true }, client, () => undefined, {
      idempotencyKey: 'idem-subtask-1',
      replayOnly: true,
    }),
    { name: 'Error', message: /subtask_done does not support replay-only recovery/u },
  );
  assert.equal(requests, 0);
});
