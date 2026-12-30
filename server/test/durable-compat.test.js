import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { asRecord, isOutcomeUnknown, parseJson, rec, recs, str } from '../../cli/json.js';
import { FetchGr8rClient, GR8R_SECTION_KEY, createGr8rDurableExtension, createGr8rDurableExtensionWithPrimitives } from '../../extensions/durable/index.js';
import { executeGr8rAction } from '../../extensions/gr8r-action-core.js';
import { startServer } from '../server.js';

/** @import { TestContext } from 'node:test' */
/** @import { JsonObject, Conversation, Extension, ToolExecutionResult, Harness as DurableHarness } from '@earendil-works/pi-durable' */
/** @import { ExecutionEnv } from '@earendil-works/pi-durable/env' */
/** @import { DurableOptions } from '../../extensions/durable/core.js' */
/** @typedef {Awaited<ReturnType<typeof workspace>>} Workspace */

const { BACKGROUND_CONTEXT: context } = await import('@earendil-works/chord/context');
const { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } = await import('@earendil-works/pi-ai');
const { Harness, ProviderDoc, createRegistry } = await import('@earendil-works/pi-durable');
const { FileError } = await import('@earendil-works/pi-durable/env');
const { NodeExecutionEnv } = await import('@earendil-works/pi-durable/env/node');
const { openNodeSqliteStorage } = await import('@earendil-works/pi-durable/storage/sqlite/node');

