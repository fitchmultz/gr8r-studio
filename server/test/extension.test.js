import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs, { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Gr8rClient, runCli } from '../../cli/gr8r.js';
import { executeGr8rAction } from '../../extensions/gr8r-action-core.js';
import gr8rExtension from '../../extensions/gr8r.js';
import { startServer } from '../server.js';

const execFileAsync = promisify(execFile);

/** @typedef {import('@earendil-works/pi-coding-agent').ToolDefinition} PiToolDefinition */
/** @typedef {import('@earendil-works/pi-coding-agent').ToolExposure} PiToolExposure */
/** @typedef {{ type: 'text'; text: string }} TextContent */
/** @typedef {{ rev?: number; keys?: string[]; count?: number; action?: string; text?: string; nextOffset?: number; apiBase?: string }} ToolDetails */
/** @typedef {{ isError?: boolean; content: TextContent[]; details: ToolDetails; structuredContent?: ToolDetails }} ToolResult */
/** @typedef {{ text: string; details: ToolDetails; structuredContent: ToolDetails }} CallResult */
/** @typedef {{ name: string; description?: string; label: string; exposure: PiToolExposure; promptGuidelines: string[]; parameters: PiToolDefinition['parameters']; outputSchema: NonNullable<PiToolDefinition['outputSchema']>; execute: (id: string, args: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => Promise<unknown> }} RegisteredTool */
/** @typedef {{ handler: (arg: string, ctx: unknown) => Promise<void> }} RegisteredCommand */
/** @typedef {{ emit: (channel: string, data: unknown) => boolean; on: (channel: string, handler: (data: unknown) => void) => () => void; listenerCount: (channel: string) => number }} RecoveryBus */
/** @typedef {{ type: string; id: string; customType?: string; data?: unknown; message?: { role: string; content?: unknown; toolName?: string; toolCallId?: string } }} BranchEntry */
/** @typedef {{ id: string; key: string; title: string; status: string; descMarkdown?: string; claimedBy: string | null; claimedSessionId?: string | null; claimedAt?: number | null; claimExpiresAt?: number | null; archived?: boolean; projectArchived?: boolean; subtasks: Array<{ done: boolean; title?: string }>; receipt?: { sessionId?: string } }} ServerTask */
/** @typedef {{ text: string; needsOwner?: boolean; agent?: string }} ServerComment */
/** @typedef {{ id: string; slug: string; bodyMarkdown?: string }} ServerDoc */
/** @typedef {{ mock: { calls: Array<{ arguments: unknown[] }> } }} MockTracker */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function expectRecord(value) {
  assert.ok(isRecord(value), 'Expected plain object');
  return value;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function expectString(value) {
  assert.ok(typeof value === 'string', 'Expected string');
  return value;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function expectNumber(value) {
  assert.ok(typeof value === 'number', 'Expected number');
  return value;
}

/**
 * @param {unknown} value
 * @returns {unknown[]}
 */
function expectArray(value) {
  assert.ok(Array.isArray(value), 'Expected array');
  return value;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function expectStringArray(value) {
  return expectArray(value).map(item => expectString(item));
}

/**
 * @param {unknown} value
 * @returns {value is ToolDetails}
 */
function isToolDetails(value) {
  if (!isRecord(value)) {
    return false;
  }
  if (value.rev !== undefined && typeof value.rev !== 'number') {
    return false;
  }
  if (value.keys !== undefined && !(Array.isArray(value.keys) && value.keys.every(item => typeof item === 'string'))) {
    return false;
  }
  if (value.count !== undefined && typeof value.count !== 'number') {
    return false;
  }
  if (value.action !== undefined && typeof value.action !== 'string') {
    return false;
  }
  if (value.text !== undefined && typeof value.text !== 'string') {
    return false;
  }
  if (value.nextOffset !== undefined && typeof value.nextOffset !== 'number') {
    return false;
  }
  if (value.apiBase !== undefined && typeof value.apiBase !== 'string') {
    return false;
  }
  return true;
}

/**
 * @param {unknown} value
 * @returns {value is import('@earendil-works/pi-ai').JsonValue}
 */
function isJsonValue(value) {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  return isRecord(value) && Object.values(value).every(isJsonValue);
}

/**
 * @param {unknown} value
 * @returns {value is ToolResult}
 */
function isToolResult(value) {
  if (!isRecord(value) || !Array.isArray(value.content) || !isToolDetails(value.details)) {
    return false;
  }
  if (!value.content.every(part => isRecord(part) && part.type === 'text' && typeof part.text === 'string')) {
    return false;
  }
  if (value.isError !== undefined && typeof value.isError !== 'boolean') {
    return false;
  }
  if (value.structuredContent !== undefined && !isToolDetails(value.structuredContent)) {
    return false;
  }
  return true;
}

/**
 * @param {unknown} value
 * @returns {ToolResult}
 */
function expectToolResult(value) {
  assert.ok(isToolResult(value), 'Expected tool result');
  return value;
}

/**
 * @param {ToolResult} result
 * @returns {string}
 */
function firstText(result) {
  const first = result.content[0];
  assert.ok(first);
  return first.text;
}

/**
 * @param {unknown} value
 * @returns {ServerTask}
 */
function expectTask(value) {
  const rec = expectRecord(value);
  const subtasks = expectArray(rec.subtasks).map(item => {
    const sub = expectRecord(item);
    assert.ok(typeof sub.done === 'boolean');
    return { done: sub.done };
  });
  /** @type {ServerTask} */
  const task = {
    id: expectString(rec.id),
    key: expectString(rec.key),
    title: expectString(rec.title),
    status: expectString(rec.status),
    claimedBy: rec.claimedBy === null ? null : expectString(rec.claimedBy),
    subtasks,
  };
  if (rec.descMarkdown !== undefined) {
    task.descMarkdown = expectString(rec.descMarkdown);
  }
  if (rec.claimedSessionId === null || typeof rec.claimedSessionId === 'string') {
    task.claimedSessionId = rec.claimedSessionId;
  }
  if (rec.claimedAt === null || typeof rec.claimedAt === 'number') {
    task.claimedAt = rec.claimedAt;
  }
  if (rec.claimExpiresAt === null || typeof rec.claimExpiresAt === 'number') {
    task.claimExpiresAt = rec.claimExpiresAt;
  }
  if (rec.archived !== undefined) {
    assert.ok(typeof rec.archived === 'boolean');
    task.archived = rec.archived;
  }
  if (rec.projectArchived !== undefined) {
    assert.ok(typeof rec.projectArchived === 'boolean');
    task.projectArchived = rec.projectArchived;
  }
  if (rec.receipt !== undefined && rec.receipt !== null) {
    const receipt = expectRecord(rec.receipt);
    task.receipt = typeof receipt.sessionId === 'string' ? { sessionId: receipt.sessionId } : {};
  }
  return task;
}

/**
 * @param {unknown} value
 * @returns {ServerComment}
 */
function expectComment(value) {
  const rec = expectRecord(value);
  /** @type {ServerComment} */
  const comment = { text: expectString(rec.text) };
  if (rec.needsOwner !== undefined) {
    assert.ok(typeof rec.needsOwner === 'boolean');
    comment.needsOwner = rec.needsOwner;
  }
  if (rec.agent !== undefined) {
    comment.agent = expectString(rec.agent);
  }
  return comment;
}

/**
 * @param {unknown} value
 * @returns {ServerDoc}
 */
function expectDoc(value) {
  const rec = expectRecord(value);
  /** @type {ServerDoc} */
  const doc = { id: expectString(rec.id), slug: expectString(rec.slug) };
  if (rec.bodyMarkdown !== undefined) {
    doc.bodyMarkdown = expectString(rec.bodyMarkdown);
  }
  return doc;
}

/** @returns {Promise<void>} */
function flushImmediate() {
  return new Promise(resolve => {
    setImmediate(resolve);
  });
}

/**
 * Capture `Gr8rClient.prototype.request` before any test replaces it with `t.mock.method`.
 * @returns {(this: Gr8rClient, method: string, apiPath: string, body?: unknown, signal?: AbortSignal) => Promise<unknown>}
 */
function captureOriginalGr8rRequest() {
  /** @type {unknown} */
  const raw = Object.getOwnPropertyDescriptor(Gr8rClient.prototype, 'request')?.value;
  assert.ok(typeof raw === 'function', 'Expected Gr8rClient.prototype.request');
  return async function (method, apiPath, body, signal) {
    /** @type {unknown} */
    const result = await Reflect.apply(raw, this, [method, apiPath, body, signal]);
    return result;
  };
}

const originalGr8rRequest = captureOriginalGr8rRequest();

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
 * @param {Record<string, unknown>} [search]
 * @param {(customType: string, data: unknown) => void} [appendEntry]
 */
function register(search = {}, appendEntry) {
  /** @type {RegisteredTool[]} */
  const tools = [];
  /** @type {Map<string, RegisteredCommand>} */
  const commands = new Map();
  const emitter = new EventEmitter();
  /** @type {RecoveryBus} */
  const events = {
    emit: (channel, data) => emitter.emit(channel, data),
    on: (channel, handler) => {
      emitter.on(channel, handler);
      return () => {
        emitter.off(channel, handler);
      };
    },
    listenerCount: channel => emitter.listenerCount(channel),
  };
  /** @type {Map<string, Array<(event: unknown, ctx: unknown) => unknown>>} */
  const hooks = new Map();
  /**
   * @param {string} name
   * @param {unknown} [event]
   * @param {unknown} [ctx]
   */
  const emit = async (name, event, ctx) => {
    for (const listener of hooks.get(name) ?? []) {
      await listener(event, ctx);
    }
  };
  /**
   * @param {unknown} value
   * @returns {value is { sessionManager: import('../../extensions/gr8r-recovery.js').RecoverySessionManager; ui?: { notify: (message: string, type?: 'info' | 'warning' | 'error') => void } | undefined }}
   */
  const isHookContext = value =>
    typeof value === 'object' &&
    value !== null &&
    'sessionManager' in value &&
    typeof value.sessionManager === 'object' &&
    value.sessionManager !== null &&
    'getBranch' in value.sessionManager &&
    typeof value.sessionManager.getBranch === 'function';
  /** @type {string[]} */
  let active = ['read'];
  /** @type {string[]} */
  const warnings = [];
  gr8rExtension({
    ...(appendEntry ? { appendEntry } : {}),
    registerTool: (/** @type {RegisteredTool} */ tool) => {
      tools.push(tool);
    },
    registerCommand: (/** @type {string} */ name, /** @type {RegisteredCommand} */ command) => {
      commands.set(name, command);
    },
    events,
    on: (name, handler) => {
      hooks.set(name, [...(hooks.get(name) ?? []), (event, ctx) => handler(event, isHookContext(ctx) ? ctx : { sessionManager: { getBranch: () => [] } })]);
    },
    getAllTools: () => [...tools, { name: 'tool_search', reachesTools: () => 'all', ...search }],
    getActiveTools: () => active,
    setActiveTools: (/** @type {string[]} */ nextTools) => {
      active = nextTools;
    },
  });
  assert.equal(tools.length, 1);
  const tool = tools[0];
  const command = commands.get('gr8r');
  assert.ok(tool && command);
  return {
    tool,
    command,
    events,
    emit,
    active: () => active,
    warnings,
    notify: (/** @type {string} */ message) => {
      warnings.push(message);
    },
  };
}

await test('Pi registers one deferred gr8r tool and leaves an explicitly removed tool_search off', async () => {
  const { tool, emit, active, notify, warnings } = register();
  assert.equal(tool.name, 'gr8r');
  assert.equal(tool.label, 'Gr8r');
  assert.equal(tool.exposure, 'deferred');
  assert.ok(tool.promptGuidelines.every(line => line.includes('gr8r')));
  const params = expectRecord(tool.parameters);
  assert.deepEqual(params.required, ['action']);
  assert.equal(params.additionalProperties, false);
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
 * @param {import('node:test').TestContext} t
 * @param {(customType: string, data: unknown) => void} [appendEntry]
 */
async function startWorkspace(t, appendEntry) {
  const dir = await mkdtemp(join(tmpdir(), 'gr8r-extension-test-'));
  const token = 'extension-test-token';
  /** @type {unknown} */
  const started = await startServer({ dataFile: join(dir, 'state.sqlite'), distDir: dir, token, trustBootstrap: 'none' });
  const serverRec = expectRecord(started);
  const port = expectNumber(serverRec.port);
  const closeServer = serverRec.close;
  assert.ok(typeof closeServer === 'function');
  const httpServer = serverRec.server;
  assert.ok(httpServer instanceof http.Server);
  /** @type {Record<string, string>} */
  const env = {
    GR8R_CONFIG: join(dir, 'config.json'),
    GR8R_URL: `http://127.0.0.1:${port}`,
    GR8R_TOKEN: token,
    GR8R_PROXY: 'direct',
    GR8R_AGENT: 'env-agent',
    PI_SESSION_ID: 'env-session',
  };
  /** @type {Record<string, string | undefined>} */
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const { tool, command, events, emit } = register({}, appendEntry);
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await emit('session_shutdown');
    if (typeof closeServer === 'function') {
      await Promise.resolve(closeServer.call(serverRec));
    }
    await rm(dir, { recursive: true, force: true });
  });
  const client = new Gr8rClient({ env });
  /** @type {{ sessionManager: { getSessionName: () => string | undefined; getSessionId: () => string; getSessionFile: () => never; getBranch?: (...args: unknown[]) => unknown; getLeafId?: () => string | undefined } }} */
  const ctx = {
    sessionManager: {
      getSessionName: () => 'Slice worker',
      getSessionId: () => '27cfbbe8-5c0d-4822-8bcd-a49d259b77e0',
      getSessionFile: () => assert.fail('The Pi tool should use the live session name or ID without consulting the journal'),
    },
  };
  /**
   * @param {string} method
   * @param {string} apiPath
   * @param {unknown} [body]
   * @returns {Promise<Record<string, unknown>>}
   */
  const api = async (method, apiPath, body) => {
    /** @type {unknown} */
    const res = await client.request(method, apiPath, body);
    return expectRecord(res);
  };
  const { compile } = await import('@earendil-works/pi-schema');
  const output = compile(tool.outputSchema);
  /**
   * @param {unknown} args
   * @param {AbortSignal} [signal]
   * @param {unknown} [context]
   * @returns {Promise<ToolResult>}
   */
  const invoke = async (args, signal, context = ctx) => {
    const result = expectToolResult(await tool.execute('call', args, signal, undefined, context));
    if (result.isError === true) {
      assert.equal(result.structuredContent, undefined);
    } else {
      assert.equal(output.check(result.structuredContent), true);
      assert.ok(result.structuredContent);
      assert.equal(result.structuredContent.text, firstText(result));
    }
    return result;
  };
  /**
   * @param {unknown} args
   * @returns {Promise<CallResult>}
   */
  const call = async args => {
    const result = await invoke(args);
    assert.equal(result.isError, undefined, firstText(result));
    assert.ok(result.structuredContent);
    return { text: firstText(result), details: result.details, structuredContent: result.structuredContent };
  };
  return { client, api, ctx, call, invoke, tool, command, emit, events, server: httpServer };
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
    {
      selectedBg: '',
      searchMatchBg: '',
      userMessageBg: '',
      customMessageBg: '',
      toolPendingBg: '',
      toolSuccessBg: '',
      toolErrorBg: '',
    },
    'truecolor',
  );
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
  const agent = expectRecord(transport.agent);
  const freeSockets = expectRecord(agent.freeSockets);
  /** @type {unknown} */
  const other = Object.values(freeSockets).flat()[0];
  assert.ok(isRecord(other));
  await emit('session_shutdown');
  await closed;
  assert.equal(other.destroyed, false);
});

await test('Pi inbox pages reach notifications past the first server page', async t => {
  const { api, call } = await startWorkspace(t);
  const notifs = Array.from({ length: 201 }, (_, i) => ({ id: `n${i}`, at: i, read: false, text: `Item ${i}` }));
  await api('POST', '/sync', { baseRev: 0, state: { data: { tasks: [], notifs } } });
  const page = await call({ action: 'inbox', offset: 199, limit: 1 });
  assert.match(page.text, /200-200 of 201/);
  assert.equal(page.structuredContent.nextOffset, 200);
  const last = await call({ action: 'inbox', offset: page.structuredContent.nextOffset });
  assert.match(last.text, /201-201 of 201/);
  assert.match(last.text, /Item 0/);
  assert.equal(last.structuredContent.nextOffset, undefined);
});

await test('Pi inbox forwards a default limit of 25 to the server and keeps explicit limits', async t => {
  const { call } = await startWorkspace(t);
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  await call({ action: 'inbox' });
  await call({ action: 'inbox', offset: 10, limit: 5 });
  assert.deepEqual(
    requests.mock.calls.map(c => [expectString(c.arguments[0]), expectString(c.arguments[1])]),
    [
      ['GET', '/inbox?limit=25'],
      ['GET', '/inbox?offset=10&limit=5'],
    ],
  );
});

await test('native gr8r runs workspace actions against the server and attributes changes to the current Pi session', async t => {
  const { api, ctx, call, invoke } = await startWorkspace(t);
  assert.match((await call({ action: 'status' })).text, /connected/);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  assert.match((await call({ action: 'projects' })).text, /AA \[planning\] Alpha/);
  const created = await call({ action: 'task_create', project: 'AA', title: 'Gr8r integration test', subtasks: ['First step', 'Second step'] });
  assert.deepEqual(created.details.keys, ['AA-201']);
  const dependent = await call({ action: 'task_create', project: 'AA', title: 'Follow-up test', deps: ['AA-201'], discoveredFrom: 'AA-201' });
  const listed = await call({ action: 'tasks', project: 'AA', limit: 1 });
  assert.equal(listed.details.count, 2);
  assert.equal(listed.structuredContent.nextOffset, 1);
  assert.match(listed.text, /"offset":1/);
  assert.match((await call({ action: 'tasks', project: 'AA', offset: 1, limit: 1 })).text, /Follow-up test \(blocked by AA-201\)/);
  assert.match((await call({ action: 'tasks', project: 'AA', offset: 20 })).text, /End of 2/);
  assert.match((await call({ action: 'search', query: 'integration test' })).text, /Task AA-201/);

  const claim = await call({ action: 'task_claim', keys: ['AA-201'], ttlMs: 60000 });
  assert.match(claim.text, /pi:Slice worker/);
  const task = expectTask((await api('GET', '/tasks/AA-201')).task);
  assert.equal(task.claimedBy, 'pi:Slice worker');
  assert.equal(task.claimedSessionId, ctx.sessionManager.getSessionId());
  assert.equal(expectNumber(task.claimExpiresAt) - expectNumber(task.claimedAt), 60000);
  assert.match((await call({ action: 'task_release', keys: ['AA-201'], status: 'todo' })).text, /Released AA-201 \[todo\]/);
  assert.equal(expectTask((await api('GET', '/tasks/AA-201')).task).claimedBy, null);

  const comment = await call({ action: 'comment_add', keys: ['AA-201'], text: 'Need a decision', needsOwner: true });
  const commentMatch = /Posted comment (\S+)/.exec(comment.text);
  assert.ok(commentMatch !== null && commentMatch[1] !== undefined);
  const commentId = commentMatch[1];
  assert.match((await call({ action: 'inbox', project: 'AA', unread: true })).text, /Need a decision/);
  await call({ action: 'comment_update', keys: ['AA-201'], commentId, text: 'Decision made', needsOwner: false });
  const comments = expectArray((await api('GET', '/tasks/AA-201')).comments).map(expectComment);
  assert.ok(comments[0]);
  assert.equal(comments[0].text, 'Decision made');
  assert.equal(comments[0].needsOwner, false);
  assert.equal(comments[0].agent, 'pi:Slice worker');
  const override = await call({ action: 'comment_add', keys: ['AA-201'], text: 'Explicit attribution', agent: 'someone-else' });
  assert.deepEqual(override.details.keys, ['AA-201']);
  const fallback = await invoke({ action: 'comment_add', keys: ['AA-201'], text: 'From session ID' }, undefined, {
    sessionManager: { ...ctx.sessionManager, getSessionName: () => undefined },
  });
  assert.equal(fallback.isError, undefined, firstText(fallback));
  const depKey = dependent.details.keys?.[0];
  assert.ok(depKey !== undefined);
  const detail = await call({ action: 'task_view', keys: ['AA-201', depKey] });
  assert.match(detail.text, /\[someone-else\].*Explicit attribution/);
  assert.match(detail.text, /\[pi:27cfbbe8\].*From session ID/);
  assert.match(detail.text, /Spawned follow-ups: AA-202/);

  await call({ action: 'subtask_done', keys: ['AA-201'], targets: ['2'] });
  const subtasks = await call({ action: 'subtask_done', keys: ['AA-201'], all: true });
  assert.match(subtasks.text, /Completed 1 subtask.*2\/2 done/);
  const updated = await call({ action: 'task_update', keys: ['AA-201', 'AA-202'], priority: 'high' });
  assert.deepEqual(updated.details.keys, ['AA-201', 'AA-202']);
  const done = await call({ action: 'task_done', keys: ['AA-201'], commit: 'abc', verified: 'Checked real server' });
  assert.match(done.text, /Unblocked: AA-202 \(Follow-up test\)/);
  assert.equal(expectTask((await api('GET', '/tasks/AA-201')).task).receipt?.sessionId, ctx.sessionManager.getSessionId());
  assert.match((await call({ action: 'task_cancel', keys: ['AA-202'] })).text, /AA-202 \[canceled\]/);

  const doc = await call({ action: 'doc_upsert', project: 'AA', title: 'Runbook', body: 'Initial body' });
  const edited = await call({ action: 'doc_upsert', project: 'AA', doc: 'runbook', body: 'New **body**' });
  assert.deepEqual(edited.details.keys, doc.details.keys);
  assert.match((await call({ action: 'doc_view', project: 'AA', doc: 'runbook' })).text, /New \*\*body\*\*/);

  // Concurrent doc_upsert for the same new document resolves atomically on the server without creating deploy-notes-2.
  await Promise.all([
    call({ action: 'doc_upsert', project: 'AA', title: 'Deploy Notes', body: 'Version A' }),
    call({ action: 'doc_upsert', project: 'AA', title: 'Deploy Notes', body: 'Version B' }),
  ]);
  const allDocs = expectArray((await api('GET', '/docs?project=AA')).docs)
    .map(expectDoc)
    .filter(d => d.slug.startsWith('deploy-notes'));
  assert.equal(allDocs.length, 1);

  // Search pages past 30 matching tasks without silently dropping task 31.
  for (let i = 0; i < 31; i++) {
    await api('POST', '/tasks', { project: 'AA', title: `Searchable needle ${i}` });
  }
  const searchPage1 = await call({ action: 'search', query: 'Searchable needle' });
  assert.match(searchPage1.text, /\[1-25 of 31\]/);
  const searchPage2 = await call({ action: 'search', query: 'Searchable needle', offset: 25 });
  assert.match(searchPage2.text, /\[26-31 of 31\]/);
});

await test('task receipts show one unchecked result from the returned task without extra reads or implicit completion', async t => {
  const { call, api } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const subtasks = ['Build', `Check\n  rollout ${'🧪'.repeat(100)}`, 'Publish', 'Later'];
  const created = await call({ action: 'task_create', project: 'AA', title: 'Release', subtasks });
  const keys = created.details.keys;
  assert.ok(keys);
  assert.match(created.text, /subtasks 0\/4 · unchecked #1: Build/);
  assert.doesNotMatch(created.text, /Check|Publish|Later/);
  assert.match((await call({ action: 'task_claim', keys })).text, /subtasks 0\/4 · unchecked #1: Build/);
  const marked = await call({ action: 'subtask_done', keys, targets: ['1', 'Publish'] });
  assert.match(marked.text, /Completed 2 subtasks .*2\/4 done\) · rev \d+ · unchecked #2: Check rollout 🧪+…$/u);
  assert.doesNotMatch(marked.text, /Build|Publish|Later|\n|\p{Surrogate}/u);
  assert.ok(marked.text.length < 160);
  const milestone = await call({ action: 'task_update', keys, verified: 'Build and publish passed' });
  assert.match(milestone.text, /AA-201 \[progress\] Release · subtasks 2\/4 · rev \d+ · unchecked #2: Check rollout/);
  const done = await call({ action: 'task_done', keys });
  assert.match(done.text, /AA-201 \[done\] Release · subtasks 2\/4 · rev \d+ · unchecked #2: Check rollout/);
  assert.deepEqual(
    requests.mock.calls.map(c => expectString(c.arguments[0])),
    ['POST', 'POST', 'GET', 'PATCH', 'PATCH', 'PATCH', 'PATCH'],
  );
  const task = expectTask((await api('GET', '/tasks/AA-201')).task);
  assert.equal(task.status, 'done');
  assert.deepEqual(
    task.subtasks.map(s => s.done),
    [true, false, true, false],
  );
  assert.deepEqual(
    Object.keys(marked.details).sort((a, b) => a.localeCompare(b)),
    ['action', 'apiBase', 'count', 'keys', 'rev'],
  );
});

await test('parallel completion receipts show which checklist is newer when the second call commits first', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const created = await call({ action: 'task_create', project: 'AA', title: 'Release', subtasks: ['Build', 'Publish', 'Verify'] });
  const keys = created.details.keys;
  assert.ok(keys);
  await call({ action: 'subtask_done', keys, targets: ['1', '2'] });

  // Pi presents results in call order. Hold only the final subtask write until the close commits.
  /** @type {PromiseWithResolvers<void>} */
  const closed = Promise.withResolvers();
  /**
   * @this {Gr8rClient}
   * @param {string} method
   * @param {string} reqPath
   * @param {unknown} [body]
   * @param {AbortSignal} [signal]
   */
  async function delayedRequest(method, reqPath, body, signal) {
    if (reqPath.includes('/subtasks/')) {
      await closed.promise;
    }
    /** @type {unknown} */
    const res = await originalGr8rRequest.call(this, method, reqPath, body, signal);
    return res;
  }
  const requests = t.mock.method(Gr8rClient.prototype, 'request', delayedRequest);
  const [marked, done] = await Promise.all([
    call({ action: 'subtask_done', keys, targets: ['3'] }),
    call({ action: 'task_done', keys }).finally(() => {
      closed.resolve();
    }),
  ]);
  assert.equal(requests.mock.callCount(), 3);
  const markedRev = expectNumber(marked.details.rev);
  const doneRev = expectNumber(done.details.rev);
  assert.ok(markedRev > doneRev);
  assert.equal(marked.text, `Completed 1 subtask on AA-201 (3/3 done) · rev ${markedRev}.`);
  assert.equal(done.text, `Updated 1 task.\nAA-201 [done] Release · subtasks 2/3 · rev ${doneRev} · unchecked #3: Verify`);
});

await test('batch closures keep unchecked items with their own task and stay quiet for one-offs and completed lists', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  /**
   * @param {string} title
   * @param {string[]} [subtasks]
   */
  const create = (title, subtasks) => call({ action: 'task_create', project: 'AA', title, subtasks });
  const one = await create('One-off');
  assert.doesNotMatch(one.text, /subtasks|unchecked/);
  await create('Ready', ['Check']);
  await create('Deferred', ['Run audit']);
  await create('Follow-up', ['Notify']);
  const complete = await call({ action: 'subtask_done', keys: ['AA-202'], all: true });
  assert.match(complete.text, /1\/1 done\) · rev \d+\.$/);
  const batch = await call({ action: 'task_update', keys: ['AA-201', 'AA-202', 'AA-203', 'AA-204'], status: 'done' });
  const rev = expectNumber(batch.details.rev);
  assert.deepEqual(batch.text.split('\n'), [
    'Updated 4 tasks.',
    'AA-201 [done] One-off',
    'AA-202 [done] Ready',
    `AA-203 [done] Deferred · subtasks 0/1 · rev ${rev - 1} · unchecked #1: Run audit`,
    `AA-204 [done] Follow-up · subtasks 0/1 · rev ${rev} · unchecked #1: Notify`,
  ]);
});

await test('search shows the matching comment passage on its own page', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const { details } = await call({ action: 'task_create', project: 'AA', title: 'Needle in title', description: 'Needle in description' });
  const text = `${'🧪'.repeat(200)}\nBefore NEEDLE after ${'z'.repeat(300)}`;
  await call({ action: 'comment_add', keys: details.keys, text });
  const args = { action: 'search', query: 'needle', limit: 1 };
  const first = await call(args);
  assert.match(first.text, /^Task AA-201 \[todo\] Needle in title$/m);
  assert.equal(first.structuredContent.nextOffset, 1);
  const second = await call({ ...args, offset: first.structuredContent.nextOffset });
  assert.equal(second.structuredContent.nextOffset, undefined);
  assert.equal(second.details.count, 2);
  assert.deepEqual(second.details.keys, details.keys);
  const [, line] = second.text.split('\n');
  assert.ok(line !== undefined);
  assert.match(line, /^Comment \S+ on AA-201: ….*Before NEEDLE after .*…$/);
  assert.ok(line.isWellFormed());
  const snippet = line.split(': ')[1];
  assert.ok(snippet !== undefined);
  assert.ok(snippet.length <= 160);
});

await test('search locates the literal passage before folding whitespace for display', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const { details } = await call({ action: 'task_create', project: 'AA', title: 'Error  code follow-up' });
  await api('POST', '/github/pull-requests', { repo: 'owner/repo', number: 12, title: 'Restore error code (AA-201)' });
  const text = `Not the error\ncode. ${'x'.repeat(300)}\n\nActual error code.`;
  await call({ action: 'comment_add', keys: details.keys, text });
  const result = await call({ action: 'search', query: 'error code' });
  assert.match(result.text, /owner\/repo#12: Restore error code/);
  assert.match(result.text, /Comment \S+ on AA-201: ….*Actual error code\./);
  assert.doesNotMatch(result.text, /Not the error/);
  const early = await call({ action: 'search', query: 'error\ncode' });
  assert.match(early.text, /Comment \S+ on AA-201: Not the error code\./);
  assert.doesNotMatch(early.text, /Actual error code/);
});

await test('search shows a relevant excerpt when a multi-word query matches across fields', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await call({
    action: 'doc_upsert',
    project: 'AA',
    slug: 'deploy-guide',
    title: `Guide ${'x'.repeat(200)} deploy checklist`,
    body: 'Remember rollback steps.',
  });
  const result = await call({ action: 'search', query: 'deploy rollback' });
  assert.match(result.text, /Doc AA\/deploy-guide: .* — body: Remember rollback steps\.$/m);
});

