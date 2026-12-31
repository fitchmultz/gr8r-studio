import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Gr8rClient } from '../../cli/client.js';
import { runCli } from '../../cli/gr8r.js';
import { Gr8rTransports } from '../../cli/transports.js';
import { startServer } from '../server.js';
import { isRecord, expectRecord, expectString, expectTask, flushImmediate, originalGr8rRequest, register, startWorkspace } from './extension-harness.js';

/** @typedef {{ type: string; id: string; customType?: string; data?: unknown; message?: { role: string; content?: unknown; toolName?: string; toolCallId?: string } }} BranchEntry */
/** @import { RecoveryBus } from './extension-harness.js' */

/** @param {import('node:test').TestContext} t */
async function recoverySession(t) {
  let sequence = 0;
  /** @type {BranchEntry[]} */
  const branch = [{ type: 'message', id: 'root', message: { role: 'user', content: 'Start' } }];
  /**
   * @param {string} customType
   * @param {unknown} data
   */
  const appendEntry = (customType, data) => {
    branch.push({ type: 'custom', id: `custom-${++sequence}`, customType, data });
  };
  const { api, client, ctx: baseCtx, invoke, emit, events, server } = await startWorkspace(t, appendEntry);
  const sessionManager = Object.assign(baseCtx.sessionManager, {
    getBranch: () => /** @type {unknown} */ (branch.slice()),
    getLeafId: () => branch.at(-1)?.id,
  });
  const ctx = { sessionManager };
  /** @param {string} name */
  const lifecycle = name => emit(name, { type: name }, ctx);
  await lifecycle('session_start');
  await api('POST', '/projects', { key: 'AA', name: 'Recovery' });
  /**
   * @param {string} title
   * @param {Record<string, unknown>} [fields]
   */
  const create = (title, fields) => api('POST', '/tasks', { project: 'AA', title, ...fields });
  /**
   * @param {Record<string, unknown>} [overrides]
   * @param {RecoveryBus} [bus]
   */
  const evidence = (overrides = {}, bus = events) => {
    /** @type {string[]} */
    const sections = [];
    const last = branch.at(-1);
    assert.ok(last);
    bus.emit(
      'pi-posthorse:recovery-evidence',
      Object.freeze({
        version: 1,
        sessionId: sessionManager.getSessionId(),
        branchLeafId: last.id,
        chainStartId: null,
        cwd: process.cwd(),
        maxChars: 800,
        ...overrides,
        addSection: (/** @type {string} */ section) => {
          sections.push(section);
        },
      }),
    );
    assert.ok(sections.length <= 1);
    return sections.join('');
  };
  /**
   * @param {RegExp} pattern
   * @param {Record<string, unknown>} [options]
   * @param {RecoveryBus} [bus]
   */
  const expect = (pattern, options, bus) => t.waitFor(() => assert.match(evidence(options, bus), pattern));
  // Like Pi, dispatch tool_result before appending the final top-level message.
  /**
   * @param {string} toolName
   * @param {Record<string, unknown>} input
   * @param {Record<string, unknown>} result
   * @param {boolean} nested
   */
  const record = async (toolName, input, result, nested) => {
    const id = `call-${++sequence}`;
    const call = { type: 'toolCall', id, name: nested ? 'codemode' : toolName, arguments: nested ? { code: '/* suppressed */' } : input };
    const assistant = `assistant-${sequence}`;
    branch.push({ type: 'message', id: assistant, message: { role: 'assistant', content: [call] } });
    const receipt = { role: 'toolResult', toolName, toolCallId: nested ? `${id}/1` : id, ...result };
    await emit('tool_result', { type: 'tool_result', input, ...receipt, ...(nested && { parentToolCallId: id }) }, ctx);
    const message = nested ? { role: 'toolResult', toolName: 'codemode', toolCallId: id, content: [] } : receipt;
    branch.push({ type: 'message', id: `result-${sequence}`, message });
    return assistant;
  };
  /**
   * @param {Record<string, unknown>} input
   * @param {boolean} [nested]
   */
  const direct = async (input, nested = false) => {
    const result = await invoke(input);
    await record('gr8r', input, result, nested);
    return result;
  };
  /**
   * @param {string} command
   * @param {string} output
   * @param {Record<string, unknown>} [options]
   * @param {boolean} [nested]
   */
  const bash = (command, output, options = {}, nested = false) =>
    record('bash', { command }, { content: [{ type: 'text', text: output }], ...options }, nested);
  /**
   * @param {string[]} args
   * @param {boolean} [nested]
   */
  const cli = async (args, nested = false) => {
    /** @type {string[]} */
    const lines = [];
    assert.equal(
      await runCli(args, {
        stdout: line => {
          lines.push(line.toString());
        },
      }),
      0,
    );
    const command = `gr8r ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}`;
    const output = lines.join('\n');
    return bash(command, output, nested ? { content: [], structuredContent: { output, truncated: false, exit_code: 0 } } : {}, nested);
  };
  return { api, client, ctx, create, lifecycle, evidence, expect, direct, bash, cli, branch, emit, record, server };
}

