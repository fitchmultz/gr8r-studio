import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Gr8rClient } from '../../cli/client.js';
import { isRecord } from '../../cli/json.js';
import gr8rExtension from '../../extensions/gr8r.js';
import { startServer } from '../server.js';

export { isRecord };

/** @typedef {import('@earendil-works/pi-coding-agent').ToolDefinition} PiToolDefinition */
/** @typedef {import('@earendil-works/pi-coding-agent').ToolExposure} PiToolExposure */
/** @typedef {{ type: 'text'; text: string }} TextContent */
/** @typedef {{ rev?: number; keys?: string[]; count?: number; action?: string; text?: string; nextOffset?: number; apiBase?: string }} ToolDetails */
/** @typedef {{ isError?: boolean; content: TextContent[]; details: ToolDetails; structuredContent?: ToolDetails }} ToolResult */
/** @typedef {{ text: string; details: ToolDetails; structuredContent: ToolDetails }} CallResult */
/**
 * @typedef {{
 *   name: string;
 *   description?: string;
 *   label: string;
 *   exposure: PiToolExposure;
 *   promptGuidelines: string[];
 *   parameters: PiToolDefinition['parameters'];
 *   outputSchema: NonNullable<PiToolDefinition['outputSchema']>;
 *   execute: (id: string, args: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => Promise<unknown>;
 * }} RegisteredTool
 */
/** @typedef {{ handler: (arg: string, ctx: unknown) => Promise<void> }} RegisteredCommand */
/**
 * @typedef {{
 *   emit: (channel: string, data: unknown) => boolean;
 *   on: (channel: string, handler: (data: unknown) => void) => () => void;
 *   listenerCount: (channel: string) => number;
 * }} RecoveryBus
 */
/**
 * @typedef {{
 *   id: string;
 *   key: string;
 *   title: string;
 *   status: string;
 *   descMarkdown?: string;
 *   claimedBy: string | null;
 *   claimedSessionId?: string | null;
 *   claimedAt?: number | null;
 *   claimExpiresAt?: number | null;
 *   archived?: boolean;
 *   projectArchived?: boolean;
 *   subtasks: Array<{ done: boolean; title?: string }>;
 *   receipt?: { sessionId?: string };
 * }} ServerTask
 */
/** @typedef {{ id: string; slug: string; bodyMarkdown?: string }} ServerDoc */

/** @param {unknown} value @returns {Record<string, unknown>} */
export function expectRecord(value) {
  assert.ok(isRecord(value), 'Expected plain object');
  return value;
}

/** @param {unknown} value @returns {string} */
export function expectString(value) {
  assert.ok(typeof value === 'string', 'Expected string');
  return value;
}

/** @param {unknown} value @returns {number} */
export function expectNumber(value) {
  assert.ok(typeof value === 'number', 'Expected number');
  return value;
}

/** @param {unknown} value @returns {unknown[]} */
export function expectArray(value) {
  assert.ok(Array.isArray(value), 'Expected array');
  return value;
}

/** @param {unknown} value @returns {value is ToolDetails} */
function isToolDetails(value) {
  if (!isRecord(value)) {
    return false;
  }
  for (const key of ['rev', 'count', 'nextOffset']) {
    if (value[key] !== undefined && typeof value[key] !== 'number') {
      return false;
    }
  }
  for (const key of ['action', 'text', 'apiBase']) {
    if (value[key] !== undefined && typeof value[key] !== 'string') {
      return false;
    }
  }
  return value['keys'] === undefined || (Array.isArray(value['keys']) && value['keys'].every(item => typeof item === 'string'));
}

/** @param {unknown} value @returns {value is ToolResult} */
function isToolResult(value) {
  if (!isRecord(value) || !Array.isArray(value['content']) || !isToolDetails(value['details'])) {
    return false;
  }
  if (!value['content'].every(part => isRecord(part) && part['type'] === 'text' && typeof part['text'] === 'string')) {
    return false;
  }
  if (value['isError'] !== undefined && typeof value['isError'] !== 'boolean') {
    return false;
  }
  return value['structuredContent'] === undefined || isToolDetails(value['structuredContent']);
}

/** @param {unknown} value @returns {ToolResult} */
export function expectToolResult(value) {
  assert.ok(isToolResult(value), 'Expected tool result');
  return value;
}

/** @param {ToolResult} result @returns {string} */
export function firstText(result) {
  const first = result.content[0];
  assert.ok(first);
  return first.text;
}