await test('Roam facets and shared action modules have no runtime or loader dependencies on other Pi hosts', async () => {
  const paths = [
    'extensions/durable/http-client.js',
    'extensions/durable/core.js',
    'roam/plugin.ts',
    'roam/worker.ts',
    'roam/web.tsx',
    'roam/messages.ts',
    'roam/card-data.ts',
    'roam/gr8r-card.tsx',
    'extensions/gr8r-schema.js',
    'extensions/gr8r-action-args.js',
    'extensions/gr8r-action-core.js',
    'extensions/gr8r-action-format.js',
    'extensions/gr8r-shared.js',
    'cli/client-helpers.js',
    'cli/task-format.js',
    'cli/json.js',
  ];
  for (const path of paths) {
    const source = await readFile(new URL('../../' + path, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\bimport\s*(?:\(|\.\s*meta\b)|\b__(?:dirname|filename)\b/u, path);
    assert.doesNotMatch(source, /['"](?:node:|@earendil-works\/pi-(?:coding-agent|tui|durable)\b|(?:@sinclair\/)?typebox\b)/u, path);
  }
});

/** @param {TestContext} t @param {string} [project] */
async function workspace(t, project = 'AA') {
  const directory = await mkdtemp(join(tmpdir(), 'gr8r-durable-'));
  const token = 'durable-local-test';
  const server = await startServer({ dataFile: join(directory, 'state.sqlite'), distDir: directory, token, trustBootstrap: 'none' });
  const url = 'http://127.0.0.1:' + String(server.port);
  const options = { url, token, env: {} };
  const client = new FetchGr8rClient(options);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  /** @type {DurableHarness | undefined} */
  let current;
  /** @type {unknown[]} */
  const reports = [];
  t.after(async () => {
    await current?.close(context);
    await server.close();
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(reports, []);
  });

  /** @param {Extension} [extension] @param {ExecutionEnv} [env] */
  async function open(extension = createGr8rDurableExtension(options), env) {
    await current?.close(context);
    const registry = createRegistry();
    registry.install(extension);
    const storage = await openNodeSqliteStorage(join(directory, 'session.sqlite'));
    const harness = await Harness.open(
      storage,
      { models, registry, ...(env ? { env: () => env } : {}), onReport: report => reports.push(report.error) },
      context,
    );
    current = harness;
    const root = await harness.root(context, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
    harness.resume();
    return { harness, root };
  }

  /** @param {Conversation} conversation @param {JsonObject} args */
  async function submit(conversation, args) {
    const toolCall = fauxToolCall('gr8r', args);
    faux.setResponses([fauxAssistantMessage([toolCall], { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
    return conversation.submit({ type: 'input', content: 'Run Gr8r' }, context);
  }

  /** @param {Conversation} conversation @param {JsonObject} args */
  async function call(conversation, args) {
    const submission = await submit(conversation, args);
    assert.equal((await submission.wait(context)).status, 'done');
    const result = await lastToolResult(conversation);
    assert.equal(result.isError, false, result.text);
    return result;
  }

  await client.request('POST', '/projects', { key: project, name: 'Project ' + project });
  return { options, client, open, submit, call, directory };
}

/** @param {Conversation} conversation */
async function lastToolResult(conversation) {
  const { messages } = await conversation.context(context);
  const result = messages.findLast(message => message.role === 'toolResult');
  assert.ok(result);
  assert.equal(result.toolName, 'gr8r');
  const text = result.content.map(part => (part.type === 'text' ? part.text : '')).join('\n');
  return { text, content: result.content, isError: result.isError, details: asRecord(result.details) };
}

/** @param {DurableHarness} harness @param {Conversation} conversation */
async function prompt(harness, conversation) {
  const agent = await conversation.agent(context);
  const section = agent.sections.find(item => item.key === GR8R_SECTION_KEY);
  assert.ok(section);
  const rendered = await section.render({ read: harness, conversationId: conversation.id, agent, shown: {}, env: undefined }, context);
  assert.ok(rendered !== undefined);
  return rendered;
}

await test('Roam can distinguish a missing task from an unconfirmed write in a Durable receipt', async t => {
  const { open, submit, client } = await workspace(t);
  const { root } = await open();
  const submission = await submit(root, { action: 'task_view', keys: ['AA-404'] });
  await submission.wait(context);
  const result = await lastToolResult(root);
  assert.equal(result.isError, true);
  assert.equal(result.details['httpStatus'], 404);
  assert.equal(result.details['apiBase'], client.apiBase);
  assert.equal(result.details['outcomeUnknown'], undefined);
});

await test('a real Durable conversation manages tasks, claims, comments, subtasks, docs, and bounded pages', async t => {
  const { open, call, client } = await workspace(t);
  const { root, harness } = await open();
  /** @param {JsonObject} args */
  const run = args => call(root, args);
  assert.match((await run({ action: 'status' })).text, /connected/u);
  assert.match((await run({ action: 'projects' })).text, /Project AA/u);
  const keys = ['AA-201'];
  const created = await run({ action: 'task_create', project: 'AA', title: 'First task', subtasks: ['Design', 'Build'] });
  assert.deepEqual(created.details['keys'], keys);
  assert.equal(created.details['apiBase'], client.apiBase);
  await run({ action: 'task_create', project: 'AA', title: 'Second task' });
  const first = await run({ action: 'tasks', project: 'AA', limit: 1 });
  assert.equal(first.details['count'], 2);
  assert.deepEqual(first.details['page'], { offset: 0, shownLines: 1, totalLines: 2 });
  assert.equal(first.details['nextOffset'], 1);
  assert.equal(first.details['truncated'], true);
  assert.match(first.text, /Continue with gr8r\(.*"offset":1/u);
  const last = await run({ action: 'tasks', project: 'AA', offset: 1, limit: 1 });
  assert.match(last.text, /Second task/u);
  assert.deepEqual(last.details['page'], { offset: 1, shownLines: 1, totalLines: 2 });
  assert.equal(last.details['nextOffset'], undefined);
  assert.equal(last.details['truncated'], undefined);
  assert.match((await run({ action: 'search', query: 'First task' })).text, /Task AA-201/u);
  await run({ action: 'task_claim', keys, ttlMs: 60000 });
  const session = await harness.snapshot(ProviderDoc, root.id, context);
  assert.ok(session?.sessionId !== undefined);
  const claimed = rec(await client.request('GET', '/tasks/AA-201'), 'task');
  assert.equal(claimed['claimedSessionId'], session.sessionId);
  assert.match(str(claimed, 'claimedBy'), /^pi:/u);
  await run({ action: 'task_release', keys, status: 'todo' });
  assert.doesNotMatch(await prompt(harness, root), /AA-201/u);
  const comment = await run({ action: 'comment_add', keys, text: 'Please confirm', needsOwner: true });
  const commentId = /Posted comment (\S+)/u.exec(comment.text)?.[1];
  assert.ok(commentId !== undefined);
  assert.match((await run({ action: 'inbox', unread: true })).text, /Please confirm/u);
  await run({ action: 'comment_update', keys, commentId, text: 'Confirmed', needsOwner: false });
  assert.match((await run({ action: 'task_view', keys })).text, /Confirmed/u);
  assert.match((await run({ action: 'subtask_done', keys, targets: ['1'] })).text, /1\/2 done/u);
  assert.match((await run({ action: 'subtask_done', keys, all: true })).text, /2\/2 done/u);
  const batch = ['AA-201', 'AA-202'];
  assert.deepEqual((await run({ action: 'task_update', keys: batch, priority: 'high' })).details['keys'], batch);
  assert.match((await run({ action: 'task_done', keys })).text, /AA-201 \[done\]/u);
  assert.match((await run({ action: 'task_cancel', keys: ['AA-202'] })).text, /AA-202 \[canceled\]/u);
  const doc = await run({ action: 'doc_upsert', project: 'AA', title: 'Guide', body: 'Draft' });
  const edited = await run({ action: 'doc_upsert', project: 'AA', doc: 'guide', body: '🌲'.repeat(16000) + 'end' });
  assert.deepEqual(edited.details['keys'], doc.details['keys']);
  const view = await run({ action: 'doc_view', project: 'AA', doc: 'guide' });
  assert.ok(Buffer.byteLength(view.text) < 48 * 1024);
  assert.match(view.text, /Continue with gr8r\(.*"offset":1/u);
  assert.match((await run({ action: 'doc_view', project: 'AA', doc: 'guide', offset: 1 })).text, /end/u);
});

await test('without ProviderDoc, claim identities survive reopening but differ between forks and SQLite stores', async t => {
  const { defineDoc, defineExtension, defineTool, section } = await import('@earendil-works/pi-durable');
  const primitives = { defineDoc, defineExtension, defineTool, section };
  /** @param {Workspace} fixture */
  const open = fixture => fixture.open(createGr8rDurableExtensionWithPrimitives(primitives, fixture.options));
  /** @param {Workspace} fixture @param {Conversation} conversation */
  async function claim(fixture, conversation) {
    const created = await fixture.client.request('POST', '/tasks', { project: 'AA', title: 'Claim check' });
    const key = str(rec(created, 'task'), 'key');
    await fixture.call(conversation, { action: 'task_claim', keys: [key] });
    const claimed = rec(await fixture.client.request('GET', '/tasks/' + key), 'task');
    const identity = str(claimed, 'claimedSessionId');
    assert.notEqual(identity, '');
    return identity;
  }
  const alpha = await workspace(t);
  const { root } = await open(alpha);
  const original = await claim(alpha, root);
  const at = (await root.context(context)).entries.at(-1);
  assert.ok(at);
  const child = await root.fork(at.id, { ownership: { kind: 'ownerless' } }, context);
  const forked = await claim(alpha, child);
  assert.notEqual(forked, original);
  assert.equal(await claim(alpha, (await open(alpha)).root), original);
  const beta = await workspace(t);
  const independent = await claim(beta, (await open(beta)).root);
  assert.notEqual(independent, original);
});

await test('an oversized first row advances the page without splitting a UTF-8 character', async t => {
  const fixture = await workspace(t);
  const tasks = [
    { key: 'AA-201', title: 'First', status: '🌲'.repeat(16000) },
    { key: 'AA-202', title: 'Second', status: 'todo' },
  ];
  const extension = createGr8rDurableExtension({ ...fixture.options, fetch: () => Promise.resolve(Response.json({ tasks, rev: 1 })) });
  const { root } = await fixture.open(extension);
  const first = await fixture.call(root, { action: 'tasks' });
  assert.ok(first.text.isWellFormed());
  assert.ok(Buffer.byteLength(first.text) < 48 * 1024);
  assert.match(first.text, /🌲… \[truncated\]\n\[Continue with gr8r\(.*"offset":1/u);
  assert.deepEqual(first.details['keys'], ['AA-201']);
  assert.match((await fixture.call(root, { action: 'tasks', offset: 1 })).text, /Second/u);
});

await test('as-of fork changes and switching workspaces cannot alter or expose the parent prompt', async t => {
  const alpha = await workspace(t);
  const beta = await workspace(t);
  const { harness, root } = await alpha.open();
  await alpha.call(root, { action: 'task_create', project: 'AA', title: 'Alpha only' });
  const head = (await root.context(context)).entries.at(-1);
  assert.ok(head);
  await alpha.call(root, { action: 'task_create', project: 'AA', title: 'After the fork point' });
  const fork = await root.fork(head.id, { ownership: { kind: 'ownerless' } }, context);
  assert.match(await prompt(harness, fork), /AA-201.*Alpha only/u);
  assert.doesNotMatch(await prompt(harness, fork), /After the fork point/u);
  await alpha.call(fork, { action: 'task_done', keys: ['AA-201'] });
  assert.doesNotMatch(await prompt(harness, fork), /Alpha only|AA-201/u);
  assert.match(await prompt(harness, root), /AA-201.*Alpha only/u);
  const switched = await alpha.open(createGr8rDurableExtension(beta.options));
  assert.doesNotMatch(await prompt(switched.harness, switched.root), /Alpha only|AA-201/u);
  await alpha.call(switched.root, { action: 'task_create', project: 'AA', title: 'Beta only' });
  const betaPrompt = await prompt(switched.harness, switched.root);
  assert.match(betaPrompt, /AA-201.*Beta only/u);
  assert.doesNotMatch(betaPrompt, /Alpha only/u);
  const original = await alpha.open();
  assert.match(await prompt(original.harness, original.root), /AA-201.*Alpha only/u);
  assert.doesNotMatch(await prompt(original.harness, original.root), /Beta only/u);
});

/** @param {AbortSignal | null | undefined} signal */
async function untilClose(signal) {
  assert.ok(signal);
  if (!signal.aborted) {
    await once(signal, 'abort');
  }
}

/**
 * @typedef {'read' | 'receipt' | 'intent' | 'dropped' | 'legacy' | 'upgraded' | 'downgraded' | 'keys-only' | 'keys-only-downgraded' | 'never-reached' | 'probe-failure'} RestartPhase
 */

/** @param {RestartPhase} phase @param {boolean} recovering */
function configOverride(phase, recovering) {
  if (phase === 'legacy' || (phase === 'upgraded' && !recovering) || (phase === 'downgraded' && recovering)) {
    return { authRequired: true };
  }
  if (phase === 'keys-only' || (phase === 'keys-only-downgraded' && recovering)) {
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
    writes.push({
      pathname,
      key: reqHeaders.get('idempotency-key'),
      status,
      task,
      replay,
      payload,
    });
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
  const fixture = await workspace(t);
  const { result, reads } = await restart(fixture, 'read');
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

await test('an interrupted keyed write recovers the original server receipt and task after SQLite reopen', async t => {
  const fixture = await workspace(t);
  const { result, results, writes, harness, root, hasReceipt } = await restart(fixture, 'intent');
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
  assert.deepEqual(result.details['keys'], [writes[0].task]);
  assert.match(await prompt(harness, root), /AA-201.*Exactly once/u);
  assert.deepEqual(
    recs(await fixture.client.request('GET', '/tasks?project=AA'), 'tasks').map(task => task['key']),
    ['AA-201'],
  );
});

await test('a failed recovery probe preserves the transport error and never repeats the write', async t => {
  const { result, writes, hasReceipt } = await restart(await workspace(t), 'probe-failure');
  assert.equal(writes.length, 1);
  assert.equal(hasReceipt, false);
  assert.equal(result.details['status'], 'uncertain');
  assert.match(result.text, /Connection lost during recovery probe/u);
});

await test('idempotency probes distinguish unsupported servers from aborts and temporary failures', async () => {
  const client = new FetchGr8rClient({
    url: 'https://example.invalid',
    env: {},
    fetch: () => Promise.resolve(new Response('Unavailable', { status: 503 })),
  });
  await assert.rejects(client.supportsIdempotencyKeys(AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(client.supportsIdempotencyReplayOnly(AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(client.supportsIdempotencyKeys(), /503/u);
  await assert.rejects(client.supportsIdempotencyReplayOnly(), /503/u);
  for (const status of [200, 404, 405]) {
    const legacy = new FetchGr8rClient({
      url: 'https://example.invalid',
      env: {},
      fetch: () => Promise.resolve(Response.json({}, { status })),
    });
    assert.equal(await legacy.supportsIdempotencyKeys(), false);
    assert.equal(await legacy.supportsIdempotencyReplayOnly(), false);
  }
  const keysOnly = new FetchGr8rClient({
    url: 'https://example.invalid',
    env: {},
    fetch: () => Promise.resolve(Response.json({ idempotencyKeys: true })),
  });
  assert.equal(await keysOnly.supportsIdempotencyKeys(), true);
  assert.equal(await keysOnly.supportsIdempotencyReplayOnly(), false);
  const replayOnlyWithoutKeys = new FetchGr8rClient({
    url: 'https://example.invalid',
    env: {},
    fetch: () => Promise.resolve(Response.json({ idempotencyReplayOnly: true })),
  });
  assert.equal(await replayOnlyWithoutKeys.supportsIdempotencyKeys(), false);
  assert.equal(await replayOnlyWithoutKeys.supportsIdempotencyReplayOnly(), false);
  const full = new FetchGr8rClient({
    url: 'https://example.invalid',
    env: {},
    fetch: () => Promise.resolve(Response.json({ idempotencyKeys: true, idempotencyReplayOnly: true })),
  });
  assert.equal(await full.supportsIdempotencyKeys(), true);
  assert.equal(await full.supportsIdempotencyReplayOnly(), true);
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

for (const mode of /** @type {const} */ (['legacy', 'upgraded', 'downgraded', 'keys-only', 'keys-only-downgraded'])) {
  await test('an interrupted write needs replay-only idempotency support at both dispatch and recovery: ' + mode, async t => {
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

await test('an interrupted keyed write still recovers via replay-only after multi-day idle downtime', async t => {
  const fixture = await workspace(t);
  const { result, writes, hasReceipt } = await restart(fixture, 'intent', () => {
    const now = Date.now;
    t.mock.method(Date, 'now', () => now() + 14 * 24 * 60 * 60 * 1000);
  });
  assert.equal(writes.length, 2);
  assert.equal(writes[0]?.pathname, '/api/tasks');
  assert.equal(writes[1]?.pathname, '/api/idempotency/replay');
  assert.equal(writes[1].key, writes[0].key);
  assert.equal(writes[1].replay, 'true');
  assert.equal(result.isError, false, result.text);
  assert.equal(hasReceipt, true);
  assert.deepEqual(result.details['keys'], ['AA-201']);
  assert.deepEqual(
    recs(await fixture.client.request('GET', '/tasks?project=AA'), 'tasks').map(task => task['key']),
    ['AA-201'],
  );
});

await test('an interrupted write fails closed without duplicating when replay-only receives 404 idempotency_miss', async t => {
  const evictedFixture = await workspace(t);
  const evicted = await restart(evictedFixture, 'intent', () => {
    const db = new DatabaseSync(join(evictedFixture.directory, 'state.sqlite'));
    try {
      db.exec('DELETE FROM idempotency_keys');
    } finally {
      db.close();
    }
  });
  assert.equal(evicted.writes.length, 2);
  assert.equal(evicted.writes[0]?.pathname, '/api/tasks');
  assert.equal(evicted.writes[1]?.pathname, '/api/idempotency/replay');
  assert.equal(evicted.writes[1].key, evicted.writes[0].key);
  assert.equal(evicted.writes[1].status, 404);
  assert.equal(evicted.writes[1].replay, null);
  assert.equal(evicted.result.isError, true);
  assert.equal(evicted.result.details['status'], 'uncertain');
  assert.equal(evicted.result.details['outcomeUnknown'], true);
  assert.equal(evicted.hasReceipt, false);
  assert.match(evicted.result.text, /no stored receipt/iu);
  assert.ok(evicted.result.text.includes(`Inspect ${evictedFixture.client.apiBase}`));
  assert.deepEqual(
    recs(await evictedFixture.client.request('GET', '/tasks?project=AA'), 'tasks').map(task => task['key']),
    ['AA-201'],
  );

  const neverReachedFixture = await workspace(t);
  const neverReached = await restart(neverReachedFixture, 'never-reached');
  assert.equal(neverReached.writes.length, 2);
  assert.equal(neverReached.writes[0]?.pathname, '/api/tasks');
  assert.equal(neverReached.writes[0].status, 0);
  assert.equal(neverReached.writes[1]?.pathname, '/api/idempotency/replay');
  assert.equal(neverReached.writes[1].key, neverReached.writes[0].key);
  assert.equal(neverReached.writes[1].status, 404);
  assert.equal(neverReached.writes[1].replay, null);
  assert.equal(neverReached.result.isError, true);
  assert.equal(neverReached.result.details['status'], 'uncertain');
  assert.equal(neverReached.result.details['outcomeUnknown'], true);
  assert.equal(neverReached.hasReceipt, false);
  assert.match(neverReached.result.text, /no stored receipt/iu);
  assert.deepEqual(recs(await neverReachedFixture.client.request('GET', '/tasks?project=AA'), 'tasks'), []);
});

/** @param {Parameters<typeof fetch>[0]} input */
function inputUrl(input) {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

await test('FetchGr8rClient.taskViews aborts sibling fetches on failure and reports the first error in argument order', async () => {
  /** @type {Map<string, PromiseWithResolvers<Response>>} */
  const pending = new Map();
  /** @type {PromiseWithResolvers<void>} */
  const hangAborted = Promise.withResolvers();
  /** @type {string[]} */
  const requested = [];
  const client = new FetchGr8rClient({
    url: 'https://example.invalid',
    token: 'test',
    env: {},
    fetch: (input, init) => {
      const key = inputUrl(input).split('/').at(-1) ?? '';
      requested.push(key);
      if (key === 'hang') {
        return new Promise((_resolve, reject) => {
          const signal = init?.signal;
          const abort = () => {
            hangAborted.resolve();
            reject(new DOMException('Aborted', 'AbortError'));
          };
          if (signal?.aborted === true) {
            abort();
            return;
          }
          signal?.addEventListener('abort', abort, { once: true });
        });
      }
      /** @type {PromiseWithResolvers<Response>} */
      const deferred = Promise.withResolvers();
      pending.set(key, deferred);
      if (pending.has('a') && pending.has('b')) {
        pending.get('b')?.resolve(Response.json({ rev: 2 }));
        pending.get('a')?.resolve(Response.json({ rev: 1 }));
        pending.clear();
      }
      if (pending.has('first') && pending.has('second') && requested.includes('hang')) {
        pending.get('second')?.resolve(Response.json({ error: 'second' }, { status: 404 }));
        pending.get('first')?.resolve(Response.json({ error: 'first' }, { status: 404 }));
      }
      return deferred.promise;
    },
  });

  assert.deepEqual(await client.taskViews(['a', 'b']), [{ rev: 1 }, { rev: 2 }]);
  await assert.rejects(client.taskViews(['first', 'second', 'hang', '\ud800', 'fifth', 'sixth', 'batch2']), {
    status: 404,
    message: 'first',
  });
  await hangAborted.promise;
  assert.equal(requested.includes('batch2'), false);
});

await test('after an endpoint change, interrupted writes direct verification to the original workspace', async t => {
  const alpha = await workspace(t);
  const beta = await workspace(t, 'BB');
  const { result, writes, recoveryRequests } = await restart(alpha, 'intent', () => {
    alpha.options.url = beta.options.url;
  });
  assert.equal(writes.length, 1);
  assert.equal(recoveryRequests, 0);
  assert.equal(result.isError, true);
  assert.equal(result.details['status'], 'uncertain');
  assert.equal(result.details['apiBase'], alpha.client.apiBase);
  assert.ok(result.text.includes(`changed from ${alpha.client.apiBase} to ${beta.client.apiBase}`));
  assert.ok(result.text.includes(`Inspect ${alpha.client.apiBase}`));
});

await test('an invalid endpoint on resume preserves the uncertain write warning and original operation', async t => {
  const fixture = await workspace(t);
  const { result, writes, recoveryRequests } = await restart(fixture, 'intent', () => {
    fixture.options.url = 'not a server URL';
  });
  assert.equal(writes.length, 1);
  assert.equal(recoveryRequests, 0);
  assert.equal(result.isError, true);
  assert.equal(result.details['status'], 'uncertain');
  assert.equal(result.details['apiBase'], fixture.client.apiBase);
  assert.equal(result.details['idempotencyKey'], writes[0]?.key);
  assert.match(result.text, /configuration is invalid.*GR8R_URL/u);
  assert.ok(result.text.includes(`Restore or use ${fixture.client.apiBase}`));
  assert.match(result.text, /verify state there.*before retrying/u);
});

await test('server URLs accept browser fragments but reject query strings and non-HTTP protocols', () => {
  for (const url of ['https://example.invalid?workspace=one', 'ftp://example.invalid']) {
    assert.throws(() => new FetchGr8rClient({ url, env: {} }), /Invalid Gr8r server URL.*omit query strings/u);
  }
  assert.equal(new FetchGr8rClient({ url: 'https://example.invalid/#workspace', env: {} }).apiBase, 'https://example.invalid/api');
  assert.equal(new FetchGr8rClient({ url: 'https://example.invalid/workspace/api#tasks', env: {} }).apiBase, 'https://example.invalid/workspace/api');
});

await test('credentials embedded in server URLs are rejected without echoing secrets', () => {
  for (const url of ['https://private-user@example.invalid', 'https://:private-password@example.invalid']) {
    assert.throws(
      () => new FetchGr8rClient({ url, env: {} }),
      error => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /GR8R_TOKEN/u);
        assert.doesNotMatch(error.message, /private-|example\.invalid/u);
        return true;
      },
    );
  }
});

await test('invalid GR8R_URL returns an actionable error without dispatching a write', async t => {
  const fixture = await workspace(t);
  const extension = createGr8rDurableExtension({ env: { GR8R_URL: 'not a server URL' } });
  const { root } = await fixture.open(extension);
  const submission = await fixture.submit(root, { action: 'task_create', project: 'AA', title: 'Never sent' });
  assert.equal((await submission.wait(context)).status, 'done');
  const result = await lastToolResult(root);
  assert.equal(result.isError, true);
  assert.match(result.text, /task_create failed: .*GR8R_URL.*https?:\/\//u);
  assert.match(result.text, /No changes made/u);
});

await test('fetch rejects an HTML write response even with HTTP 200, distinguishing pre-dispatch aborts', async () => {
  const client = new FetchGr8rClient({
    token: 'local',
    env: {},
    url: 'https://example.invalid',
    fetch: () => Promise.resolve(new Response('<html>', { headers: { 'content-type': 'text/html' } })),
  });
  await assert.rejects(client.request('POST', '/tasks', {}), error => {
    assert.equal(isOutcomeUnknown(error), true);
    assert.match(String(error), /Invalid JSON.*text\/html/u);
    return true;
  });
  await assert.rejects(client.request('POST', '/tasks', {}, AbortSignal.abort()), error => !isOutcomeUnknown(error));
});

await test('config failures report access, endpoint, and timeout problems without blaming tool inputs', async t => {
  const fixture = await workspace(t);
  const responses = [
    () => Promise.resolve(Response.json({ authRequired: true })),
    () => Promise.resolve(new Response('<html>', { headers: { 'content-type': 'text/html' } })),
    () => Promise.reject(new DOMException('Timed out', 'TimeoutError')),
  ];
  const { root } = await fixture.open(createGr8rDurableExtension({ env: {}, url: fixture.options.url, fetch: () => responses.shift()?.() ?? assert.fail() }));
  for (const expected of [/GR8R_TOKEN/u, /text\/html.*GR8R_URL/su, /Timed out.*gr8r status/su]) {
    const submission = await fixture.submit(root, { action: 'projects' });
    await submission.wait(context);
    const result = await lastToolResult(root);
    assert.equal(result.isError, true);
    assert.match(result.text, expected);
    assert.doesNotMatch(result.text, /Correct the inputs/u);
  }
});

await test('worker config fills missing URL and token independently without sending a token to the default URL', async t => {
  const fixture = await workspace(t);
  /** @type {string[]} */
  const calls = [];
  const executionEnv = new NodeExecutionEnv({ cwd: fixture.directory });
  executionEnv.readTextFile = path => {
    calls.push(path);
    return Promise.resolve({ ok: true, value: JSON.stringify(fixture.options) });
  };
  const { root } = await fixture.open(createGr8rDurableExtension({ env: {}, defaultUrl: 'https://example.invalid' }), executionEnv);
  assert.match((await fixture.call(root, { action: 'projects' })).text, /Project AA/u);

  const tokenOverride = await FetchGr8rClient.create(
    {
      env: { GR8R_TOKEN: 'unpaired-env-token' },
      fetch: (input, init) => {
        assert.equal(input, fixture.options.url + '/api/projects');
        assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${fixture.options.token}`);
        return Promise.resolve(Response.json({ projects: [] }));
      },
    },
    executionEnv,
    context,
  );
  assert.equal(tokenOverride.apiBase, fixture.options.url + '/api');
  assert.ok(Array.isArray((await tokenOverride.request('GET', '/projects'))['projects']));

  // A token without a URL in either source still must not be sent to DEFAULT_URL.
  const missingConfig = new NodeExecutionEnv({ cwd: fixture.directory });
  missingConfig.readTextFile = () => Promise.resolve({ ok: false, error: new FileError('not_found', 'Missing') });
  let fetchCalls = 0;
  await assert.rejects(
    FetchGr8rClient.create(
      {
        env: { GR8R_TOKEN: 'worker-secret-token' },
        fetch: () => {
          fetchCalls += 1;
          return Promise.resolve(Response.json({ rev: 1, projects: [] }));
        },
      },
      missingConfig,
      context,
    ),
    /Gr8r token has no server URL/u,
  );
  assert.throws(() => new FetchGr8rClient({ token: 'worker-secret-token', env: {} }), /Gr8r token has no server URL/u);
  assert.equal(fetchCalls, 0);

  // An orphaned config token is not sent to a fallback URL.
  const tokenOnlyConfigEnv = new NodeExecutionEnv({ cwd: fixture.directory });
  tokenOnlyConfigEnv.readTextFile = () => Promise.resolve({ ok: true, value: JSON.stringify({ url: '', token: 'saved-config-token' }) });
  await assert.rejects(FetchGr8rClient.create({ env: {} }, tokenOnlyConfigEnv, context), /Gr8r token has no server URL/u);

  // Explicit trusted defaultUrl still permits constructor fallback when saved config has an empty URL.
  const emptyUrlEnv = new NodeExecutionEnv({ cwd: fixture.directory });
  emptyUrlEnv.readTextFile = () => Promise.resolve({ ok: true, value: JSON.stringify({ url: '' }) });
  const emptySavedUrl = await FetchGr8rClient.create({ env: {}, defaultUrl: 'https://fallback.invalid' }, emptyUrlEnv, context);
  assert.equal(emptySavedUrl.apiBase, 'https://fallback.invalid/api');

  const override = await FetchGr8rClient.create(
    {
      env: { GR8R_URL: fixture.options.url + '/other-path' },
      fetch: (url, init) => {
        assert.equal(url, fixture.options.url + '/other-path/api/projects');
        assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${fixture.options.token}`);
        return Promise.resolve(Response.json({ projects: [] }));
      },
    },
    executionEnv,
    context,
  );
  assert.equal(override.apiBase, fixture.options.url + '/other-path/api');
  assert.deepEqual(await override.request('GET', '/projects'), { projects: [] });
  await FetchGr8rClient.create({ env: { GR8R_URL: fixture.options.url, GR8R_TOKEN: fixture.options.token } }, executionEnv, context);
  assert.deepEqual(
    calls,
    Array.from({ length: 3 }, () => '~/.config/gr8r/config.json'),
  );
});

await test('a config token follows an origin override only when the saved URL has the same origin', async () => {
  const file = new NodeExecutionEnv({ cwd: process.cwd() });
  const url = 'https://second.invalid';
  for (const savedUrl of ['https://first.invalid', 'https://second.invalid/old-path', undefined]) {
    file.readTextFile = () => Promise.resolve({ ok: true, value: JSON.stringify({ url: savedUrl, token: 'saved-token' }) });
    /** @type {Array<string | null>} */
    const authorized = [];
    const client = await FetchGr8rClient.create(
      {
        url,
        env: {},
        fetch: (input, init) => {
          const header = new Headers(init?.headers).get('authorization');
          if (input === url + '/api/config') {
            assert.equal(header, null);
            return Promise.resolve(Response.json({ token: 'second-server-token' }));
          }
          assert.equal(input, url + '/api/projects');
          authorized.push(header);
          return Promise.resolve(Response.json({ projects: [] }));
        },
      },
      file,
      context,
    );
    assert.deepEqual(await client.request('GET', '/projects'), { projects: [] });
    assert.deepEqual(authorized, [savedUrl === 'https://second.invalid/old-path' ? 'Bearer saved-token' : 'Bearer second-server-token']);
  }
});

await test('an explicit URL override needs an environment URL of the same origin to use an environment token', async () => {
  const url = 'https://new.invalid';
  for (const envUrl of ['https://old.invalid', 'https://new.invalid/same-origin', undefined]) {
    const usingNewOrigin = envUrl !== 'https://new.invalid/same-origin';
    const options = {
      url,
      env: { GR8R_TOKEN: 'worker-env-token', GR8R_URL: envUrl },
      /** @type {typeof fetch} */
      fetch: (input, init) => {
        const auth = new Headers(init?.headers).get('authorization');
        if (input === url + '/api/config') {
          assert.equal(usingNewOrigin, true);
          assert.equal(auth, null);
          return Promise.resolve(Response.json({ token: 'new-origin-token' }));
        }
        assert.equal(input, url + '/api/projects');
        assert.equal(auth, usingNewOrigin ? 'Bearer new-origin-token' : 'Bearer worker-env-token');
        return Promise.resolve(Response.json({ projects: [] }));
      },
    };
    assert.deepEqual(await (await FetchGr8rClient.create(options)).request('GET', '/projects'), { projects: [] });
    assert.deepEqual(await new FetchGr8rClient(options).request('GET', '/projects'), { projects: [] });
  }
});

await test('an explicit Gr8r URL can bootstrap auth when its optional worker config is unreadable or malformed', async () => {
  const executionEnv = new NodeExecutionEnv({ cwd: process.cwd() });
  const url = 'https://explicit.invalid';
  const options = { url, env: {} };
  for (const readError of [undefined, new FileError('permission_denied', 'Permission denied')]) {
    executionEnv.readTextFile = () => Promise.resolve(readError === undefined ? { ok: true, value: '{' } : { ok: false, error: readError });
    /** @type {Array<[string, string | null]>} */
    const requests = [];
    const client = await FetchGr8rClient.create(
      {
        ...options,
        fetch: (input, init) => {
          const target = inputUrl(input);
          requests.push([target, new Headers(init?.headers).get('authorization')]);
          return Promise.resolve(Response.json(target === `${url}/api/config` ? { token: 'bootstrap-test-token' } : { projects: [] }));
        },
      },
      executionEnv,
      context,
    );
    assert.deepEqual(await client.request('GET', '/projects'), { projects: [] });
    assert.deepEqual(requests, [
      [`${url}/api/config`, null],
      [`${url}/api/projects`, 'Bearer bootstrap-test-token'],
    ]);
  }
  executionEnv.readTextFile = () => Promise.resolve({ ok: false, error: new FileError('aborted', 'Aborted') });
  await assert.rejects(FetchGr8rClient.create(options, executionEnv, context), { name: 'AbortError' });
});

await test('only a missing worker config falls back to the default server', async () => {
  const executionEnv = new NodeExecutionEnv({ cwd: process.cwd() });
  const options = { env: { GR8R_CONFIG: '/config/gr8r.json' }, defaultUrl: 'https://fallback.invalid' };
  executionEnv.readTextFile = () => Promise.resolve({ ok: false, error: new FileError('not_found', 'Missing') });
  assert.equal((await FetchGr8rClient.create(options, executionEnv, context)).apiBase, 'https://fallback.invalid/api');
  executionEnv.readTextFile = () => Promise.resolve({ ok: false, error: new FileError('permission_denied', 'Permission denied') });
  await assert.rejects(FetchGr8rClient.create(options, executionEnv, context), /\/config\/gr8r.json: Permission denied/u);
  executionEnv.readTextFile = () => Promise.resolve({ ok: true, value: '{' });
  await assert.rejects(FetchGr8rClient.create(options, executionEnv, context), /Invalid JSON in Gr8r config at \/config\/gr8r.json/u);
});

await test('Durable authorized requests negotiate the same JSON response as direct fetch', async () => {
  const client = new FetchGr8rClient({
    url: 'https://proxy.invalid',
    env: {},
    authorizedRequest: ({ headers }) => {
      assert.equal(new Headers(headers).get('accept'), 'application/json');
      return Promise.resolve({ status: 200, contentType: 'application/json', text: '{"ok":true}' });
    },
  });
  assert.deepEqual(await client.request('GET', '/tasks'), { ok: true });
});

await test('a proxy refusal before dispatch is a definitive write failure', async () => {
  for (const code of ['invalid', 'forbidden']) {
    const refusal = Object.assign(new Error('The Gr8r server URL changed. Start a new request.'), { code });
    const client = new FetchGr8rClient({
      url: 'https://proxy.invalid',
      env: {},
      authorizedRequest: () => Promise.reject(refusal),
    });
    await assert.rejects(client.request('POST', '/tasks', {}), error => error === refusal && !isOutcomeUnknown(error));
  }
});

await test('gr8r tool subject keeps partial and oversized arguments clean and bounded', () => {
  const extension = createGr8rDurableExtension({ url: 'https://example.invalid', token: 'test', env: {} });
  const tool = extension.tools?.[0];
  assert.ok(tool);
  if (typeof tool.subject !== 'function') {
    throw new Error('gr8r tool subject is missing');
  }
  const partial = tool.subject({ action: 'doc_upsert', project: 'AA', title: 'Guide', body: 'x'.repeat(500) });
  assert.equal(partial['action'], 'doc_upsert');
  assert.equal(partial['project'], 'AA');
  assert.equal(partial['title'], 'Guide');
  assert.ok(typeof partial['body'] === 'string' && partial['body'].length < 500);
  assert.equal('query' in partial, false);
  assert.ok(JSON.stringify(partial).length < 1024);
  const keys = Array.from({ length: 12 }, (_, index) => `AA-${index + 1}`);
  assert.deepEqual(tool.subject({ action: 'task_update', keys, priority: 'high' })['keys'], keys);
  const largeBatch = keys.map(key => key + '1'.repeat(100));
  const oversized = tool.subject({ action: 'task_update', keys: largeBatch, description: 'b'.repeat(5000) });
  assert.ok(JSON.stringify(oversized).length <= 1024);
  assert.equal(oversized['action'], 'task_update');
  assert.equal(oversized['keyCount'], largeBatch.length);
});

await test('durable replay envelopes use the canonical /api path under prefixed base URLs', async () => {
  /** @type {{ url: string; body: Record<string, unknown> } | undefined} */
  let captured;
  const client = new FetchGr8rClient({
    url: 'https://host.example/gr8r',
    token: 'test',
    env: {},
    fetch: (input, init) => {
      captured = { url: inputUrl(input), body: asRecord(parseJson(typeof init?.body === 'string' ? init.body : '{}')) };
      return Promise.resolve(Response.json({ rev: 1, task: { key: 'AA-201' } }));
    },
  });
  await client.request('PATCH', '/tasks/AA-201', { title: 'Updated' }, undefined, { idempotencyKey: 'idem-prefix', replayOnly: true });
  assert.ok(captured);
  assert.equal(captured.url, 'https://host.example/gr8r/api/idempotency/replay');
  assert.equal(captured.body['path'], '/api/tasks/AA-201');
  assert.equal(captured.body['method'], 'PATCH');
});

await test('prompt sections follow config changes and rethrow aborts', async t => {
  const fixture = await workspace(t);
  const beta = await workspace(t, 'BB');
  let current = fixture.options;
  const executionEnv = new NodeExecutionEnv({ cwd: fixture.directory });
  executionEnv.readTextFile = () => Promise.resolve({ ok: true, value: JSON.stringify(current) });
  const { harness, root } = await fixture.open(createGr8rDurableExtension({ env: {}, defaultUrl: 'https://example.invalid' }), executionEnv);
  await fixture.call(root, { action: 'task_create', project: 'AA', title: 'Recent for prompt' });
  const agent = await root.agent(context);
  const section = agent.sections.find(item => item.key === GR8R_SECTION_KEY);
  assert.ok(section);
  const baseInput = { read: harness, conversationId: root.id, agent, shown: {}, env: executionEnv };
  const first = await section.render(baseInput, context);
  assert.match(first ?? '', /Recent for prompt/u);
  current = beta.options;
  const second = await section.render(baseInput, context);
  assert.doesNotMatch(second ?? '', /Recent for prompt/u);
  const abortEnv = new NodeExecutionEnv({ cwd: fixture.directory });
  abortEnv.readTextFile = () => Promise.resolve({ ok: false, error: new FileError('aborted', 'Aborted') });
  await assert.rejects(
    async () => {
      await section.render({ ...baseInput, env: abortEnv }, context);
    },
    { name: 'AbortError' },
  );
});

await test('aborting one Durable request does not cancel a shared token bootstrap', { timeout: 2000 }, async () => {
  /** @type {PromiseWithResolvers<Response>} */
  const bootstrap = Promise.withResolvers();
  let bootstrapCount = 0;
  const client = new FetchGr8rClient({
    url: 'https://example.invalid',
    env: {},
    fetch: async (input, init) => {
      if (typeof input === 'string' && input.endsWith('/config')) {
        bootstrapCount += 1;
        const signal = init?.signal;
        assert.ok(signal);
        signal.throwIfAborted();
        const abort = () => bootstrap.reject(new Error('Token bootstrap aborted'));
        signal.addEventListener('abort', abort, { once: true });
        try {
          return await bootstrap.promise;
        } finally {
          signal.removeEventListener('abort', abort);
        }
      }
      return Response.json({ authorization: new Headers(init?.headers).get('authorization') });
    },
  });
  const caller = new AbortController();
  const first = client.request('GET', '/tasks', undefined, caller.signal);
  const second = client.request('GET', '/tasks');
  const results = Promise.allSettled([first, second]);
  const cancelled = assert.rejects(first, { name: 'AbortError' });
  caller.abort();
  await cancelled;
  bootstrap.resolve(Response.json({ token: 'shared-token' }));
  await results;
  assert.deepEqual(await second, { authorization: 'Bearer shared-token' });
  assert.equal(bootstrapCount, 1);
});

await test('failed token refresh retains the explicit token and original authorization response', async () => {
  /** @type {Array<string | null>} */
  const headers = [];
  /** @type {DurableOptions} */
  const options = {
    url: 'https://example.invalid',
    token: 'original',
    env: {},
    fetch: (input, init) => {
      if (typeof input === 'string' && input.endsWith('/config')) {
        return Promise.resolve(Response.json({ authRequired: true }));
      }
      headers.push(new Headers(init?.headers).get('authorization'));
      return Promise.resolve(Response.json({ error: 'Access denied' }, { status: 403 }));
    },
  };
  const client = new FetchGr8rClient(options);
  for (let call = 0; call < 2; call++) {
    await assert.rejects(client.request('GET', '/tasks'), { status: 403, payload: { error: 'Access denied' } });
  }
  assert.deepEqual(headers, ['Bearer original', 'Bearer original']);
});

await test('bootstrap never resends a rejected token when config returns the same value', async () => {
  for (const status of [401, 403]) {
    let requests = 0;
    const client = new FetchGr8rClient({
      url: 'https://example.invalid',
      env: {},
      fetch: input => {
        if (typeof input === 'string' && input.endsWith('/config')) {
          return Promise.resolve(Response.json({ token: 'unchanged' }));
        }
        requests += 1;
        return Promise.resolve(Response.json({ error: 'Access denied' }, { status }));
      },
    });
    await assert.rejects(client.request('POST', '/tasks', {}), { status, payload: { error: 'Access denied' } });
    assert.equal(requests, 1);
  }
});

await test('fetch rejects 307/308 redirects on both discovery and writes before contacting the redirect target', async t => {
  let targetHits = 0;
  const target = createServer((_req, res) => {
    targetHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ idempotencyKeys: true, rev: 1, task: { key: 'BB-1' } }));
  });
  await new Promise(resolve => {
    target.listen(0, '127.0.0.1', () => {
      resolve(undefined);
    });
  });
  t.after(
    () =>
      new Promise(resolve => {
        target.close(() => {
          resolve(undefined);
        });
      }),
  );
  const targetAddr = target.address();
  assert.ok(targetAddr !== null && typeof targetAddr !== 'string');
  const targetBase = `http://127.0.0.1:${targetAddr.port}`;

  const redirector = createServer((req, res) => {
    const status = req.method === 'GET' ? 307 : 308;
    res.writeHead(status, { location: `${targetBase}${req.url ?? ''}` });
    res.end();
  });
  await new Promise(resolve => {
    redirector.listen(0, '127.0.0.1', () => {
      resolve(undefined);
    });
  });
  t.after(
    () =>
      new Promise(resolve => {
        redirector.close(() => {
          resolve(undefined);
        });
      }),
  );
  const redirectAddr = redirector.address();
  assert.ok(redirectAddr !== null && typeof redirectAddr !== 'string');

  const client = new FetchGr8rClient({ url: `http://127.0.0.1:${redirectAddr.port}`, token: 'secret', env: {} });
  await assert.rejects(client.supportsIdempotencyKeys());
  await assert.rejects(client.supportsIdempotencyReplayOnly());
  await assert.rejects(client.request('POST', '/tasks', { project: 'AA', title: 'Redirected write' }), error => isOutcomeUnknown(error));
  assert.equal(targetHits, 0);
});

await test('a rolled-back keys-only server with the same valid token fails closed on POST /api/idempotency/replay with 0 duplicate writes', async t => {
  const fixture = await workspace(t);
  /** @type {PromiseWithResolvers<void>} */
  const reached = Promise.withResolvers();
  let recovering = false;
  let recoveryReplayCalls = 0;
  let recoveryTaskPostCalls = 0;
  let hasReceipt = false;

  /** @type {typeof globalThis.fetch} */
  const transport = async (input, init) => {
    const { pathname } = new URL(inputUrl(input));
    if (recovering && pathname === '/api/idempotency/replay' && init?.method === 'POST') {
      recoveryReplayCalls += 1;
      // Rolled-back keys-only server with the exact same valid token has no /api/idempotency/replay route.
      return Response.json({ error: 'not found' }, { status: 404 });
    }
    if (recovering && pathname === '/api/tasks' && init?.method === 'POST') {
      recoveryTaskPostCalls += 1;
    }
    const response = await fetch(input, init);
    if (!recovering && pathname === '/api/tasks' && init?.method === 'POST') {
      reached.resolve();
      await untilClose(init.signal);
      init.signal?.throwIfAborted();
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
            if (recovering) {
              hasReceipt = (await api.memo('gr8r.receipt', ctx)) !== undefined;
            }
            return result;
          },
        },
      ],
    };
    return instrumented;
  };

  const first = await fixture.open(install());
  const submission = await fixture.submit(first.root, { action: 'task_create', project: 'AA', title: 'Same-token rollback' });
  await Promise.race([reached.promise, submission.wait(context).then(() => assert.fail('Tool settled before interruption'))]);
  await first.harness.close(context);

  const db = new DatabaseSync(join(fixture.directory, 'state.sqlite'));
  try {
    db.exec('DELETE FROM idempotency_keys');
  } finally {
    db.close();
  }

  recovering = true;
  const second = await fixture.open(install());
  const resumed = await second.harness.submission(submission.id, context);
  assert.ok(resumed);
  assert.equal((await resumed.wait(context)).status, 'done');
  const result = await lastToolResult(second.root);
  assert.equal(recoveryReplayCalls, 1);
  assert.equal(recoveryTaskPostCalls, 0);
  assert.equal(result.isError, true);
  assert.equal(result.details['status'], 'uncertain');
  assert.equal(result.details['outcomeUnknown'], true);
  assert.equal(hasReceipt, false);
  assert.deepEqual(
    recs(await fixture.client.request('GET', '/tasks?project=AA'), 'tasks').map(task => task['key']),
    ['AA-201'],
  );
});

await test('a 401 token refresh never retries POST /api/idempotency/replay when the server rolled back to keys-only', async t => {
  const fixture = await workspace(t);
  /** @type {PromiseWithResolvers<void>} */
  const reached = Promise.withResolvers();
  let recovering = false;
  let recoveryConfigCalls = 0;
  let recoveryReplayCalls = 0;
  let recoveryTaskPostCalls = 0;
  let hasReceipt = false;

  /** @type {typeof globalThis.fetch} */
  const transport = async (input, init) => {
    const { pathname } = new URL(inputUrl(input));
    if (pathname === '/api/config') {
      if (!recovering) {
        return Response.json({ token: 'token-1', idempotencyKeys: true, idempotencyReplayOnly: true });
      }
      recoveryConfigCalls += 1;
      if (recoveryConfigCalls === 1) {
        return Response.json({ token: 'token-1', idempotencyKeys: true, idempotencyReplayOnly: true });
      }
      // Server rolled back to keys-only and rotated its token before the 401 refresh.
      return Response.json({ token: 'token-2', idempotencyKeys: true });
    }
    const headers = new Headers(init?.headers);
    if (recovering && pathname === '/api/idempotency/replay' && init?.method === 'POST') {
      recoveryReplayCalls += 1;
      if (headers.get('authorization') === 'Bearer token-1') {
        return Response.json({ error: 'Token rotated' }, { status: 401 });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    }
    if (recovering && pathname === '/api/tasks' && init?.method === 'POST') {
      recoveryTaskPostCalls += 1;
    }
    headers.set('authorization', `Bearer ${fixture.options.token}`);
    const response = await fetch(input, { ...init, headers });
    if (!recovering && pathname === '/api/tasks' && init?.method === 'POST') {
      reached.resolve();
      await untilClose(init.signal);
      init.signal?.throwIfAborted();
    }
    return response;
  };

  const install = () => {
    const extension = createGr8rDurableExtension({ url: fixture.options.url, env: {}, fetch: transport });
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
            if (recovering) {
              hasReceipt = (await api.memo('gr8r.receipt', ctx)) !== undefined;
            }
            return result;
          },
        },
      ],
    };
    return instrumented;
  };

  const first = await fixture.open(install());
  const submission = await fixture.submit(first.root, { action: 'task_create', project: 'AA', title: 'Rollback rotation' });
  await Promise.race([reached.promise, submission.wait(context).then(() => assert.fail('Tool settled before interruption'))]);
  await first.harness.close(context);

  const db = new DatabaseSync(join(fixture.directory, 'state.sqlite'));
  try {
    db.exec('DELETE FROM idempotency_keys');
  } finally {
    db.close();
  }

  recovering = true;
  const second = await fixture.open(install());
  const resumed = await second.harness.submission(submission.id, context);
  assert.ok(resumed);
  assert.equal((await resumed.wait(context)).status, 'done');
  const result = await lastToolResult(second.root);
  assert.equal(recoveryConfigCalls, 2);
  assert.equal(recoveryReplayCalls, 1);
  assert.equal(recoveryTaskPostCalls, 0);
  assert.equal(result.isError, true);
  assert.equal(result.details['status'], 'uncertain');
  assert.equal(result.details['outcomeUnknown'], true);
  assert.equal(hasReceipt, false);
  assert.deepEqual(
    recs(await fixture.client.request('GET', '/tasks?project=AA'), 'tasks').map(task => task['key']),
    ['AA-201'],
  );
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