await test('recovery hooks ignore malformed workspace URLs and negative receipt counters', async t => {
  const { create, cli, bash, evidence, expect, lifecycle, ctx, emit, record, client } = await recoverySession(t);
  await create('Keep the valid receipt');
  await cli(['task', 'start', 'AA-201']);
  const progress = /AA-201 \[progress\] Keep the valid receipt/;
  await expect(progress);
  for (const command of ['gr8r --url https:// task done AA-201', 'GR8R_URL=ftp://example.org gr8r task done AA-201']) {
    await emit('tool_call', { toolName: 'bash', toolCallId: 'invalid-url', input: { command } }, ctx);
    await bash(command, 'Updated AA-201 -> done: Keep the valid receipt [rev 99]');
  }
  for (const invalid of [{ rev: -1 }, { count: -1 }, { apiBase: 'https://' }]) {
    const details = { action: 'task_done', keys: ['AA-201'], count: 1, rev: 99, apiBase: client.apiBase, ...invalid };
    await record('gr8r', { action: 'task_done' }, { details }, false);
  }
  assert.match(evidence(), progress);
  await lifecycle('session_tree');
  await expect(progress);
  assert.match(evidence(), progress);
});

await test('recovery uses only confirmed direct mutations, including the applied prefix of a failed batch', async t => {
  const { create, direct, evidence, expect, lifecycle } = await recoverySession(t);
  await create('First');
  await create('Second', { subtasks: ['Check'] });
  const keys = ['AA-201', 'AA-202'];
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  for (const input of [
    { action: 'tasks' },
    { action: 'task_view', keys },
    { action: 'search', query: 'First' },
    { action: 'status' },
    { action: 'inbox' },
    { action: 'doc_upsert', project: 'AA', title: 'AA-201' },
    { action: 'doc_view', project: 'AA', doc: 'AA-201' },
    { action: 'task_claim', keys: ['AA-999'] },
  ]) {
    await direct(input);
  }
  await lifecycle('agent_settled');
  await flushImmediate();
  assert.equal(evidence(), '');
  assert.deepEqual(
    requests.mock.calls
      .filter(call => call.arguments[0] === 'GET' && expectString(call.arguments[1]).startsWith('/tasks/'))
      .map(call => expectString(call.arguments[1])),
    ['/tasks/AA-201', '/tasks/AA-202'],
  );
  const partial = await direct({ action: 'task_update', title: 'Changed', keys: ['AA-201', 'AA-999', 'AA-202'] });
  assert.equal(partial.isError, true);
  await expect(/AA-201 \[\w+\] Changed/);
  assert.doesNotMatch(evidence(), /AA-999|AA-202/);
  await direct({ action: 'task_done', keys: ['AA-201'] });
  assert.equal(evidence(), '');
  await direct({ action: 'task_claim', keys: ['AA-202'] });
  await expect(/AA-202/);
  await direct({ action: 'task_release', keys: ['AA-202'] });
  assert.equal(evidence(), '');
  await direct({ action: 'subtask_done', keys: ['AA-202'], targets: ['1'] });
  await expect(/AA-202 .*subtasks 1\/1/);
  await direct({ action: 'task_done', keys: ['AA-202'] });
  assert.equal(evidence(), '');
  await create('Third');
  await direct({ action: 'comment_add', keys: ['AA-203'], text: 'Private comment' });
  await expect(/AA-203/);
  assert.doesNotMatch(evidence(), /Private comment/);
  await direct({ action: 'task_cancel', keys: ['AA-203'] });
  assert.equal(evidence(), '');
});

