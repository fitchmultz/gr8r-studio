import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { promisify } from 'node:util';
import { parseToolArgs } from '../../extensions/gr8r-action-args.js';
import gr8rExtension from '../../extensions/gr8r.js';
import { expectArray, expectRecord, expectString, expectToolResult, firstText, isRecord, register, startWorkspace } from './extension-harness.js';

const execFileAsync = promisify(execFile);

await test('Pi registers one deferred gr8r tool, respects tool_search opt-outs, and defers branch images', async () => {
  const { tool, emit, active, notify, warnings } = register();
  assert.equal(tool.name, 'gr8r');
  assert.equal(tool.label, 'Gr8r');
  assert.equal(tool.exposure, 'deferred');
  assert.ok(tool.promptGuidelines.every(line => line.includes('gr8r')));
  const params = expectRecord(tool.parameters);
  assert.deepEqual(params['required'], ['action']);
  assert.equal(params['additionalProperties'], false);

  /** @type {unknown[][]} */
  const branchCalls = [];
  const removedCtx = {
    sessionManager: {
      getBranch: (/** @type {...unknown[]} */ ...args) => {
        branchCalls.push(args);
        return [{ type: 'message', message: { role: 'system', toolsRemoved: [{ name: 'tool_search' }] } }];
      },
    },
    ui: { notify },
  };
  await emit('session_tree', {}, removedCtx);
  assert.deepEqual(active(), ['read']);
  assert.match(expectString(warnings[0]), /Enable tool_search with "--tools \+tool_search"/);

  const disabled = register({ deactivated: true });
  const untouched = register();
  const emptyBranch = {
    getBranch: (/** @type {...unknown[]} */ ...args) => {
      branchCalls.push(args);
      return [];
    },
  };
  await disabled.emit('session_start', { type: 'session_start', reason: 'startup' }, { sessionManager: emptyBranch, ui: { notify: disabled.notify } });
  await untouched.emit('session_start', { type: 'session_start', reason: 'reload' }, { sessionManager: emptyBranch, ui: { notify: untouched.notify } });
  assert.deepEqual(disabled.active(), ['read']);
  assert.match(expectString(disabled.warnings[0]), /Enable tool_search with "--tools \+tool_search"/);
  assert.deepEqual(untouched.active(), ['read', 'tool_search']);
  assert.deepEqual(untouched.warnings, []);
  assert.deepEqual(branchCalls, [
    [undefined, { images: 'defer' }],
    [undefined, { images: 'defer' }],
  ]);
});

await test('recovery entry reads defer images and fall back when a legacy host rejects options', async t => {
  for (const acceptsOptions of [true, false]) {
    const { emit } = register();
    t.after(() => emit('session_shutdown'));
    /** @type {unknown[][]} */
    const calls = [];
    const ctx = {
      sessionManager: {
        getSessionId: () => 'recovery-session',
        getBranch: () => [],
        getEntries: (/** @type {...unknown[]} */ ...args) => {
          calls.push(args);
          if (!acceptsOptions && args.length > 0) {
            throw new TypeError('getEntries does not accept options');
          }
          return [];
        },
      },
    };
    await emit('session_start', { type: 'session_start' }, ctx);
    assert.deepEqual(calls, acceptsOptions ? [[{ images: 'defer' }]] : [[{ images: 'defer' }], []]);
  }
});

await test('Pi schema compiles the closed declaration and parseToolArgs rejects invalid boundary arguments', async () => {
  const { tool } = register();
  const { compile } = await import('@earendil-works/pi-schema');
  const validator = compile(tool.parameters, { coerce: true });
  assert.deepEqual(validator.parse({ action: 'task_view', keys: 'AA-201' }), { ok: true, value: { action: 'task_view', keys: ['AA-201'] } });
  assert.equal(validator.check({ action: 'task_view', keyz: ['AA-201'] }), false);
  assert.equal(validator.check({ action: 'invented' }), false);
  assert.equal(validator.check({ action: 'tasks', offset: -1 }), false);
  assert.ok(validator.check({ action: 'tasks', priority: 'high,urgent' }));
  assert.ok(validator.check({ action: 'inbox', type: 'mention,comment' }));
  assert.ok(validator.check({ action: 'inbox', type: 'all' }));

  for (const [args, pattern] of /** @type {const} */ ([
    [{ action: 'task_update', keys: ['AA-201', 2] }, /keys must be an array of strings/],
    [{ action: 'task_update', keys: ['AA-201'], labels: ['ui', false] }, /labels must be an array of strings/],
    [{ action: 'task_claim', keys: ['AA-201'], ttlMs: 0 }, /ttlMs must be an integer/],
    [{ action: 'tasks', offset: -1 }, /offset must be an integer/],
    [{ action: 'tasks', offset: 0.5 }, /offset must be an integer/],
    [{ action: 'tasks', limit: '1' }, /limit must be an integer/],
  ])) {
    assert.throws(() => parseToolArgs(args), pattern);
  }
  const parsed = parseToolArgs({ action: 'tasks', offset: 0, limit: 1, labels: ['ui'] });
  assert.equal(parsed.offset, 0);
  assert.equal(parsed.limit, 1);
  assert.deepEqual(parsed.labels, ['ui']);
});

