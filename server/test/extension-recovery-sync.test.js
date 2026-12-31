import assert from 'node:assert/strict';
import test from 'node:test';
import { Gr8rClient } from '../../cli/client.js';
import { Gr8rTransports } from '../../cli/transports.js';
import { expectRecord, expectString, expectTask, flushImmediate, originalGr8rRequest } from './extension-harness.js';
import { recoverySession } from './extension-recovery-harness.js';

await test('recovery refreshes live progress and blockers, retaining only the latest three compact complete lines', async t => {
  const { create, client, direct, evidence, expect, lifecycle, api } = await recoverySession(t);
  await create('Dependency');
  await direct({ action: 'task_create', project: 'AA', title: 'First\nstep', description: 'Private body', deps: ['AA-201'], subtasks: ['Check'] });
  await expect(/First step · subtasks 0\/1 · blocked by AA-201 · rev \d+ · unchecked #1: Check$/);
  assert.doesNotMatch(evidence(), /Private body/);
  await client.markSubtasksDone('AA-202', ['1']);
  await api('PATCH', '/tasks/AA-202', { status: 'review' });
  await lifecycle('agent_settled');
  await expect(/AA-202 \[review\] First step · subtasks 1\/1/);
  assert.doesNotMatch(evidence(), /unchecked/);
  await api('PATCH', '/tasks/AA-202', { status: 'done' });
  await lifecycle('agent_settled');
  await expect(/^$/);

  for (const title of ['Old', 'Second', 'Third', 'Latest']) {
    await direct({ action: 'task_create', project: 'AA', title: `${title} ${'🧪'.repeat(100)}` });
  }
  await expect(/Latest.*\n.*Third.*\n.*Second/);
  const section = evidence({ maxChars: 5000 });
  assert.ok(section.length <= 800);
  assert.doesNotMatch(section, /Old|\p{Surrogate}/u);
  const first = section.split('\n').slice(0, 2).join('\n');
  assert.match(first, / · rev \d+$/);
  assert.equal(evidence({ maxChars: first.length }).length, first.length);
  assert.equal(evidence({ maxChars: 50 }), '');

  /** @type {string[]} */
  const deps = [];
  for (let i = 0; i < 12; i++) {
    deps.push(expectTask((await create(`Dependency ${i}`))['task']).key);
  }
  await direct({ action: 'task_update', keys: ['AA-204', 'AA-205', 'AA-206'], deps });
  await expect(/Latest.*blocked by.*\n.*Third.*blocked by/);
  const capped = evidence({ maxChars: 5000 });
  assert.ok(capped.length <= 800);
  assert.equal(capped.split('\n').length, 3);
  assert.match(capped, / · rev \d+$/);
});

await test('recovery spends only spare space on unchecked results and persists no preview in nested receipts', async t => {
  const { branch, create, direct, evidence, expect, lifecycle } = await recoverySession(t);
  /** @type {string[]} */
  const keys = [];
  for (const title of ['Oldest', 'Middle', 'Recent']) {
    const subtasks = [`${title}\n  check ${'🧪'.repeat(100)}`, 'Not shown'];
    keys.push(expectTask((await create(`${title} ${'x'.repeat(150)}`, { subtasks }))['task']).key);
  }
  await direct({ action: 'task_update', keys, status: 'progress' }, true);
  await expect(/Recent.*\n.*Middle.*\n.*Oldest/);
  const section = evidence({ maxChars: 5000 });
  assert.ok(section.length <= 800);
  assert.equal(section.split('\n').length, 4);
  assert.match(section, /Recent.*unchecked #1: Recent check 🧪+…/u);
  assert.doesNotMatch(section, /Middle check|Oldest check|Not shown|\p{Surrogate}/u);
  const base = section.replace(/ · unchecked .+$/gm, '');
  assert.equal(evidence({ maxChars: base.length }), base);

  const custom = branch.find(entry => entry.type === 'custom');
  assert.ok(custom);
  assert.deepEqual(
    expectRecord(custom.data)['changes'],
    keys.map(key => ({ key, remove: false })),
  );
  await direct({ action: 'subtask_done', keys: ['AA-203'], targets: ['1'] }, true);
  await lifecycle('session_tree');
  await expect(/Recent.*subtasks 1\/2.*unchecked #2: Not shown/);
  assert.doesNotMatch(evidence(), /Recent check/);
});

await test('recovery promotes earlier mutations when the latest tasks are released, closed, or deleted', async t => {
  const { api, create, direct, evidence, expect, lifecycle } = await recoverySession(t);
  /** @type {string[]} */
  const keys = [];
  for (const title of ['A', 'B', 'C', 'D', 'E', 'F']) {
    keys.push(expectTask((await create(title))['task']).key);
  }
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const reads = () => requests.mock.calls.filter(call => call.arguments[0] === 'GET').map(call => expectString(call.arguments[1]));
  await direct({ action: 'task_update', keys, status: 'progress' });
  await expect(/AA-206.*\nAA-205.*\nAA-204/);
  assert.deepEqual(
    reads().sort((a, b) => a.localeCompare(b)),
    ['/tasks/AA-204', '/tasks/AA-205', '/tasks/AA-206'],
  );

  await direct({ action: 'task_release', keys: ['AA-206'] });
  await expect(/AA-205.*\nAA-204.*\nAA-203/);
  assert.doesNotMatch(evidence(), /AA-206/);
  await api('PATCH', '/tasks/AA-205', { status: 'done' });
  await api('DELETE', '/tasks/AA-204');
  requests.mock.resetCalls();
  await lifecycle('agent_settled');
  await expect(/AA-203.*\nAA-202.*\nAA-201/);
  assert.equal(evidence().split('\n').length, 4);
  assert.deepEqual(
    reads().sort((a, b) => a.localeCompare(b)),
    ['/tasks/AA-201', '/tasks/AA-202', '/tasks/AA-203', '/tasks/AA-204', '/tasks/AA-205'],
  );
});

await test('settling skips branch scans and turn_end reuses the indexed leaf after synchronous evidence collection', async t => {
  const { ctx, direct, branch, lifecycle, expect } = await recoverySession(t);
  const scans = t.mock.method(ctx.sessionManager, 'getBranch');
  await lifecycle('agent_settled');
  await lifecycle('turn_end');
  assert.equal(scans.mock.callCount(), 0);

  await direct({ action: 'task_create', project: 'AA', title: 'Before rollover' });
  const leaf = branch.at(-1);
  assert.ok(leaf);
  await expect(/Before rollover/, { chainStartId: leaf.id });
  scans.mock.resetCalls();
  await lifecycle('turn_end');
  await lifecycle('agent_settled');
  assert.equal(scans.mock.callCount(), 0);
  branch.push({ id: 'new-leaf', type: 'message', message: { role: 'user', content: 'more' } });
  await lifecycle('turn_end');
  await lifecycle('turn_end');
  assert.equal(scans.mock.callCount(), 1);
});

await test('recovery coalesces background checks, retains last verification on network failure, and rejects stale generations', async t => {
  const { create, cli, evidence, expect, ctx, lifecycle, branch } = await recoverySession(t);
  await create('Real task');
  await cli(['comment', 'add', 'AA-201', 'Private note']);
  await expect(/Real task/);
  const saved = evidence();
  /** @type {Array<PromiseWithResolvers<unknown> & { signal: AbortSignal | undefined }>} */
  const reads = [];
  /**
   * @this {Gr8rClient}
   * @param {string} method
   * @param {string} reqPath
   */
  function holdRead(method, reqPath) {
    assert.equal(method, 'GET');
    assert.equal(reqPath, '/tasks/AA-201');
    /** @type {PromiseWithResolvers<unknown>} */
    const deferred = Promise.withResolvers();
    /** @type {unknown} */
    const rawSignal = this.signal;
    assert.ok(rawSignal === undefined || rawSignal instanceof AbortSignal);
    reads.push({ ...deferred, signal: rawSignal });
    return deferred.promise;
  }
  t.mock.method(Gr8rClient.prototype, 'request', holdRead);
  await lifecycle('agent_settled');
  await t.waitFor(() => assert.equal(reads.length, 1));
  await lifecycle('agent_settled');
  await flushImmediate();
  assert.equal(reads.length, 1);
  const read0 = reads[0];
  assert.ok(read0);
  read0.reject(new Error('offline'));
  await flushImmediate();
  assert.equal(evidence(), saved);

  await lifecycle('agent_settled');
  await t.waitFor(() => assert.equal(reads.length, 2));
  await lifecycle('session_tree');
  const read1 = reads[1];
  assert.ok(read1);
  assert.equal(read1.signal?.aborted, true);
  await t.waitFor(() => assert.equal(reads.length, 3));
  const read2 = reads[2];
  assert.ok(read2);
  read1.resolve({ task: { key: 'AA-201', title: 'Stale', status: 'todo' }, rev: 10 });
  await flushImmediate();
  assert.equal(evidence(), '');
  read2.resolve({ task: { key: 'AA-201', title: 'Fresh', status: 'progress' }, rev: 11 });
  await expect(/Fresh/);

  await lifecycle('agent_settled');
  await t.waitFor(() => assert.equal(reads.length, 4));
  const read3 = reads[3];
  assert.ok(read3);
  read3.reject(Object.assign(new Error('deleted'), { status: 404 }));
  await expect(/^$/);

  await lifecycle('session_tree');
  await t.waitFor(() => assert.equal(reads.length, 5));
  const read4 = reads[4];
  assert.ok(read4);
  ctx.sessionManager.getSessionId = () => 'new-session';
  branch.splice(1);
  await lifecycle('session_start');
  assert.equal(read4.signal?.aborted, true);
  read4.resolve({ task: { key: 'AA-201', title: 'Stale', status: 'todo' }, rev: 12 });
  await flushImmediate();
  assert.equal(evidence(), '');
});

await test('session shutdown aborts and drains live recovery requests before destroying shared transports', { timeout: 2000 }, async t => {
  const { direct, expect, lifecycle, server } = await recoverySession(t);
  await direct({ action: 'task_create', project: 'AA', title: 'Active recovery' });
  await expect(/Active recovery/);
  /** @type {PromiseWithResolvers<string | undefined>} */
  const received = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const closed = Promise.withResolvers();
  server.removeAllListeners('request');
  server.once('request', (/** @type {import('node:http').IncomingMessage} */ request, /** @type {import('node:http').ServerResponse} */ response) => {
    response.once('close', () => closed.resolve());
    received.resolve(request.url);
  });
  const destroy = t.mock.method(Gr8rTransports.prototype, 'destroy');
  /** @type {PromiseWithResolvers<{ aborted: boolean; destroyCalls: number }>} */
  const drained = Promise.withResolvers();
  /** @this {Gr8rClient} @param {string} method @param {string} path */
  async function trackRequest(method, path) {
    try {
      return await originalGr8rRequest.call(this, method, path);
    } finally {
      drained.resolve({ aborted: this.signal?.aborted === true, destroyCalls: destroy.mock.callCount() });
    }
  }
  t.mock.method(Gr8rClient.prototype, 'request', trackRequest);
  await lifecycle('agent_settled');
  assert.equal(await received.promise, '/api/tasks/AA-201');
  await lifecycle('session_shutdown');
  await closed.promise;
  assert.deepEqual(await drained.promise, { aborted: true, destroyCalls: 0 });
  assert.equal(destroy.mock.callCount(), 1);
});

await test('a completion invalidates the cached unchecked item and any pre-completion read still in flight', async t => {
  const { direct, lifecycle, expect, evidence } = await recoverySession(t);
  await direct({ action: 'task_create', project: 'AA', title: 'Release', subtasks: ['Build', 'Verify'] });
  await expect(/unchecked #1: Build/);
  /** @type {PromiseWithResolvers<unknown>} */
  const held = Promise.withResolvers();
  /** @type {unknown} */
  let before;
  /**
   * @this {Gr8rClient}
   * @param {string} method
   * @param {string} reqPath
   * @param {unknown} [body]
   * @param {AbortSignal} [signal]
   */
  async function holdBefore(method, reqPath, body, signal) {
    before = await originalGr8rRequest.call(this, method, reqPath, body, signal);
    return held.promise;
  }
  t.mock.method(Gr8rClient.prototype, 'request', holdBefore, { times: 1 });
  await lifecycle('agent_settled');
  await t.waitFor(() => assert.ok(before !== undefined));
  await direct({ action: 'subtask_done', keys: ['AA-201'], targets: ['1'] });
  assert.doesNotMatch(evidence(), /Build/);
  held.resolve(before);
  await expect(/subtasks 1\/2.*unchecked #2: Verify/);
});