await test('search uses original text offsets when lowercasing expands a character', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const { details } = await call({ action: 'task_create', project: 'AA', title: 'Follow-up' });
  const text = `${'İ'.repeat(200)}needle${'🧪'.repeat(200)}`;
  await call({ action: 'comment_add', keys: details.keys, text });
  const result = await call({ action: 'search', query: 'NEEDLE' });
  assert.match(expectString(result.structuredContent.text), /…İ+needle🧪+…$/u);
});

await test('search adds the matching description without replacing the task title, status or blockers', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await call({ action: 'task_create', project: 'AA', title: 'Prerequisite' });
  const description = `${'x'.repeat(300)}\n\nResolved **error** code C++`;
  await call({ action: 'task_create', project: 'AA', title: 'Follow-up', deps: ['AA-201'], description });
  const result = await call({ action: 'search', query: 'ERROR CODE C++' });
  assert.match(result.text, /^Task AA-202 \[todo\] Follow-up \(blocked by AA-201\) — ….*Resolved error code C\+\+$/m);
  assert.deepEqual(result.details.keys, ['AA-202']);
});

await test('search identifies the matching linked pull request when the task itself does not mention the query', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await call({ action: 'task_create', project: 'AA', title: 'Follow-up' });
  await api('POST', '/github/pull-requests', { repo: 'owner/repo', number: 12, title: 'Restore previews (AA-201)', headRef: 'fix/snippets' });
  /** @param {string} query */
  const search = async query => (await call({ action: 'search', query })).text;
  assert.match(await search('previews'), /^Task AA-201 \[review\] Follow-up — owner\/repo#12: Restore previews \(AA-201\)$/m);
  assert.match(await search('snippets'), /owner\/repo#12: fix\/snippets/);
  assert.match(await search('repo#12'), /Follow-up — owner\/repo#12$/m);
});

await test('doc_upsert targets a normalized explicit slug, never a matching title', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  /** @param {Record<string, unknown>} fields */
  const upsert = fields => call({ action: 'doc_upsert', project: 'AA', ...fields });
  const original = await upsert({ title: 'Release', slug: 'temporary', body: 'Original' });
  const release = await upsert({ title: 'Final', slug: 'release', body: 'Published' });
  assert.notDeepEqual(release.details.keys, original.details.keys);
  const draft = await upsert({ title: 'Draft', slug: 'Deploy Notes' });
  const edited = await upsert({ title: 'Revised', slug: 'Deploy Notes' });
  assert.deepEqual(edited.details.keys, draft.details.keys);
  const renamed = await upsert({ doc: 'temporary', slug: 'archive' });
  assert.deepEqual(renamed.details.keys, original.details.keys);
  assert.match((await call({ action: 'doc_view', doc: 'archive' })).text, /Original/);
});

await test('document upserts enforce project scope for exact object IDs', async t => {
  const { api, client } = await startWorkspace(t);
  for (const key of ['AA', 'BB']) {
    await api('POST', '/projects', { name: key, key });
  }
  const created = await api('POST', '/docs', { project: 'AA', title: 'Notes', body: 'Keep' });
  const doc = expectDoc(created.doc);
  const rev = expectNumber(created.rev);
  const edit = { doc: { id: doc.id }, project: 'BB', body: 'Wrong project' };
  await assert.rejects(client.request('PUT', '/docs', edit), { status: 404 });
  await assert.rejects(client.request('PUT', '/docs', { ...edit, title: 'Rename' }), { status: 404 });
  const saved = await api('GET', `/docs/${doc.id}`);
  assert.equal(saved.rev, rev);
  assert.equal(expectDoc(saved.doc).bodyMarkdown, 'Keep');
  const updated = await api('PUT', '/docs', { ...edit, project: 'AA', body: 'Edited' });
  assert.equal(expectDoc(updated.doc).id, doc.id);
  assert.equal(expectDoc(updated.doc).bodyMarkdown, 'Edited');
});

await test('invalid explicit slugs never select the generated doc fallback', async t => {
  const { api, client, call, invoke } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const fields = { action: 'doc_upsert', project: 'AA', title: '!!!', body: 'Keep' };
  const original = await call(fields);
  for (const slug of ['!!!', '  ', '']) {
    const result = await invoke({ ...fields, title: 'New', body: 'Overwrite', slug });
    assert.equal(result.isError, true, `accepted slug ${JSON.stringify(slug)}`);
    assert.match(firstText(result), /slug/);
  }
  await assert.rejects(client.request('PUT', '/docs', { doc: 'doc', slug: '---' }), { status: 400 });
  const listed = await api('GET', '/docs?project=AA');
  assert.equal(listed.rev, original.details.rev);
  assert.deepEqual(
    expectArray(listed.docs).map(item => {
      const d = expectDoc(item);
      return [d.slug, d.bodyMarkdown];
    }),
    [['doc', 'Keep']],
  );
});

await test('task batches process a task once across ID, key and case aliases, including moves', async t => {
  const { api, call } = await startWorkspace(t);
  for (const key of ['AA', 'BB']) {
    await api('POST', '/projects', { name: key, key });
  }
  const task = expectTask((await api('POST', '/tasks', { project: 'AA', title: 'First' })).task);
  const keys = [task.id, task.key, task.key.toLowerCase()];
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const result = await call({ action: 'task_update', keys, comment: 'Once', appendDescription: 'Once' });
  assert.equal(requests.mock.callCount(), 1);
  assert.deepEqual(requests.mock.calls[0]?.arguments.slice(0, 2), ['PATCH', '/tasks']);
  assert.equal(result.details.count, 1);
  assert.match(result.text, /Updated 1 task\./);
  const updated = await api('GET', `/tasks/${task.id}`);
  assert.equal(expectArray(updated.comments).length, 1);
  assert.equal(expectTask(updated.task).descMarkdown, 'Once');
  assert.equal((await call({ action: 'task_view', keys })).details.count, 1);
  assert.deepEqual((await call({ action: 'task_update', keys, project: 'BB' })).details.keys, ['BB-201']);
});

await test('an exact ID beats another task’s current or previous key, including before a batch failure', async t => {
  const { api, call, invoke } = await startWorkspace(t);
  for (const key of ['AA', 'BB']) {
    await api('POST', '/projects', { name: key, key });
  }
  const first = expectTask((await api('POST', '/tasks', { project: 'AA', title: 'First' })).task);
  const second = expectTask((await api('POST', '/tasks', { project: 'AA', title: 'Second', id: first.key.toLowerCase() })).task);
  const keys = [first.id, second.id, first.key];
  const expected = [first.key, second.key];
  assert.deepEqual((await call({ action: 'task_view', keys })).details.keys, expected);
  const partial = await invoke({ action: 'task_update', keys: [...keys, 'missing'], comment: 'Once' });
  assert.equal(partial.isError, true);
  assert.deepEqual(partial.details.keys, expected);
  assert.equal(partial.details.count, 2);
  for (const id of [first.id, second.id]) {
    assert.equal(expectArray((await api('GET', `/tasks/${id}`)).comments).length, 1);
  }
  const moved = await call({ action: 'task_update', keys, project: 'BB' });
  assert.deepEqual(moved.details.keys, ['BB-201', 'BB-202']);
});

await test('task and doc paging advances through blank lines and stops at the end', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await call({ action: 'task_create', project: 'AA', title: 'First', description: 'Description' });
  const task = await call({ action: 'task_view', keys: ['AA-201'], limit: 1, offset: 3 });
  assert.equal(task.structuredContent.nextOffset, 4);
  const view = { action: 'doc_view', doc: 'notes', limit: 1 };
  await call({ action: 'doc_upsert', project: 'AA', title: 'Notes', body: 'first\n\nnext\n' });
  const blank = await call({ ...view, offset: 1 });
  assert.equal(blank.structuredContent.nextOffset, 2);
  assert.match((await call({ ...view, offset: blank.structuredContent.nextOffset })).text, /next/);
  assert.equal((await call({ ...view, offset: 3 })).structuredContent.nextOffset, undefined);
  await call({ action: 'doc_upsert', doc: 'notes', body: '' });
  assert.equal((await call(view)).structuredContent.nextOffset, undefined);
});

