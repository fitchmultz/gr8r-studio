import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { Gr8rClient } from '../../cli/client.js';
import gr8rExtension from '../../extensions/gr8r.js';
import { createBlankTheme, isRecord, expectRecord, expectString, expectToolResult, firstText, register, startWorkspace } from './extension-harness.js';

/** @import { RegisteredTool } from './extension-harness.js' */

await test('Pi registers one deferred gr8r tool and leaves an explicitly removed tool_search off', async () => {
  const { tool, emit, active, notify, warnings } = register();
  assert.equal(tool.name, 'gr8r');
  assert.equal(tool.label, 'Gr8r');
  assert.equal(tool.exposure, 'deferred');
  assert.ok(tool.promptGuidelines.every(line => line.includes('gr8r')));
  const params = expectRecord(tool.parameters);
  assert.deepEqual(params['required'], ['action']);
  assert.equal(params['additionalProperties'], false);
  const ctx = { sessionManager: { getBranch: () => [] }, ui: { notify } };
  const removed = {
    ...ctx,
    sessionManager: { getBranch: () => [{ type: 'message', message: { role: 'system', toolsRemoved: [{ name: 'tool_search' }] } }] },
  };
  await emit('session_tree', {}, removed);
  assert.deepEqual(active(), ['read']);
  assert.match(expectString(warnings[0]), /Enable tool_search with "--tools \+tool_search"/);
  await emit('session_start', { type: 'session_start', reason: 'startup' }, ctx);
  assert.deepEqual(active(), ['read', 'tool_search']);
});

for (const reason of ['startup', 'reload']) {
  await test(`Pi respects a pre-prompt tool_search deactivation on ${reason} but enables untouched search`, async () => {
    const disabled = register({ deactivated: true });
    const untouched = register();
    const sessionManager = { getBranch: () => [] };
    for (const { emit, notify } of [disabled, untouched]) {
      await emit('session_start', { type: 'session_start', reason }, { sessionManager, ui: { notify } });
    }
    assert.deepEqual(disabled.active(), ['read']);
    assert.match(expectString(disabled.warnings[0]), /Enable tool_search with "--tools \+tool_search"/);
    assert.deepEqual(untouched.active(), ['read', 'tool_search']);
    assert.deepEqual(untouched.warnings, []);
  });
}

await test('Pi schema compiles the closed tool declaration and coerces a single key to a list', async () => {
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
});

/**
 * @param {unknown} value
 * @returns {string}
 */
function renderComponentLines(value) {
  if (Array.isArray(value)) {
    return value.map(line => expectString(line)).join('\n');
  }
  throw new Error('Expected component render() to return string[]');
}

/**
 * @param {number} [rows]
 * @returns {Promise<import('@earendil-works/pi-tui').TuiMainScreen>}
 */