/** @param {unknown} value @returns {ServerTask} */
export function expectTask(value) {
  const rec = expectRecord(value);
  const subtasks = expectArray(rec['subtasks']).map(item => {
    const sub = expectRecord(item);
    assert.ok(typeof sub['done'] === 'boolean');
    return { done: sub['done'] };
  });
  /** @type {ServerTask} */
  const task = {
    id: expectString(rec['id']),
    key: expectString(rec['key']),
    title: expectString(rec['title']),
    status: expectString(rec['status']),
    claimedBy: rec['claimedBy'] === null ? null : expectString(rec['claimedBy']),
    subtasks,
  };
  if (rec['descMarkdown'] !== undefined) {
    task.descMarkdown = expectString(rec['descMarkdown']);
  }
  if (rec['claimedSessionId'] === null || typeof rec['claimedSessionId'] === 'string') {
    task.claimedSessionId = rec['claimedSessionId'];
  }
  if (rec['claimedAt'] === null || typeof rec['claimedAt'] === 'number') {
    task.claimedAt = rec['claimedAt'];
  }
  if (rec['claimExpiresAt'] === null || typeof rec['claimExpiresAt'] === 'number') {
    task.claimExpiresAt = rec['claimExpiresAt'];
  }
  if (rec['archived'] !== undefined) {
    assert.ok(typeof rec['archived'] === 'boolean');
    task.archived = rec['archived'];
  }
  if (rec['projectArchived'] !== undefined) {
    assert.ok(typeof rec['projectArchived'] === 'boolean');
    task.projectArchived = rec['projectArchived'];
  }
  if (rec['receipt'] !== undefined && rec['receipt'] !== null) {
    const receipt = expectRecord(rec['receipt']);
    task.receipt = typeof receipt['sessionId'] === 'string' ? { sessionId: receipt['sessionId'] } : {};
  }
  return task;
}

/** @param {unknown} value @returns {ServerDoc} */
export function expectDoc(value) {
  const rec = expectRecord(value);
  /** @type {ServerDoc} */
  const doc = { id: expectString(rec['id']), slug: expectString(rec['slug']) };
  if (rec['bodyMarkdown'] !== undefined) {
    doc.bodyMarkdown = expectString(rec['bodyMarkdown']);
  }
  return doc;
}

/** @returns {Promise<void>} */
export function flushImmediate() {
  return new Promise(resolve => {
    setImmediate(resolve);
  });
}

/**
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string | undefined>} overrides
 * @returns {void}
 */
export function withEnv(t, overrides) {
  /** @type {Record<string, string | undefined>} */
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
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

export const originalGr8rRequest = captureOriginalGr8rRequest();

/**
 * Self-contained so lazy-load subprocess tests can serialize `register.toString()`.
 * @param {Record<string, unknown>} [search]
 * @param {(customType: string, data: unknown) => void} [appendEntry]
 */
export function register(search = {}, appendEntry) {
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
  /** @param {string} name @param {unknown} [event] @param {unknown} [ctx] */
  const emit = async (name, event, ctx) => {
    for (const listener of hooks.get(name) ?? []) {
      await listener(event, ctx);
    }
  };
  /**
   * @param {unknown} value
   * @returns {value is {
   *   sessionManager: import('../../extensions/gr8r-recovery.js').RecoverySessionManager;
   *   ui?: { notify: (message: string, type?: 'info' | 'warning' | 'error') => void } | undefined;
   * }}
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

/**
 * @param {import('node:test').TestContext} t
 * @param {{ appendEntry?: ((customType: string, data: unknown) => void) | undefined; projects?: readonly string[] | undefined }} [options]
 */
export async function startWorkspace(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'gr8r-extension-test-'));
  const token = 'extension-test-token';
  /** @type {unknown} */
  const started = await startServer({ dataFile: join(dir, 'state.sqlite'), distDir: dir, token, trustBootstrap: 'none' });
  const serverRec = expectRecord(started);
  const port = expectNumber(serverRec['port']);
  const closeServer = serverRec['close'];
  assert.ok(typeof closeServer === 'function');
  const httpServer = serverRec['server'];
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
  withEnv(t, env);
  const { tool, command, events, emit } = register({}, options.appendEntry);
  const client = new Gr8rClient({ env });
  t.after(async () => {
    client.destroy();
    try {
      await emit('session_shutdown');
    } finally {
      try {
        await Promise.resolve(closeServer.call(serverRec));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
  /**
   * @type {{
   *   sessionManager: {
   *     getSessionName: () => string | undefined;
   *     getSessionId: () => string;
   *     getSessionFile: () => never;
   *     getBranch?: (...args: unknown[]) => unknown;
   *     getLeafId?: () => string | undefined;
   *   };
   * }}
   */
  const ctx = {
    sessionManager: {
      getSessionName: () => 'Slice worker',
      getSessionId: () => '27cfbbe8-5c0d-4822-8bcd-a49d259b77e0',
      getSessionFile: () => assert.fail('The Pi tool should use the live session name or ID without consulting the journal'),
    },
  };
  /** @param {string} method @param {string} apiPath @param {unknown} [body] @returns {Promise<Record<string, unknown>>} */
  const api = async (method, apiPath, body) => {
    /** @type {unknown} */
    const res = await client.request(method, apiPath, body);
    return expectRecord(res);
  };
  for (const key of options.projects ?? []) {
    await api('POST', '/projects', { name: key === 'AA' ? 'Alpha' : key, key });
  }
  const { compile } = await import('@earendil-works/pi-schema');
  const output = compile(tool.outputSchema);
  /** @param {unknown} args @param {AbortSignal} [signal] @param {unknown} [context] @returns {Promise<ToolResult>} */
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
  /** @param {unknown} args @returns {Promise<CallResult>} */
  const call = async args => {
    const result = await invoke(args);
    assert.equal(result.isError, undefined, firstText(result));
    assert.ok(result.structuredContent);
    return { text: firstText(result), details: result.details, structuredContent: result.structuredContent };
  };
  return { client, api, ctx, call, invoke, tool, command, emit, events, server: httpServer };
}