await test('a long committed prefix never hides the first batch error', async t => {
  const { api, invoke } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const tasks = Array.from({ length: 65 }, (_, i) => ({ title: `Item ${i}` }));
  const created = await api('POST', '/tasks', { project: 'AA', tasks });
  const keys = expectArray(created.tasks).map(item => expectTask(item).key);
  const partial = await invoke({ action: 'task_update', keys: [...keys, 'AA-999'], priority: 'high' });
  assert.equal(partial.isError, true);
  assert.deepEqual(partial.details.keys, keys);
  assert.match(firstText(partial), /Stopped at AA-999: Task not found: AA-999\n65 change\(s\) applied: AA-201/);
});

await test('native gr8r distinguishes an archived project from a newly created task', async t => {
  const { api, call, invoke } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await api('PATCH', '/projects/AA', { archived: true });
  const created = await call({ action: 'task_create', project: 'AA', title: 'New work' });
  const { keys, rev } = created.details;
  const claim = await invoke({ action: 'task_claim', keys, force: true });
  assert.equal(claim.isError, true);
  assert.match(firstText(claim), /AA-201.*project AA is archived/i);
  assert.doesNotMatch(firstText(claim), /archived task|gr8r search|connectivity/i);
  const view = await call({ action: 'task_view', keys });
  assert.equal(view.details.rev, rev);
  for (const result of [created, view, await call({ action: 'tasks', project: 'AA' })]) {
    assert.match(result.text, /project archived/);
    assert.doesNotMatch(result.text, /task archived/);
  }
  assert.match((await call({ action: 'projects', archived: true })).text, /AA .*archived/);
  const task = expectTask((await api('GET', '/tasks/AA-201')).task);
  assert.equal(task.projectArchived, true);
  assert.ok(task.archived !== true);
  assert.equal(task.claimedBy, null);
  await api('PATCH', '/projects/AA', { archived: false });
  assert.doesNotMatch((await call({ action: 'task_claim', keys })).text, /archived/);
});