async function createTestTui(rows = 24) {
  const { TuiMainScreen } = await import('@earendil-works/pi-tui');
  return new TuiMainScreen({
    columns: 96,
    rows,
    kittyProtocolActive: false,
    start() {},
    stop() {},
    drainInput: async () => {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  });
}

/** @param {RegisteredTool} tool */
async function cardRenderer(tool) {
  const { initTheme, ToolExecutionComponent } = await import('@earendil-works/pi-coding-agent');
  const { stripTerminalSequences } = await import('@earendil-works/pi-tui');
  initTheme('dark');
  const tui = await createTestTui(24);
  /** @param {unknown} args */
  const card = args =>
    new ToolExecutionComponent(
      tool.name,
      'call',
      args,
      { outputPad: 0 },
      {
        ...tool,
        description: tool.description ?? '',
        execute: async (id, toolArgs, signal, onUpdate) => expectToolResult(await tool.execute(id, toolArgs, signal, onUpdate)),
      },
      tui,
      process.cwd(),
    );
  /**
   * @param {InstanceType<typeof ToolExecutionComponent>} component
   * @param {number} [width]
   */
  const render = (component, width = 96) => stripTerminalSequences(component.render(width).join('\n')).trim().replace(/ +\n/g, '\n');
  return { card, render };
}

await test('Pi cards identify the action and target, then expand the complete result without changing model output', async t => {
  const { api, invoke, tool } = await startWorkspace(t);
  const { card, render } = await cardRenderer(tool);
  const keys = ['AA-201'];
  assert.equal(render(card({ action: 'task_view', keys: 'AA-201' })), 'gr8r task_view AA-201');
  assert.equal(render(card({ action: 'subtask_done', keys, targets: ['step'] })), 'gr8r subtask_done AA-201 step');
  assert.equal(render(card({ action: 'task_create', project: 'AA', title: 'Plan\nrelease', description: 'Body' })), 'gr8r task_create [AA] "Plan release"');
  assert.equal(render(card({ action: 'task_update', keys: ['AA-201', 'AA-202'], status: 'review' })), 'gr8r task_update AA-201, AA-202 review');
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await api('POST', '/tasks', { project: 'AA', title: 'Release', descMarkdown: 'Longer details' });
  const args = { action: 'task_view', keys };
  const view = card(args);
  const result = await invoke(args);
  view.updateResult({ ...result, isError: result.isError ?? false });
  const collapsed = render(view);
  assert.match(collapsed, /^gr8r task_view AA-201\n✓ AA-201 Release/);
  assert.match(collapsed, /to expand/);
  assert.doesNotMatch(collapsed, /Longer details/);
  view.setExpanded(true);
  assert.ok(result.structuredContent);
  assert.ok(render(view, 180).endsWith(expectString(result.structuredContent.text)));
  assert.match(render(view), /Longer details/);
  const create = { action: 'task_create', project: 'AA', title: `Check ${'🧪'.repeat(60)}` };
  const created = card(create);
  const createdResult = await invoke(create);
  created.updateResult({ ...createdResult, isError: createdResult.isError ?? false });
  const narrow = render(created, 36);
  assert.match(narrow, /✓ Created AA-202.*\n.*\n.*to expand/u);
  assert.equal(narrow.split('\n').length, 4);
  assert.doesNotMatch(render(created, 200), /to expand/);
  const batch = { action: 'task_done', keys: ['AA-201', 'AA-999'] };
  const failure = card(batch);
  const failureResult = await invoke(batch);
  failure.updateResult({ ...failureResult, isError: failureResult.isError ?? false });
  assert.match(render(failure), /Stopped at AA-999.*\n1 change\(s\) applied: AA-201/);
});

await test('expanded Pi cards show the distinct sanitized mutation text hidden by compact receipts', async t => {
  const { api, invoke, tool } = await startWorkspace(t);
  const { card, render } = await cardRenderer(tool);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await api('POST', '/tasks', { project: 'AA', title: 'Release' });
  const comment = { action: 'comment_add', keys: ['AA-201'] };
  /** @type {Array<[Record<string, unknown>, string]>} */
  const cases = [
    [{ ...comment, text: 'First comment' }, 'First comment'],
    [{ ...comment, text: 'Second\u0007comment\nNext line' }, 'Second comment\nNext line'],
    [{ action: 'task_update', keys: comment.keys, description: 'Updated description' }, 'Updated description'],
    [{ action: 'doc_upsert', project: 'AA', title: 'Guide', body: 'Document contents' }, 'Document contents'],
  ];
  for (const [args, expected] of cases) {
    const view = card(args);
    const result = await invoke(args);
    view.updateResult({ ...result, isError: result.isError ?? false });
    const collapsed = render(view);
    assert.doesNotMatch(collapsed, /First|Second|Next line|Updated description|Document contents/);
    assert.match(collapsed, /to expand/);
    view.setExpanded(true);
    const expanded = render(view);
    assert.ok(expanded.includes(expected), expanded);
    assert.ok(result.structuredContent);
    assert.ok(expanded.includes(expectString(result.structuredContent.text)));
  }
});

await test('/gr8r lists active claims and in-progress tasks, scopes by project and opens tasks without a model turn', async t => {
  const { api, call, command, ctx } = await startWorkspace(t);
  for (const key of ['AA', 'BB', 'CC']) {
    await api('POST', '/projects', { name: key, key });
  }
  await call({ action: 'task_create', project: 'AA', title: 'Idle' });
  await call({ action: 'task_create', project: 'AA', title: 'Reserved', description: 'Next steps' });
  await call({ action: 'task_claim', keys: ['AA-202'], status: 'todo' });
  await call({ action: 'task_create', project: 'BB', title: 'Working', status: 'progress' });
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const { initTheme } = await import('@earendil-works/pi-coding-agent');
  const { getKeybindings, stripTerminalSequences } = await import('@earendil-works/pi-tui');
  initTheme('dark');
  /** @type {string[]} */
  const screens = [];
  /** @type {string[]} */
  const keys = [];
  const tui = { terminal: { rows: 20 }, requestRender() {} };
  const theme = {
    bold: (/** @type {string} */ s) => s,
    fg: (/** @type {string} */ _c, /** @type {string} */ s) => s,
    bg: (/** @type {string} */ _c, /** @type {string} */ s) => s,
  };
  /** @param {(tui: unknown, theme: unknown, bindings: unknown, done: (val?: unknown) => void) => { render: (w: number) => string[]; handleInput: (k: string) => void }} factory */
  const custom = factory => {
    const done = t.mock.fn();
    const panel = factory(tui, theme, getKeybindings(), done);
    do {
      screens.push(stripTerminalSequences(panel.render(100).join('\n')));
      const nextKey = keys.shift();
      assert.ok(nextKey !== undefined, 'Unexpected screen');
      panel.handleInput(nextKey);
    } while (done.mock.callCount() === 0);
    return /** @type {unknown} */ (done.mock.calls[0]?.arguments[0]);
  };
  const notify = t.mock.fn();
  /** @param {string} arg */
  const run = arg => command.handler(arg, { ...ctx, mode: 'tui', hasUI: true, ui: { custom, notify } });
  keys.push('\x1b');
  await run('');
  assert.doesNotMatch(expectString(screens[0]), /Idle/);
  assert.match(expectString(screens[0]), /→ AA-202.*pi:Slice worker.*Reserved/);
  assert.match(expectString(screens[0]), /BB-201.*Working/);
  assert.equal(notify.mock.callCount(), 0);
  assert.equal(requests.mock.callCount(), 1);
  keys.push('\r', 'q', '\x1b');
  await run(' aa ');
  assert.doesNotMatch(expectString(screens[1]), /BB-201|Idle/);
  assert.match(expectString(screens[2]), /AA-202.*Reserved[\s\S]*Next steps[\s\S]*back/);
  assert.equal(screens[3], screens[1]);
  keys.push('\r');
  await run('bb-201');
  assert.match(expectString(screens[4]), /BB-201.*Working[\s\S]*close/);
  assert.equal(notify.mock.callCount(), 0);
  await run('AA-999');
  assert.match(expectString(notify.mock.calls[0]?.arguments[0]), /Task not found.*AA-999/);
  assert.equal(notify.mock.calls[0]?.arguments[1], 'error');
  await run('CC');
  assert.match(expectString(notify.mock.calls[1]?.arguments[0]), /No claimed or in-progress tasks/);
  await run('AA BB');
  assert.deepEqual(notify.mock.calls[2]?.arguments, ['Usage: /gr8r [project|key]', 'warning']);
  assert.deepEqual(
    requests.mock.calls.map(c => expectString(c.arguments[0])),
    ['GET', 'GET', 'GET', 'GET', 'GET', 'GET'],
  );
});

await test('/gr8r returns to the list if a task disappears after selection', async t => {
  const { api, call, command, ctx } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await call({ action: 'task_create', project: 'AA', title: 'Removed', status: 'progress' });
  const notify = t.mock.fn();
  const select = t.mock.fn(/** @type {(title: string, options: string[]) => Promise<string | undefined>} */ (async () => undefined));
  select.mock.mockImplementationOnce(async (_title, options) => {
    await api('DELETE', '/tasks/AA-201');
    return options[0];
  });
  await command.handler('AA', { ...ctx, mode: 'rpc', hasUI: true, ui: { select, notify } });
  assert.match(expectString(notify.mock.calls[0]?.arguments[0]), /Task not found/);
  assert.equal(notify.mock.calls[0]?.arguments[1], 'error');
  assert.equal(select.mock.callCount(), 2);
  assert.deepEqual(select.mock.calls[1]?.arguments, select.mock.calls[0]?.arguments);
});

await test('task viewer scrolls by line, page and wheel, clamping at the edges and on resize', async t => {
  const { showTask } = await import('../../extensions/gr8r-view.js');
  const { getKeybindings, stripTerminalSequences } = await import('@earendil-works/pi-tui');
  const done = t.mock.fn();
  const tui = await createTestTui(8);
  const theme = await createBlankTheme();
  /** @type {(import('@earendil-works/pi-tui').Component & { handleMouse?: (e: import('@earendil-works/pi-tui').TuiMouseEvent) => unknown }) | undefined} */
  let capturedView;
  const ctx = {
    mode: /** @type {const} */ ('tui'),
    ui: {
      select: async () => undefined,
      /**
       * @template T
       * @param {(ui: import('@earendil-works/pi-tui').TUI, th: import('@earendil-works/pi-coding-agent').Theme, bindings: import('@earendil-works/pi-tui').KeybindingsManager, close: (result: T) => void) => (import('@earendil-works/pi-tui').Component & { dispose?(): void }) | Promise<import('@earendil-works/pi-tui').Component & { dispose?(): void }>} factory
       * @returns {Promise<T>}
       */
      custom: factory => {
        /** @type {PromiseWithResolvers<T>} */
        const deferred = Promise.withResolvers();
        const created = factory(tui, theme, getKeybindings(), value => {
          done();
          deferred.resolve(value);
        });
        assert.ok(!(created instanceof Promise));
        capturedView = created;
        return deferred.promise;
      },
    },
  };
  const text = Array.from({ length: 16 }, (_, i) => `Line ${i + 1}`).join('\n');
  const shown = showTask(ctx, text, false);
  const view = capturedView;
  assert.ok(view && typeof view.handleInput === 'function' && typeof view.handleMouse === 'function');
  const rendered = () =>
    renderComponentLines(view.render(70))
      .split('\n')
      .map(line => stripTerminalSequences(line).trim());
  const top = () => {
    const lines = rendered();
    assert.equal(lines[0], 'Line 1');
    const first = lines[1];
    assert.ok(first !== undefined);
    return first;
  };
  assert.equal(top(), 'Line 2');
  /** @type {Array<[string, number]>} */
  const steps = [
    ['\x1b[B', 3],
    ['\x1b[6~', 7],
    ['\x1b[A', 6],
    ['\x1b[5~', 2],
  ];
  for (const [input, line] of steps) {
    view.handleInput(input);
    assert.equal(top(), `Line ${line}`);
  }
  /** @type {import('@earendil-works/pi-tui').TuiMouseEvent} */
  const bigWheel = {
    type: 'wheel',
    button: 'none',
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 0,
    width: 70,
    height: 8,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: 30,
  };
  view.handleMouse(bigWheel);
  assert.equal(top(), 'Line 13');
  assert.deepEqual(view.handleMouse({ ...bigWheel, wheelDelta: 1 }), { handled: true, render: false });
  tui.terminal = { ...tui.terminal, rows: 12 };
  assert.equal(top(), 'Line 9');
  view.handleInput('\x1b[H');
  assert.equal(top(), 'Line 2');
  view.handleInput('\x1b[F');
  assert.equal(top(), 'Line 9');
  view.handleInput('\x1b');
  await shown;
  assert.equal(done.mock.callCount(), 1);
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

await test('ensureDiscovery requests deferred images when inspecting the session branch', async () => {
  const { emit, notify } = register();
  /** @type {unknown[][]} */
  const calls = [];
  const ctx = {
    sessionManager: {
      getBranch: (/** @type {...unknown[]} */ ...args) => {
        calls.push(args);
        return [{ type: 'message', message: { role: 'system', toolsRemoved: [{ name: 'tool_search' }] } }];
      },
    },
    ui: { notify },
  };
  await emit('session_start', { type: 'session_start', reason: 'startup' }, ctx);
  await emit('session_tree', {}, ctx);
  assert.deepEqual(calls, [
    [undefined, { images: 'defer' }],
    [undefined, { images: 'defer' }],
  ]);
});

for (const acceptsOptions of [true, false]) {
  await test(`recovery entry reads ${acceptsOptions ? 'defer images' : 'retry without options when the host rejects them'}`, async t => {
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
    for (const event of ['session_start', 'session_tree']) {
      calls.length = 0;
      await emit(event, { type: event }, ctx);
      assert.deepEqual(calls, acceptsOptions ? [[{ images: 'defer' }]] : [[{ images: 'defer' }], []]);
    }
  });
}

await test('minimal tool-only host without pi.events, pi.appendEntry, or hasUI loads and executes cleanly', async t => {
  const { api } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Minimal', key: 'MIN' });

  /** @type {import('../../extensions/gr8r.js').Gr8rRegisteredTool | undefined} */
  let registeredTool;
  gr8rExtension({
    registerTool(def) {
      registeredTool = def;
    },
  });
  assert.ok(registeredTool);

  const statusRes = expectToolResult(await registeredTool.execute('min-1', { action: 'status' }, undefined, undefined, {}));
  assert.notEqual(statusRes.isError, true);
  assert.match(firstText(statusRes), /connected/);

  const createRes = expectToolResult(
    await registeredTool.execute('min-2', { action: 'task_create', project: 'MIN', title: 'Tool-only task' }, undefined, undefined, {}),
  );
  assert.notEqual(createRes.isError, true);
  assert.match(firstText(createRes), /Created MIN-201/);

  // Host with lifecycle hooks but without pi.events or pi.appendEntry handles nested tool_result without throwing.
  /** @typedef {{ sessionManager: import('../../extensions/gr8r-recovery.js').RecoverySessionManager; ui?: { notify: (message: string, type?: 'info' | 'warning' | 'error') => void } | undefined }} MinimalEventContext */
  /** @type {Map<string, Array<(event: unknown, ctx: MinimalEventContext) => Promise<void> | void>>} */
  const handlers = new Map();
  gr8rExtension({
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool() {},
  });
  /**
   * @param {string} event
   * @param {unknown} payload
   * @param {MinimalEventContext} eventCtx
   */
  const emitMinimal = async (event, payload, eventCtx) => {
    for (const handler of handlers.get(event) ?? []) {
      await handler(payload, eventCtx);
    }
  };
  /** @type {MinimalEventContext} */
  const minimalCtx = {
    sessionManager: {
      getBranch: () => [{ type: 'message', id: 'a1', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'codemode' }] } }],
      getSessionId: () => 'min-session',
    },
  };
  await emitMinimal('session_start', { type: 'session_start' }, minimalCtx);
  await emitMinimal(
    'tool_result',
    {
      type: 'tool_result',
      toolName: 'gr8r',
      toolCallId: 'c1/1',
      parentToolCallId: 'c1',
      input: { action: 'task_create' },
      details: createRes.details,
    },
    minimalCtx,
  );
  await emitMinimal('turn_end', {}, minimalCtx);
  await emitMinimal('agent_settled', {}, minimalCtx);
  await emitMinimal('session_shutdown', {}, minimalCtx);
});
