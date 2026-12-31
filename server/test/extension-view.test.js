import assert from 'node:assert/strict';
import test from 'node:test';
import { Gr8rClient } from '../../cli/client.js';
import { expectString, expectToolResult, startWorkspace } from './extension-harness.js';

/** @import { RegisteredTool } from './extension-harness.js' */

/** @returns {Promise<import('@earendil-works/pi-coding-agent').Theme>} */
async function createBlankTheme() {
  const { Theme } = await import('@earendil-works/pi-coding-agent');
  return new Theme(
    {
      accent: '',
      border: '',
      borderAccent: '',
      borderMuted: '',
      success: '',
      error: '',
      warning: '',
      muted: '',
      dim: '',
      text: '',
      thinkingText: '',
      scrollbarTrack: '',
      scrollbarThumb: '',
      searchMatchText: '',
      userMessageText: '',
      customMessageText: '',
      customMessageLabel: '',
      toolTitle: '',
      toolOutput: '',
      mdHeading: '',
      mdLink: '',
      mdLinkUrl: '',
      mdCode: '',
      mdCodeBlock: '',
      mdCodeBlockBorder: '',
      mdQuote: '',
      mdQuoteBorder: '',
      mdHr: '',
      mdListBullet: '',
      toolDiffAdded: '',
      toolDiffRemoved: '',
      toolDiffContext: '',
      syntaxComment: '',
      syntaxKeyword: '',
      syntaxFunction: '',
      syntaxVariable: '',
      syntaxString: '',
      syntaxNumber: '',
      syntaxType: '',
      syntaxOperator: '',
      syntaxPunctuation: '',
      thinkingOff: '',
      thinkingMinimal: '',
      thinkingLow: '',
      thinkingMedium: '',
      thinkingHigh: '',
      thinkingXhigh: '',
      thinkingMax: '',
      bashMode: '',
    },
    { selectedBg: '', searchMatchBg: '', userMessageBg: '', customMessageBg: '', toolPendingBg: '', toolSuccessBg: '', toolErrorBg: '' },
    'truecolor',
  );
}

/** @param {number} [rows] @returns {Promise<import('@earendil-works/pi-tui').TuiMainScreen>} */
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
  /** @param {InstanceType<typeof ToolExecutionComponent>} component @param {number} [width] */
  const render = (component, width = 96) => stripTerminalSequences(component.render(width).join('\n')).trim().replace(/ +\n/g, '\n');
  return { card, render };
}

await test('Pi cards identify action and target, expand full output, and sanitize hidden mutation text', async t => {
  const { api, invoke, tool } = await startWorkspace(t, { projects: ['AA'] });
  const { card, render } = await cardRenderer(tool);
  const keys = ['AA-201'];
  assert.equal(render(card({ action: 'task_view', keys: 'AA-201' })), 'gr8r task_view AA-201');
  assert.equal(render(card({ action: 'subtask_done', keys, targets: ['step'] })), 'gr8r subtask_done AA-201 step');
  assert.equal(render(card({ action: 'task_create', project: 'AA', title: 'Plan\nrelease', description: 'Body' })), 'gr8r task_create [AA] "Plan release"');
  assert.equal(render(card({ action: 'task_update', keys: ['AA-201', 'AA-202'], status: 'review' })), 'gr8r task_update AA-201, AA-202 review');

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

  /** @type {Array<[Record<string, unknown>, string]>} */
  const hiddenPayloads = [
    [{ action: 'comment_add', keys, text: 'Note\u0007with\nNext line' }, 'Note with\nNext line'],
    [{ action: 'task_update', keys, description: 'Updated description' }, 'Updated description'],
    [{ action: 'doc_upsert', project: 'AA', title: 'Guide', body: 'Document contents' }, 'Document contents'],
  ];
  for (const [mutArgs, expected] of hiddenPayloads) {
    const mutCard = card(mutArgs);
    const mutResult = await invoke(mutArgs);
    mutCard.updateResult({ ...mutResult, isError: mutResult.isError ?? false });
    const mutCollapsed = render(mutCard);
    assert.doesNotMatch(mutCollapsed, /Note|Next line|Updated description|Document contents/);
    assert.match(mutCollapsed, /to expand/);
    mutCard.setExpanded(true);
    const expanded = render(mutCard);
    assert.ok(expanded.includes(expected), expanded);
    assert.ok(mutResult.structuredContent);
    assert.ok(expanded.includes(expectString(mutResult.structuredContent.text)));
  }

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

await test('/gr8r lists active claims and in-progress tasks, scopes by project, and opens tasks read-only', async t => {
  const { call, command, ctx } = await startWorkspace(t, { projects: ['AA', 'BB', 'CC'] });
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
  assert.ok(requests.mock.calls.length > 0 && requests.mock.calls.every(c => expectString(c.arguments[0]) === 'GET'));
});

await test('/gr8r returns to the list if a task disappears after selection', async t => {
  const { api, call, command, ctx } = await startWorkspace(t, { projects: ['AA'] });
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

await test('task viewer scrolls by line, page, and wheel, clamping at the edges and on resize', async t => {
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
  const top = () => {
    const lines = view.render(70).map(line => stripTerminalSequences(line).trim());
    assert.equal(lines[0], 'Line 1');
    const first = lines[1];
    assert.ok(first !== undefined);
    return first;
  };
  assert.equal(top(), 'Line 2');
  for (const [input, line] of /** @type {const} */ ([
    ['\x1b[B', 3],
    ['\x1b[6~', 7],
    ['\x1b[A', 6],
    ['\x1b[5~', 2],
  ])) {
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