await test('native gr8r identifies an archived task without blaming its active project', async t => {
  const { api, call, invoke } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const { details } = await call({ action: 'task_create', project: 'AA', title: 'First' });
  await api('PATCH', '/tasks/AA-201', { archived: true });
  const claim = await invoke({ action: 'task_claim', keys: details.keys });
  assert.equal(claim.isError, true);
  assert.match(firstText(claim), /archived task AA-201/);
  assert.doesNotMatch(firstText(claim), /project AA|gr8r search|connectivity/i);
  const view = await call({ action: 'task_view', keys: details.keys });
  assert.match(view.text, /task archived/);
  assert.doesNotMatch(view.text, /project archived/);
});

await test('native gr8r failures reject through codemode and report which batch changes applied', async t => {
  const { api, invoke, tool } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await api('POST', '/tasks', { project: 'AA', title: 'First', subtasks: ['Deferred audit'] });
  await api('POST', '/tasks', { project: 'AA', title: 'Second' });

  const missing = await invoke({ action: 'task_view', keys: ['AA-999'] });
  assert.equal(missing.isError, true);
  assert.match(firstText(missing), /Task not found.*AA-999/);
  assert.match(firstText(missing), /gr8r search/);

  const invalid = await invoke({ action: 'task_create', project: 'AA', ttlMs: 1000 });
  assert.equal(invalid.isError, true);
  assert.match(firstText(invalid), /ttlMs does not apply to task_create/);
  const { createCodemodeExtension, createEventBus, ModelRegistry, ModelRuntime, SessionManager, SettingsManager } =
    await import('@earendil-works/pi-coding-agent');
  const modelDir = await mkdtemp(join(tmpdir(), 'gr8r-codemode-models-'));
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, authPath: join(modelDir, 'auth.json'), refreshOnCreate: true });
  t.after(async () => {
    await modelRuntime.dispose();
    await rm(modelDir, { recursive: true, force: true });
  });
  const settings = SettingsManager.inMemory().getSettings();
  const unused = () => assert.fail('Unexpected ExtensionAPI call in codemode test');
  /** @type {PiToolDefinition | undefined} */
  let codemode;
  /** @type {import('@earendil-works/pi-coding-agent').ToolInfo} */
  const toolInfo = {
    ...tool,
    description: tool.description ?? '',
    sourceInfo: { path: '', source: 'extension', scope: 'temporary', origin: 'top-level' },
  };
  /** @type {import('@earendil-works/pi-coding-agent').ExtensionAPI} */
  const extensionApi = {
    on: () => () => {},
    registerTool: definition => {
      codemode = definition;
    },
    registerCommand: unused,
    registerShortcut: unused,
    registerFlag: unused,
    getFlag: unused,
    registerMessageRenderer: unused,
    registerMarkdownTransformer: unused,
    registerEntryRenderer: unused,
    registerToolRenderer: unused,
    sendMessage: unused,
    sendUserMessage: unused,
    appendEntry: unused,
    appendUsage: unused,
    setSessionName: unused,
    getSessionName: () => undefined,
    setLabel: unused,
    exec: unused,
    getActiveTools: () => [],
    getAllTools: () => [toolInfo],
    registerPendingNamespace: unused,
    getPendingNamespaces: () => [],
    getSettings: () => settings,
    setActiveTools: unused,
    getCommands: () => [],
    setModel: unused,
    getThinkingLevel: unused,
    setThinkingLevel: unused,
    registerProvider: unused,
    unregisterProvider: unused,
    registerMcpServer: unused,
    unregisterMcpServer: unused,
    getMcpServers: () => [],
    registerVirtualModel: unused,
    unregisterVirtualModel: unused,
    events: createEventBus(),
  };
  await createCodemodeExtension({ models: false })(extensionApi);
  assert.ok(codemode);
  /** @type {unknown} */
  const rawAgentParams = tool.parameters;
  assert.ok(isRecord(rawAgentParams));
  /** @type {import('@earendil-works/pi-agent-core').AgentTool} */
  const agentTool = {
    name: tool.name,
    label: tool.label,
    description: tool.description ?? '',
    parameters: rawAgentParams,
    execute: async (id, args, signal, onUpdate) => expectToolResult(await tool.execute(id, args, signal, onUpdate)),
  };
  const blankTheme = await createBlankTheme();
  /** @type {import('@earendil-works/pi-coding-agent').ExtensionUIContext} */
  const unusedUi = {
    select: unused,
    confirm: unused,
    input: unused,
    notify: unused,
    onTerminalInput: unused,
    setStatus: unused,
    setWorkingMessage: unused,
    setWorkingVisible: unused,
    setWorkingIndicator: unused,
    setHiddenThinkingLabel: unused,
    addAutocompleteProvider: unused,
    setWidget: unused,
    setFooter: unused,
    setHeader: unused,
    setTitle: unused,
    custom: unused,
    pasteToEditor: unused,
    setEditorText: unused,
    getEditorText: unused,
    editor: unused,
    setEditorComponent: unused,
    getEditorComponent: unused,
    theme: blankTheme,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: unused,
    getToolsExpanded: () => false,
    setToolsExpanded: unused,
  };
  /** @type {ToolResult | undefined} */
  let partial;
  /** @type {import('@earendil-works/pi-coding-agent').ExtensionToolContext} */
  const codemodeCtx = {
    ui: unusedUi,
    mode: 'print',
    hasUI: false,
    cwd: process.cwd(),
    sessionManager: SessionManager.inMemory(),
    modelRegistry: new ModelRegistry(modelRuntime),
    model: undefined,
    scopedModels: [],
    isIdle: () => true,
    isProjectTrusted: () => true,
    signal: undefined,
    abort: unused,
    hasPendingMessages: () => false,
    shutdown: unused,
    getContextUsage: () => undefined,
    compact: unused,
    getSystemPrompt: () => '',
    tools: [agentTool],
    executeTool: async (name, args, options) => {
      assert.equal(name, 'gr8r');
      partial = await invoke(args, options?.signal);
      /** @type {import('@earendil-works/pi-ai').JsonObject} */
      const toolArgs = {};
      if (isRecord(args)) {
        for (const [key, value] of Object.entries(args)) {
          if (isJsonValue(value)) {
            toolArgs[key] = value;
          }
        }
      }
      return {
        toolCall: { type: 'toolCall', id: 'gr8r-batch/1', name: 'gr8r', arguments: toolArgs },
        result: partial,
        isError: partial.isError === true,
      };
    },
  };
  const script = expectToolResult(
    await codemode.execute(
      'gr8r-batch',
      {
        code: `
        try {
          await tools.gr8r({ action: "task_done", keys: ["AA-201", "AA-999", "AA-202"] });
          return "Unexpected success";
        } catch (error) {
          return error.message;
        }
      `,
      },
      new AbortController().signal,
      undefined,
      codemodeCtx,
    ),
  );
  assert.notEqual(script.isError, true, JSON.stringify(script));
  assert.match(script.content.map(part => part.text).join('\n'), /1 change\(s\) applied: AA-201/);
  assert.ok(partial);
  assert.equal(partial.isError, true);
  assert.deepEqual(partial.details.keys, ['AA-201']);
  assert.equal(partial.details.count, 1);
  assert.match(firstText(partial), /applied: AA-201.*\n.*task_view/);
  const task = expectTask((await api('GET', '/tasks/AA-201')).task);
  assert.equal(task.status, 'done');
  assert.equal(task.subtasks[0]?.done, false);
  assert.equal(expectTask((await api('GET', '/tasks/AA-202')).task).status, 'todo');
});