await test('recovery checks branch bounds synchronously before turn_end and restores only ancestral receipts', async t => {
  const { direct, branch, evidence, expect, lifecycle, ctx } = await recoverySession(t);
  await direct({ action: 'task_create', project: 'AA', title: 'Before' });
  const firstEntry = branch.at(-1);
  assert.ok(firstEntry);
  const first = firstEntry.id;
  await expect(/AA-201/);
  const split = branch.length;
  await direct({ action: 'task_create', project: 'AA', title: 'After' });
  const secondEntry = branch.at(-1);
  assert.ok(secondEntry);
  const second = secondEntry.id;
  await expect(/AA-202/);
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  branch.push({ type: 'message', id: 'new-leaf', message: { role: 'assistant', content: [] } });
  const section = evidence({ chainStartId: second });
  assert.match(section, /^Gr8r Studio \(last checked \d{4}-\d\d-\d\dT[\d:.]+Z; verify before acting\):\nAA-202 /);
  assert.doesNotMatch(section, /Before/);
  assert.match(evidence({ branchLeafId: first }), /Before/);
  assert.doesNotMatch(evidence({ branchLeafId: first }), /After/);
  for (const invalid of [
    { version: 2 },
    { sessionId: 'another' },
    { branchLeafId: 'other' },
    { branchLeafId: null },
    { chainStartId: 'other' },
    { chainStartId: second, branchLeafId: first },
    { chainStartId: 'new-leaf' },
  ]) {
    assert.equal(evidence(invalid), '');
  }
  await flushImmediate();
  assert.equal(requests.mock.callCount(), 0);
  await lifecycle('turn_end');
  branch.splice(split, Infinity, { id: 'sibling', type: 'message', message: { role: 'user', content: 'Different branch' } });
  ctx.sessionManager.getBranch = (...args) => {
    if (args.length > 0) {
      throw new TypeError('legacy host');
    }
    return branch;
  };
  await lifecycle('session_tree');
  await expect(/Before/);
  assert.doesNotMatch(evidence(), /After/);
  assert.equal(evidence({ chainStartId: second }), '');
});

await test('bash recovery matches real CLI receipts, nested codemode results and JSON batches, never queried tasks', async t => {
  const { create, cli, direct, evidence, expect, branch, ctx, lifecycle } = await recoverySession(t);
  await create('Ready', { status: 'todo', subtasks: ['Test'] });
  await cli(['task', 'view', 'AA-201', '--json']);
  await cli(['tasks', '--json']);
  await cli(['search', 'Ready']);
  assert.equal(evidence(), '');
  const assistant = await cli(['--json', 'task', 'claim', '--next', '-p', 'AA'], true);
  await expect(/AA-201/, { chainStartId: assistant });
  const custom = branch.find(entry => entry.type === 'custom');
  assert.ok(custom);
  assert.equal(custom.customType, 'gr8r-recovery:mutation');
  assert.doesNotMatch(JSON.stringify(custom.data), /Ready|Test|gr8r task/);
  assert.equal(evidence({ chainStartId: custom.id }), '');
  await direct({ action: 'task_create', project: 'AA', title: 'Nested direct' }, true);
  await expect(/AA-202/);
  const restarted = register();
  await restarted.emit('session_start', {}, ctx);
  await expect(/AA-202.*\nAA-201/, {}, restarted.events);
  await restarted.emit('session_shutdown');
  assert.equal(restarted.events.listenerCount('pi-posthorse:recovery-evidence'), 0);
  await cli(['task', 'release', 'AA-201']);
  await cli(['task', 'delete', 'AA-202', '--yes', '--json']);
  assert.equal(evidence(), '');
  await cli(['task', 'start', 'AA-201'], true);
  await expect(/AA-201 \[progress\]/);
  await cli(['task', 'release', 'AA-201', '--json']);
  assert.equal(evidence(), '');
  await cli(['subtask', 'done', 'AA-201', '1']);
  await expect(/subtasks 1\/1/);
  await cli(['task', 'update', 'AA-201', '--status', 'done']);
  assert.equal(evidence(), '');
  await cli(['task', 'create', 'Other task', '-p', 'AA']);
  await expect(/Other task/);
  const otherMatch = evidence().match(/\n(AA-\d+) /);
  assert.ok(otherMatch !== null && otherMatch[1] !== undefined);
  const other = otherMatch[1];
  await cli(['task', 'update', 'AA-201', other, '--status', 'review', '--json']);
  await expect(/Other task.*\nAA-201 \[review\]/);
  await cli(['task', 'cancel', 'AA-201', other]);
  assert.equal(evidence(), '');
  await cli(['task', 'reopen', 'AA-201']);
  await expect(/AA-201 \[todo\]/);
  await cli(['task', 'update', 'AA-201', '--archive']);
  assert.equal(evidence(), '');
  await lifecycle('session_tree');
  assert.equal(evidence(), '');
});