await test('gr8r extension defers its action executor and never loads the CLI entry point', async () => {
  const extensionUrl = new URL('../../extensions/gr8r.js', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    import { registerHooks } from 'node:module';
    const loaded = [];
    registerHooks({
      resolve(specifier, context, next) {
        const res = next(specifier, context);
        if (/\\/(?:extensions\\/gr8r-action(?:s|-core)\\.js|cli\\/gr8r\\.js|src\\/core\\/domain\\/)/.test(res.url)) loaded.push(res.url);
        return res;
      },
    });
    const { default: gr8rExtension } = await import(${JSON.stringify(extensionUrl)});
    ${register.toString()}
    const { emit, tool } = register();
    const ctx = { sessionManager: { getBranch: () => [], getSessionId: () => 'session-1', getSessionName: () => 'tester' }, ui: { notify: () => {} } };
    await emit('session_start', { type: 'session_start', reason: 'startup' }, ctx);
    await emit('session_tree', {}, ctx);
    await emit('agent_settled', {}, ctx);
    const beforeExecute = [...loaded];
    await tool.execute('call-1', { action: 'unknown_action' }, undefined, undefined, ctx);
    process.stdout.write(JSON.stringify({ beforeExecute, afterExecute: loaded }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script]);
  const parsed = expectRecord(JSON.parse(stdout));
  const beforeExecute = expectArray(parsed['beforeExecute']).map(expectString);
  const afterExecute = expectArray(parsed['afterExecute']).map(expectString);
  assert.deepEqual(beforeExecute, []);
  assert.ok(afterExecute.some(url => url.endsWith('/extensions/gr8r-actions.js')));
  assert.ok(afterExecute.some(url => url.endsWith('/extensions/gr8r-action-core.js')));
  assert.ok(!afterExecute.some(url => url.endsWith('/cli/gr8r.js')));
  assert.ok(afterExecute.some(url => url.endsWith('/src/core/domain/query.js')));
});

await test('session shutdown closes Pi keep-alive connections without closing other clients', { timeout: 2000 }, async t => {
  const { client, api, server, call, emit } = await startWorkspace(t);
  const connected = once(server, 'connection');
  await call({ action: 'status' });
  const connectedArgs = await connected;
  /** @type {unknown} */
  const socket = connectedArgs[0];
  assert.ok(socket instanceof EventEmitter);
  const closed = once(socket, 'close');
  await api('GET', '/workspace');
  const transport = expectRecord(client.transport);
  const agent = expectRecord(transport['agent']);
  const freeSockets = expectRecord(agent['freeSockets']);
  /** @type {unknown} */
  const other = Object.values(freeSockets).flat()[0];
  assert.ok(isRecord(other));
  await emit('session_shutdown');
  await closed;
  assert.equal(other['destroyed'], false);
});

await test('minimal tool-only host without pi.events, pi.appendEntry, or hasUI loads and executes cleanly', async t => {
  await startWorkspace(t, { projects: ['MIN'] });
  /** @typedef {{ sessionManager: import('../../extensions/gr8r-recovery.js').RecoverySessionManager; ui?: { notify: (message: string, type?: 'info' | 'warning' | 'error') => void } | undefined }} MinimalEventContext */
  /** @type {import('../../extensions/gr8r.js').Gr8rRegisteredTool | undefined} */
  let toolOnly;
  gr8rExtension({
    registerTool(def) {
      toolOnly = def;
    },
  });
  assert.ok(toolOnly);
  const statusRes = expectToolResult(await toolOnly.execute('min-1', { action: 'status' }, undefined, undefined, {}));
  assert.notEqual(statusRes.isError, true);
  assert.match(firstText(statusRes), /connected/);
  const createRes = expectToolResult(
    await toolOnly.execute('min-2', { action: 'task_create', project: 'MIN', title: 'Tool-only task' }, undefined, undefined, {}),
  );
  assert.notEqual(createRes.isError, true);
  assert.match(firstText(createRes), /Created MIN-201/);

  // Host with lifecycle hooks but without pi.events or pi.appendEntry handles nested tool_result without throwing.
  /** @type {Map<string, Array<(event: unknown, ctx: MinimalEventContext) => Promise<void> | void>>} */
  const handlers = new Map();
  gr8rExtension({
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool() {},
  });
  /** @type {MinimalEventContext} */
  const minimalCtx = {
    sessionManager: {
      getBranch: () => [{ type: 'message', id: 'a1', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'codemode' }] } }],
      getSessionId: () => 'min-session',
    },
  };
  for (const [event, payload] of /** @type {const} */ ([
    ['session_start', { type: 'session_start' }],
    [
      'tool_result',
      { type: 'tool_result', toolName: 'gr8r', toolCallId: 'c1/1', parentToolCallId: 'c1', input: { action: 'task_create' }, details: createRes.details },
    ],
    ['turn_end', {}],
    ['agent_settled', {}],
    ['session_shutdown', {}],
  ])) {
    for (const handler of handlers.get(event) ?? []) {
      await handler(payload, minimalCtx);
    }
  }
});