await test('native gr8r cancels before sending, aborts an in-flight HTTP request, and identifies an uncertain write', { timeout: 5000 }, async t => {
  const { api, invoke } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await api('POST', '/tasks', { project: 'AA', title: 'Before' });
  const cancelled = await invoke({ action: 'task_update', keys: ['AA-201'], title: 'Never sent' }, AbortSignal.abort());
  assert.equal(cancelled.isError, true);
  assert.match(firstText(cancelled), /Cancelled/);
  assert.equal(expectTask((await api('GET', '/tasks/AA-201')).task).title, 'Before');

  const controller = new AbortController();
  /** @type {PromiseWithResolvers<Record<string, unknown>>} */
  const reached = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const socketClosed = Promise.withResolvers();
  const proxy = http.createServer((req, res) => {
    res.on('close', () => {
      socketClosed.resolve();
    });
    const handle = async () => {
      /** @type {Buffer[]} */
      const chunks = [];
      for await (const rawChunk of req) {
        /** @type {unknown} */
        const chunk = rawChunk;
        if (chunk instanceof Uint8Array) {
          chunks.push(Buffer.from(chunk));
        } else {
          chunks.push(Buffer.from(expectString(chunk)));
        }
      }
      const method = req.method ?? 'GET';
      const reqUrl = req.url ?? '/';
      /** @type {unknown} */
      const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const result = await api(method, reqUrl.slice('/api'.length), parsedBody);
      reached.resolve(result);
      // The real server committed, but the client has not received a response.
    };
    handle().catch((/** @type {unknown} */ err) => {
      reached.reject(err);
      res.destroy(err instanceof Error ? err : new Error(String(err)));
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => {
    proxy.closeAllConnections();
    return new Promise(resolve => {
      proxy.close(() => {
        resolve(undefined);
      });
    });
  });
  const addr = proxy.address();
  assert.ok(addr !== null && typeof addr === 'object');
  process.env.GR8R_URL = `http://127.0.0.1:${addr.port}`;
  const inFlight = invoke({ action: 'task_update', keys: ['AA-201'], title: 'Committed without response' }, controller.signal);
  assert.equal(expectTask((await reached.promise).task).title, 'Committed without response');
  controller.abort();
  const interrupted = await inFlight;
  await socketClosed.promise;
  assert.equal(interrupted.isError, true);
  assert.match(firstText(interrupted), /Cancelled.*\n.*unknown outcome.*\n.*task_view/);
});

await test('native gr8r caps large tool replies and provides the full text and a continuation', async t => {
  const { api, call, emit } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const body = '🧪'.repeat(17000);
  await api('POST', '/docs', { project: 'AA', title: 'Long line', bodyMarkdown: body });
  const args = { action: 'doc_view', project: 'AA', doc: 'long-line' };
  const result = await call(args);
  assert.ok(Buffer.byteLength(result.text) <= 50 * 1024);
  assert.ok(result.text.split('\n').length <= 2000);
  const savedMatch = /Full output: (.+?result\.txt)\./.exec(result.text);
  assert.ok(savedMatch !== null && savedMatch[1] !== undefined);
  const saved = savedMatch[1];
  assert.equal((await readFile(saved, 'utf8')).split('\n')[1], body);
  const offsetMatch = /"offset":(\d+)/.exec(result.text);
  assert.ok(offsetMatch !== null && offsetMatch[1] !== undefined);
  const offset = Number(offsetMatch[1]);
  assert.ok(offset > 0);
  assert.match((await call({ ...args, offset })).text, /\[2-3 of 3\]/);

  // A failed removal must not skip another output or leave stale paths for a later shutdown.
  const secondMatch = /Full output: (.+?result\.txt)\./.exec((await call(args)).text);
  assert.ok(secondMatch !== null && secondMatch[1] !== undefined);
  const second = secondMatch[1];
  const originalRm = rm;
  const failure = new Error('busy');
  const remove = t.mock.method(fs, 'rm', async (/** @type {import('node:fs').PathLike} */ dir, /** @type {import('node:fs').RmOptions | undefined} */ opts) => {
    if (join(String(dir), 'result.txt') === saved) {
      throw failure;
    }
    return originalRm(dir, opts);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(emit('session_shutdown'), err => {
      assert.ok(err instanceof AggregateError);
      assert.deepEqual(err.errors, [failure]);
      return true;
    });
    await assert.rejects(readFile(second), { code: 'ENOENT' });
    await emit('session_shutdown');
    assert.equal(remove.mock.callCount(), 2);
  } finally {
    remove.mock.restore();
    syncBuiltinESMExports();
    await rm(dirname(saved), { recursive: true, force: true });
  }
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
  const { api, client, ctx: baseCtx, invoke, emit, events } = await startWorkspace(t, appendEntry);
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
        stdout: (/** @type {string} */ line) => {
          lines.push(line);
        },
      }),
      0,
    );
    const command = `gr8r ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}`;
    const output = lines.join('\n');
    return bash(command, output, nested ? { content: [], structuredContent: { output, truncated: false, exit_code: 0 } } : {}, nested);
  };
  return { api, client, ctx, create, lifecycle, evidence, expect, direct, bash, cli, branch };
}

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
    deps.push(expectTask((await create(`Dependency ${i}`)).task).key);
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
    keys.push(expectTask((await create(`${title} ${'x'.repeat(150)}`, { subtasks })).task).key);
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
    expectRecord(custom.data).changes,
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
    keys.push(expectTask((await create(title)).task).key);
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

await test('gr8r extension defers loading gr8r-actions.js, cli/gr8r.js, and src/core/domain.js until first execute()', async () => {
  const extensionUrl = new URL('../../extensions/gr8r.js', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    import { registerHooks } from 'node:module';
    const loaded = [];
    registerHooks({
      resolve(specifier, context, next) {
        const res = next(specifier, context);
        if (
          res.url.endsWith('/extensions/gr8r-actions.js') ||
          res.url.endsWith('/cli/gr8r.js') ||
          res.url.endsWith('/src/core/domain.js')
        ) {
          loaded.push(res.url);
        }
        return res;
      },
    });
    const { default: gr8rExtension } = await import(${JSON.stringify(extensionUrl)});
    ${register.toString()}
    const { emit, tool } = register();
    const ctx = {
      sessionManager: {
        getBranch: () => [],
        getSessionId: () => 'session-1',
        getSessionName: () => 'tester',
      },
      ui: { notify: () => {} },
    };
    await emit('session_start', { type: 'session_start', reason: 'startup' }, ctx);
    await emit('session_tree', {}, ctx);
    await emit('agent_settled', {}, ctx);
    const beforeExecute = [...loaded];
    await tool.execute('call-1', { action: 'unknown_action' }, undefined, undefined, ctx);
    const afterExecute = [...loaded];
    process.stdout.write(JSON.stringify({ beforeExecute, afterExecute }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script]);
  const parsed = expectRecord(JSON.parse(stdout));
  const beforeExecute = expectStringArray(parsed.beforeExecute);
  const afterExecute = expectStringArray(parsed.afterExecute);
  assert.deepEqual(beforeExecute, []);
  assert.ok(afterExecute.some(url => url.endsWith('/extensions/gr8r-actions.js')));
  assert.ok(afterExecute.some(url => url.endsWith('/cli/gr8r.js')));
  assert.ok(afterExecute.some(url => url.endsWith('/src/core/domain.js')));
});

await test('non-JSON HTTP 200 HTML response and malformed or whitespace confirmations reject with outcomeUnknown', async t => {
  const htmlServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>Proxy auth page</body></html>');
  });
  htmlServer.listen(0, '127.0.0.1');
  await once(htmlServer, 'listening');
  t.after(
    () =>
      new Promise(resolve => {
        htmlServer.closeAllConnections();
        htmlServer.close(() => {
          resolve(undefined);
        });
      }),
  );
  const addr = htmlServer.address();
  assert.ok(addr !== null && typeof addr === 'object');
  const prevUrl = process.env.GR8R_URL;
  const prevToken = process.env.GR8R_TOKEN;
  const prevConfig = process.env.GR8R_CONFIG;
  process.env.GR8R_URL = `http://127.0.0.1:${String(addr.port)}`;
  process.env.GR8R_TOKEN = 'test-token';
  process.env.GR8R_CONFIG = '/dev/null';
  t.after(() => {
    if (prevUrl === undefined) {
      delete process.env.GR8R_URL;
    } else {
      process.env.GR8R_URL = prevUrl;
    }
    if (prevToken === undefined) {
      delete process.env.GR8R_TOKEN;
    } else {
      process.env.GR8R_TOKEN = prevToken;
    }
    if (prevConfig === undefined) {
      delete process.env.GR8R_CONFIG;
    } else {
      process.env.GR8R_CONFIG = prevConfig;
    }
  });

  const { tool, emit } = register();
  t.after(() => emit('session_shutdown'));
  const ctx = {
    sessionManager: {
      getSessionId: () => 'html-session',
      getSessionName: () => 'tester',
    },
  };
  const created = expectToolResult(await tool.execute('call-html', { action: 'task_create', project: 'AA', title: 'Should fail' }, undefined, undefined, ctx));
  assert.equal(created.isError, true);
  assert.equal(created.details.count, 0);
  assert.equal(created.structuredContent, undefined);
  assert.match(firstText(created), /Invalid JSON response.*HTTP 200/);
  assert.match(firstText(created), /unknown outcome/);
  assert.match(firstText(created), /action "tasks" or "search"/);
  assert.doesNotMatch(firstText(created), /action "task_view"/);
  assert.doesNotMatch(firstText(created), /Created \[\]/);

  /**
   * @param {unknown} response
   * @returns {import('../../extensions/gr8r-action-core.js').Gr8rActionClient}
   */
  const mockClient = response => ({
    apiBase: 'http://127.0.0.1:9999/api',
    agent: 'pi:tester',
    sessionId: 'mock-session',
    request: async () => response,
    taskViews: async () => [],
    async *patchTasks() {
      if (isRecord(response)) {
        yield response;
      }
    },
    markSubtasksDone: async () => ({
      rev: isRecord(response) ? response.rev : undefined,
      task: isRecord(response) && isRecord(response.task) ? response.task : {},
      results: [],
    }),
  });

  const malformedCases = [
    { args: { action: 'task_create', project: 'AA', title: 'Whitespace key' }, response: { rev: 1, task: { key: '   ' } } },
    { args: { action: 'task_create', project: 'AA', title: 'Missing rev' }, response: { rev: '1', task: { key: 'AA-1' } } },
    { args: { action: 'comment_add', keys: ['AA-1'], text: 'Hello' }, response: { rev: 2, comment: { id: '  ', taskKey: 'AA-1' } } },
    { args: { action: 'comment_add', keys: ['AA-1'], text: 'Hello' }, response: { rev: 2, comment: { id: 'c1', taskKey: '\t ' } } },
    { args: { action: 'doc_upsert', project: 'AA', title: 'Doc', body: 'hi' }, response: { rev: 3, doc: { id: '   ' } } },
    { args: { action: 'subtask_done', keys: ['AA-1'], all: true }, response: { rev: 4, task: { key: '  ' } } },
  ];
  for (const item of malformedCases) {
    await assert.rejects(
      executeGr8rAction(item.args, mockClient(item.response), () => {}),
      err => {
        assert.ok(err instanceof Error);
        assert.equal('outcomeUnknown' in err ? err.outcomeUnknown : undefined, true);
        return true;
      },
    );
  }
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
      delete details.apiBase;
    }
  }
  const legacy = branch.filter(entry => !isRecord(entry.data) || entry.data.toolCallId === undefined);
  const replayCtx = { sessionManager: { ...ctx.sessionManager, getBranch: () => legacy } };
  const host = register();
  t.after(() => host.emit('session_shutdown'));
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  await host.emit('session_start', {}, replayCtx);
  assert.equal(requests.mock.callCount(), 0);
  process.env.GR8R_URL = betaUrl;
  process.env.GR8R_TOKEN = 'beta-token';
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
  const alphaUrl = process.env.GR8R_URL;
  assert.ok(alphaUrl !== undefined);
  const betaUrl = await betaWorkspace(t);
  await cli(['--url', alphaUrl, 'task', 'create', 'Explicit flag', '-p', 'AA']);
  await cli(['task', 'create', 'Explicit environment', '-p', 'AA']);
  const assistant = branch.findLast(entry => entry.message?.role === 'assistant');
  const content = assistant?.message?.content;
  assert.ok(Array.isArray(content));
  const args = expectRecord(expectRecord(content[0]).arguments);
  args.command = `GR8R_URL=${alphaUrl} ${String(args.command)}`;
  const replayCtx = { sessionManager: { ...ctx.sessionManager, getBranch: () => branch.filter(entry => entry.type === 'message') } };
  const host = register();
  t.after(() => host.emit('session_shutdown'));
  await host.emit('session_start', {}, replayCtx);
  await expect(/Explicit environment.*\n.*Explicit flag/, {}, host.events);
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  process.env.GR8R_URL = betaUrl;
  process.env.GR8R_TOKEN = 'beta-token';
  await host.emit('agent_settled', {}, replayCtx);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(evidence({}, host.events), '');
});