await test('bash recovery rejects failed, ambiguous, truncated or cross-workspace receipts and incidental key mentions', async t => {
  const { bash, create, evidence, lifecycle } = await recoverySession(t);
  await create('Ready');
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const command = 'gr8r task start AA-201';
  const receipt = 'Updated AA-201 -> progress: Ready [rev 1]';
  for (const invalid of [
    'echo gr8r task start AA-201',
    'gr8r task view AA-201',
    'gr8r task claim AA-201',
    'gr8r task start AA-202',
    `false && ${command}`,
    `${command} | tail`,
    `GR8R_URL=https://elsewhere ${command}`,
    `${command} --url=https://elsewhere`,
    'gr8r search "gr8r task start AA-201"',
    'gr8r task view AA-201 --json',
  ]) {
    await bash(invalid, receipt);
  }
  for (const output of ['AA-201 is ready', `Maybe ${receipt}`, `${receipt}\nmore text`, `${receipt}\nUpdated AA-202 -> todo: Not changed [rev 1]`]) {
    await bash(command, output);
  }
  for (const options of [
    { isError: true },
    { structuredContent: { output: receipt, truncated: true } },
    { structuredContent: { output: receipt, exit_code: 1 } },
    { structuredContent: { output: 'wrong output' } },
    { details: { truncation: { truncated: true } } },
  ]) {
    await bash(command, receipt, options);
  }
  await lifecycle('agent_settled');
  await flushImmediate();
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(evidence(), '');
});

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