await test('bash workspace survives tree navigation and in-flight URL changes without appendEntry', async t => {
  const { create, expect, evidence, ctx, branch } = await recoverySession(t);
  await create('Alpha same-key task');
  const alphaUrl = process.env.GR8R_URL;
  const alphaToken = process.env.GR8R_TOKEN;
  const betaUrl = await betaWorkspace(t);
  const host = register();
  t.after(() => host.emit('session_shutdown'));
  await host.emit('session_start', {}, ctx);
  process.env.GR8R_URL = betaUrl;
  process.env.GR8R_TOKEN = 'beta-token';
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
        lines.push(line);
      },
    }),
    0,
  );
  process.env.GR8R_URL = alphaUrl;
  process.env.GR8R_TOKEN = alphaToken;
  await host.emit('session_tree', {}, ctx);
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const receipt = { ...call, role: 'toolResult', content: [{ type: 'text', text: lines.join('\n') }] };
  await host.emit('tool_result', { ...receipt, input }, ctx);
  branch.push({ type: 'message', id: 'result', message: receipt });
  await host.emit('session_tree', {}, ctx);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(evidence({}, host.events), '');
  process.env.GR8R_URL = betaUrl;
  process.env.GR8R_TOKEN = 'beta-token';
  await host.emit('agent_settled', {}, ctx);
  await expect(/Beta same-key task/, {}, host.events);
});

await test('recovery isolates workspaces across branch replay and mid-session GR8R_URL switches', async t => {
  const { direct, cli, evidence, expect, branch, ctx, lifecycle } = await recoverySession(t);
  const alphaUrl = process.env.GR8R_URL;
  const alphaToken = process.env.GR8R_TOKEN;
  await direct({ action: 'task_create', project: 'AA', title: 'Alpha direct task' });
  await direct({ action: 'task_create', project: 'AA', title: 'Alpha nested task' }, true);
  await cli(['task', 'create', 'Alpha bash task', '-p', 'AA']);
  await expect(/Alpha bash task.*\n.*Alpha nested task.*\n.*Alpha direct task/);
  const betaUrl = await betaWorkspace(t);

  // Switch GR8R_URL mid-session without session_start: synchronous evidence must immediately drop Alpha cache.
  process.env.GR8R_URL = betaUrl;
  process.env.GR8R_TOKEN = 'beta-token';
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
  process.env.GR8R_URL = alphaUrl;
  process.env.GR8R_TOKEN = alphaToken;
  assert.equal(evidence(), '');
  await lifecycle('agent_settled');
  await expect(/Alpha bash task/);

  // Switching back to Beta and creating a Beta task produces ONLY Beta evidence.
  process.env.GR8R_URL = betaUrl;
  process.env.GR8R_TOKEN = 'beta-token';
  const betaCustom = branch.find(entry => entry.type === 'custom');
  assert.ok(betaCustom && isRecord(betaCustom.data) && typeof betaCustom.data.apiBase === 'string');
  await direct({ action: 'task_create', project: 'AA', title: 'Beta created task' });
  await expect(/Beta created task/);
  assert.doesNotMatch(evidence(), /Alpha/);

  // A bash command started on Alpha (tool_call) whose tool_result lands after switching GR8R_URL to Beta
  // records Alpha's apiBase and never leaks into Beta's active recovery.
  process.env.GR8R_URL = alphaUrl;
  process.env.GR8R_TOKEN = alphaToken;
  /** @type {string[]} */
  const inFlightLines = [];
  assert.equal(
    await runCli(['task', 'create', 'Alpha in-flight bash', '-p', 'AA'], {
      stdout: line => {
        inFlightLines.push(line);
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
  process.env.GR8R_URL = betaUrl;
  process.env.GR8R_TOKEN = 'beta-token';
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
  const persistedInflight = branch.findLast(entry => entry.type === 'custom' && isRecord(entry.data) && entry.data.toolCallId === inFlightCallId);
  assert.ok(persistedInflight && isRecord(persistedInflight.data));
  assert.ok(alphaUrl !== undefined);
  assert.equal(persistedInflight.data.apiBase, `${alphaUrl}/api`);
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
      entry => entry.type === 'custom' && isRecord(entry.data) && entry.data.toolCallId === inFlightCallId && entry.data.apiBase === `${alphaUrl}/api`,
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
  const forkedWithoutScope = forkedAtResult.filter(entry => !(entry.type === 'custom' && isRecord(entry.data) && entry.data.toolCallId === inFlightCallId));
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
        createLines.push(line);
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
        startLines.push(line);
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