await test('recovery promotes earlier mutations when the latest tasks are released, closed or deleted', async t => {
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

/** @param {import('node:test').TestContext} t */
async function betaWorkspace(t) {
  const betaDir = await mkdtemp(join(tmpdir(), 'gr8r-ext-beta-'));
  const betaSrv = await startServer({ dataFile: join(betaDir, 'state.sqlite'), distDir: betaDir, token: 'beta-token' });
  t.after(async () => {
    await betaSrv.close();
    await rm(betaDir, { recursive: true, force: true });
  });
  const betaUrl = `http://127.0.0.1:${String(betaSrv.port)}`;
  const betaClient = new Gr8rClient({ url: betaUrl, token: 'beta-token', env: { GR8R_CONFIG: '/dev/null' } });
  t.after(() => betaClient.destroy());
  await betaClient.request('POST', '/projects', { key: 'AA', name: 'Beta' });
  await betaClient.request('POST', '/tasks', { project: 'AA', title: 'Beta same-key task' });
  return betaUrl;
}

await test('unscoped legacy direct, nested, and bash receipts never replay after URL changes or restart', async t => {
  const { direct, cli, expect, evidence, ctx, branch } = await recoverySession(t);
  const betaUrl = await betaWorkspace(t);
  await direct({ action: 'task_create', project: 'AA', title: 'Legacy direct' });
  await direct({ action: 'task_create', project: 'AA', title: 'Legacy nested' }, true);
  await cli(['task', 'create', 'Legacy bash', '-p', 'AA']);
  await expect(/Legacy bash.*\n.*Legacy nested.*\n.*Legacy direct/);
  // Pre-upgrade branches have no API base in details or nested entries, and no bash scope tag.
  for (const entry of branch) {
    const details = entry.message && 'details' in entry.message ? entry.message.details : entry.data;
    if (isRecord(details)) {
      delete details['apiBase'];
    }
  }
  const legacy = branch.filter(entry => !isRecord(entry.data) || entry.data['toolCallId'] === undefined);
  const replayCtx = { sessionManager: { ...ctx.sessionManager, getBranch: () => legacy } };
  const host = register();
  t.after(() => host.emit('session_shutdown'));
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  await host.emit('session_start', {}, replayCtx);
  assert.equal(requests.mock.callCount(), 0);
  process.env['GR8R_URL'] = betaUrl;
  process.env['GR8R_TOKEN'] = 'beta-token';
  await host.emit('agent_settled', {}, replayCtx);
  await host.emit('session_tree', {}, replayCtx);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(evidence({}, host.events), '');
  const reopened = register();
  t.after(() => reopened.emit('session_shutdown'));
  await reopened.emit('session_start', {}, replayCtx);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(evidence({}, reopened.events), '');
});

await test('bash receipts with an explicit workspace replay without custom entries only on that workspace', async t => {
  const { branch, cli, ctx, expect, evidence } = await recoverySession(t);
  const alphaUrl = process.env['GR8R_URL'];
  assert.ok(alphaUrl !== undefined);
  const betaUrl = await betaWorkspace(t);
  await cli(['--url', alphaUrl, 'task', 'create', 'Explicit flag', '-p', 'AA']);
  await cli(['task', 'create', 'Explicit environment', '-p', 'AA']);
  const assistant = branch.findLast(entry => entry.message?.role === 'assistant');
  const content = assistant?.message?.content;
  assert.ok(Array.isArray(content));
  const args = expectRecord(expectRecord(content[0])['arguments']);
  args['command'] = `GR8R_URL=${alphaUrl} ${String(args['command'])}`;
  const replayCtx = { sessionManager: { ...ctx.sessionManager, getBranch: () => branch.filter(entry => entry.type === 'message') } };
  const host = register();
  t.after(() => host.emit('session_shutdown'));
  await host.emit('session_start', {}, replayCtx);
  await expect(/Explicit environment.*\n.*Explicit flag/, {}, host.events);
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  process.env['GR8R_URL'] = betaUrl;
  process.env['GR8R_TOKEN'] = 'beta-token';
  await host.emit('agent_settled', {}, replayCtx);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(evidence({}, host.events), '');
});

await test('bash workspace survives tree navigation and in-flight URL changes without appendEntry', async t => {
  const { create, expect, evidence, ctx, branch } = await recoverySession(t);
  await create('Alpha same-key task');
  const alphaUrl = process.env['GR8R_URL'];
  const alphaToken = process.env['GR8R_TOKEN'];
  const betaUrl = await betaWorkspace(t);
  const host = register();
  t.after(() => host.emit('session_shutdown'));
  await host.emit('session_start', {}, ctx);
  process.env['GR8R_URL'] = betaUrl;
  process.env['GR8R_TOKEN'] = 'beta-token';
  await host.emit('agent_settled', {}, ctx);
  const input = { command: 'gr8r task start AA-201' };
  const call = { toolName: 'bash', toolCallId: 'bash-beta' };
  branch.push({
    type: 'message',
    id: 'assistant',
    message: { role: 'assistant', content: [{ type: 'toolCall', id: call.toolCallId, name: 'bash', arguments: input }] },
  });
  await host.emit('tool_call', { ...call, input }, ctx);
  /** @type {string[]} */
  const lines = [];
  assert.equal(
    await runCli(['task', 'start', 'AA-201'], {
      stdout: line => {
        lines.push(line.toString());
      },
    }),
    0,
  );
  process.env['GR8R_URL'] = alphaUrl;
  process.env['GR8R_TOKEN'] = alphaToken;
  await host.emit('session_tree', {}, ctx);
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const receipt = { ...call, role: 'toolResult', content: [{ type: 'text', text: lines.join('\n') }] };
  await host.emit('tool_result', { ...receipt, input }, ctx);
  branch.push({ type: 'message', id: 'result', message: receipt });
  await host.emit('session_tree', {}, ctx);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(evidence({}, host.events), '');
  process.env['GR8R_URL'] = betaUrl;
  process.env['GR8R_TOKEN'] = 'beta-token';
  await host.emit('agent_settled', {}, ctx);
  await expect(/Beta same-key task/, {}, host.events);
});

await test('recovery isolates workspaces across branch replay and mid-session GR8R_URL switches', async t => {
  const { direct, cli, evidence, expect, branch, ctx, lifecycle } = await recoverySession(t);
  const alphaUrl = process.env['GR8R_URL'];
  const alphaToken = process.env['GR8R_TOKEN'];
  await direct({ action: 'task_create', project: 'AA', title: 'Alpha direct task' });
  await direct({ action: 'task_create', project: 'AA', title: 'Alpha nested task' }, true);
  await cli(['task', 'create', 'Alpha bash task', '-p', 'AA']);
  await expect(/Alpha bash task.*\n.*Alpha nested task.*\n.*Alpha direct task/);
  const betaUrl = await betaWorkspace(t);

  // Switch GR8R_URL mid-session without session_start: synchronous evidence must immediately drop Alpha cache.
  process.env['GR8R_URL'] = betaUrl;
  process.env['GR8R_TOKEN'] = 'beta-token';
  assert.equal(evidence(), '');
  await lifecycle('agent_settled');
  await flushImmediate();
  assert.equal(evidence(), '');

  // Replaying Alpha's branch (direct, nested, and top-level bash CLI receipts) on Beta emits zero evidence.
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const replayed = register();
  t.after(() => replayed.emit('session_shutdown'));
  await replayed.emit('session_start', { type: 'session_start' }, ctx);
  await flushImmediate();
  assert.equal(evidence({}, replayed.events), '');
  assert.equal(requests.mock.callCount(), 0);

  // Switching back Alpha -> Beta -> Alpha restores Alpha's branch receipts cleanly on agent_settled.
  process.env['GR8R_URL'] = alphaUrl;
  process.env['GR8R_TOKEN'] = alphaToken;
  assert.equal(evidence(), '');
  await lifecycle('agent_settled');
  await expect(/Alpha bash task/);

  // Switching back to Beta and creating a Beta task produces ONLY Beta evidence.
  process.env['GR8R_URL'] = betaUrl;
  process.env['GR8R_TOKEN'] = 'beta-token';
  const betaCustom = branch.find(entry => entry.type === 'custom');
  assert.ok(betaCustom && isRecord(betaCustom.data) && typeof betaCustom.data['apiBase'] === 'string');
  await direct({ action: 'task_create', project: 'AA', title: 'Beta created task' });
  await expect(/Beta created task/);
  assert.doesNotMatch(evidence(), /Alpha/);

  // A bash command started on Alpha (tool_call) whose tool_result lands after switching GR8R_URL to Beta
  // records Alpha's apiBase and never leaks into Beta's active recovery.
  process.env['GR8R_URL'] = alphaUrl;
  process.env['GR8R_TOKEN'] = alphaToken;
  /** @type {string[]} */
  const inFlightLines = [];
  assert.equal(
    await runCli(['task', 'create', 'Alpha in-flight bash', '-p', 'AA'], {
      stdout: line => {
        inFlightLines.push(line.toString());
      },
    }),
    0,
  );
  const inFlightCallId = 'call-inflight-bash';
  const inFlightInput = { command: "gr8r task create 'Alpha in-flight bash' -p AA" };
  branch.push({
    type: 'message',
    id: 'assistant-inflight',
    message: { role: 'assistant', content: [{ type: 'toolCall', id: inFlightCallId, name: 'bash', arguments: inFlightInput }] },
  });
  const inFlightHost = register({}, (customType, data) => {
    branch.push({ type: 'custom', id: `custom-inflight-${String(branch.length)}`, customType, data });
  });
  t.after(() => inFlightHost.emit('session_shutdown'));
  await inFlightHost.emit('session_start', { type: 'session_start' }, ctx);
  await inFlightHost.emit('tool_call', { type: 'tool_call', toolName: 'bash', toolCallId: inFlightCallId, input: inFlightInput }, ctx);
  // Switch to Beta while bash is in flight, and append toolResult before firing tool_result
  // so syncApiBase replays a branch that already contains the unscoped bash receipt.
  process.env['GR8R_URL'] = betaUrl;
  process.env['GR8R_TOKEN'] = 'beta-token';
  const inFlightReceipt = {
    role: 'toolResult',
    toolName: 'bash',
    toolCallId: inFlightCallId,
    content: [{ type: 'text', text: inFlightLines.join('\n') }],
  };
  branch.push({ type: 'message', id: 'result-inflight', message: inFlightReceipt });
  await inFlightHost.emit('tool_result', { type: 'tool_result', input: inFlightInput, ...inFlightReceipt }, ctx);
  await flushImmediate();
  assert.doesNotMatch(evidence({}, inFlightHost.events), /Alpha in-flight bash/);
  const persistedInflight = branch.findLast(entry => entry.type === 'custom' && isRecord(entry.data) && entry.data['toolCallId'] === inFlightCallId);
  assert.ok(persistedInflight && isRecord(persistedInflight.data));
  assert.ok(alphaUrl !== undefined);
  assert.equal(persistedInflight.data['apiBase'], `${alphaUrl}/api`);
  // Even after agent_settled on Beta, Beta must NOT refresh or emit the Alpha in-flight bash key.
  await inFlightHost.emit('agent_settled', { type: 'agent_settled' }, ctx);
  await flushImmediate();
  assert.doesNotMatch(evidence({}, inFlightHost.events), /Alpha in-flight bash|Beta same-key task/);

  // Tree-branching test 1: a branch forked right at result-inflight (dropping post-tool_result siblings)
  // still sees the ancestor scope tag appended during tool_call and emits ZERO Beta evidence.
  const resultIdx = branch.findIndex(entry => entry.id === 'result-inflight');
  assert.ok(resultIdx >= 0);
  const forkedAtResult = branch.slice(0, resultIdx + 1);
  assert.ok(
    forkedAtResult.some(
      entry => entry.type === 'custom' && isRecord(entry.data) && entry.data['toolCallId'] === inFlightCallId && entry.data['apiBase'] === `${alphaUrl}/api`,
    ),
  );
  const forkedHost = register();
  t.after(() => forkedHost.emit('session_shutdown'));
  await forkedHost.emit(
    'session_start',
    { type: 'session_start' },
    {
      sessionManager: {
        getSessionId: () => ctx.sessionManager.getSessionId(),
        getBranch: () => forkedAtResult,
      },
    },
  );
  await flushImmediate();
  assert.equal(evidence({ branchLeafId: 'result-inflight' }, forkedHost.events), '');

  // Tree-branching test 2: even without an ancestor scope tag on the branch, getEntries() discovers
  // the sibling custom entry's origin apiBase for that toolCallId and blocks Beta leakage.
  const forkedWithoutScope = forkedAtResult.filter(entry => !(entry.type === 'custom' && isRecord(entry.data) && entry.data['toolCallId'] === inFlightCallId));
  const siblingHost = register();
  t.after(() => siblingHost.emit('session_shutdown'));
  await siblingHost.emit(
    'session_start',
    { type: 'session_start' },
    {
      sessionManager: {
        getSessionId: () => ctx.sessionManager.getSessionId(),
        getBranch: () => forkedWithoutScope,
        getEntries: () => branch.slice(),
      },
    },
  );
  await flushImmediate();
  assert.equal(evidence({ branchLeafId: 'result-inflight' }, siblingHost.events), '');
});

await test('bash recovery attributes node <path>/cli/gr8r.js invocations and rejects unrelated node scripts', async t => {
  const { bash, evidence, expect } = await recoverySession(t);
  /** @type {string[]} */
  const createLines = [];
  assert.equal(
    await runCli(['task', 'create', 'Via node script', '-p', 'AA'], {
      stdout: line => {
        createLines.push(line.toString());
      },
    }),
    0,
  );
  const cliScriptPath = join(process.cwd(), 'cli', 'gr8r.js');
  await bash(`node ${cliScriptPath} task create 'Via node script' -p AA`, createLines.join('\n'));
  await expect(/AA-201 \[todo\] Via node script/);

  /** @type {string[]} */
  const startLines = [];
  assert.equal(
    await runCli(['task', 'start', 'AA-201'], {
      stdout: line => {
        startLines.push(line.toString());
      },
    }),
    0,
  );
  await bash('node ./cli/gr8r.js task start AA-201', startLines.join('\n'));
  await expect(/AA-201 \[progress\] Via node script/);

  // Unrelated node scripts must never be attributed even if stdout looks like a receipt.
  await bash('node ./other/script.js task release AA-201', 'Released AA-201 -> todo: Via node script [rev 99]');
  await bash('node -e "console.log(\'gr8r\')"', 'Released AA-201 -> todo: Via node script [rev 99]');
  assert.match(evidence(), /AA-201 \[progress\] Via node script/);
});
