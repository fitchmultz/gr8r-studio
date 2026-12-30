import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGr8rDurableExtension } from '../../extensions/durable/index.js';
import {
  assertArray,
  assertConstructor,
  assertFunction,
  assertRecord,
  callAsyncMethod,
  callMethod,
  getProp,
  importDynamicModule,
  isCallable,
  isRecord,
  pollUntil,
  resolvePackageDir,
  verifyPackageGraph,
} from './common.mjs';

/** @type {(actual: unknown, expected: unknown, message?: string | Error) => void} */
const strictEqual = assert.strictEqual;

/**
 * @import { DurableOptions } from '../../extensions/durable/core.js';
 * @import { CellId, DynamicFn, PlainRecord } from './common.mjs';
 */

/**
 * @typedef {{
 *   readonly durable: PlainRecord;
 *   readonly sqliteNode: PlainRecord;
 *   readonly codemodeMod: PlainRecord;
 *   readonly piCodemode: PlainRecord;
 *   readonly piAi: PlainRecord;
 *   readonly backgroundContext: unknown;
 * }} DurableHost
 * @typedef {{
 *   readonly createModels: DynamicFn;
 *   readonly fauxProvider: DynamicFn;
 *   readonly fauxAssistantMessage: DynamicFn;
 *   readonly fauxText: DynamicFn;
 *   readonly fauxToolCall: DynamicFn;
 * }} FauxHelpers
 * @typedef {{
 *   readonly storage: unknown;
 *   readonly harness: unknown;
 *   readonly root: unknown;
 *   readonly close: () => Promise<void>;
 * }} OpenedDurable
 */

/**
 * @param {DurableHost} host
 * @returns {FauxHelpers}
 */
export function getFauxHelpers(host) {
  return {
    createModels: assertFunction(host.piAi['createModels'], 'pi-ai.createModels'),
    fauxProvider: assertFunction(host.piAi['fauxProvider'], 'pi-ai.fauxProvider'),
    fauxAssistantMessage: assertFunction(host.piAi['fauxAssistantMessage'], 'pi-ai.fauxAssistantMessage'),
    fauxText: assertFunction(host.piAi['fauxText'], 'pi-ai.fauxText'),
    fauxToolCall: assertFunction(host.piAi['fauxToolCall'], 'pi-ai.fauxToolCall'),
  };
}

/**
 * @param {unknown} message
 * @returns {string}
 */
export function messageText(message) {
  if (!isRecord(message)) {
    return '';
  }
  const content = message['content'];
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content.map(part => (isRecord(part) && typeof part['text'] === 'string' ? part['text'] : '')).join('\n');
}

/**
 * @param {PlainRecord} requestContext
 * @returns {string}
 */
export function latestUserText(requestContext) {
  const msgs = assertArray(requestContext['messages'], 'requestContext.messages');
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    if (isRecord(msg) && msg['role'] === 'user') {
      return messageText(msg);
    }
  }
  return '';
}

/**
 * @param {PlainRecord} requestContext
 * @returns {PlainRecord | undefined}
 */
export function lastNonSystemMessage(requestContext) {
  const msgs = assertArray(requestContext['messages'], 'requestContext.messages');
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    if (isRecord(msg) && msg['role'] !== 'system') {
      return msg;
    }
  }
  return;
}

/**
 * @param {string | URL | Request} input
 * @returns {string}
 */
export function requestUrlString(input) {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

/**
 * @param {PlainRecord} requestContext
 * @returns {string}
 */
export function replayGr8rSection(requestContext) {
  /** @type {Map<string, string>} */
  const shown = new Map();
  const msgs = Array.isArray(requestContext['messages']) ? requestContext['messages'] : [];
  for (const msg of msgs) {
    if (!isRecord(msg) || msg['role'] !== 'system' || !isRecord(msg['sections'])) {
      continue;
    }
    for (const [key, value] of Object.entries(msg['sections'])) {
      if (value === null) {
        shown.delete(key);
      } else if (typeof value === 'string') {
        shown.set(key, value);
      }
    }
  }
  return shown.get('gr8r') ?? '';
}

/**
 * @param {FauxHelpers} helpers
 * @param {string} name
 * @param {PlainRecord} args
 * @param {string} [id]
 * @returns {unknown}
 */
export function makeToolCallMessage(helpers, name, args, id) {
  const block = id === undefined ? helpers.fauxToolCall(name, args) : helpers.fauxToolCall(name, args, { id });
  return helpers.fauxAssistantMessage([block], { stopReason: 'toolUse' });
}

/**
 * @param {FauxHelpers} helpers
 * @param {string} text
 * @returns {unknown}
 */
export function makeTextMessage(helpers, text) {
  return helpers.fauxAssistantMessage([helpers.fauxText(text)]);
}

/**
 * @param {(requestContext: PlainRecord, callOptions: unknown, count: number) => unknown} handler
 * @param {number} [steps]
 * @returns {readonly unknown[]}
 */
export function createRoutedResponder(handler, steps = 40) {
  let count = 0;
  /**
   * @param {unknown} requestContext
   * @param {unknown} callOptions
   * @returns {unknown}
   */
  const step = (requestContext, callOptions) => {
    count += 1;
    return handler(assertRecord(requestContext, 'faux requestContext'), callOptions, count);
  };
  return Array.from({ length: steps }, () => step);
}

/**
 * @param {unknown} batches
 * @returns {readonly PlainRecord[]}
 */
function flattenStorageWrites(batches) {
  if (!Array.isArray(batches)) {
    return [];
  }
  /** @type {PlainRecord[]} */
  const writes = [];
  for (const batch of batches) {
    if (!Array.isArray(batch)) {
      continue;
    }
    for (const write of batch) {
      if (isRecord(write)) {
        writes.push(write);
      }
    }
  }
  return writes;
}

/**
 * @param {unknown} batches
 * @param {string} memoName
 * @returns {boolean}
 */
export function hasToolMemoWrite(batches, memoName) {
  return flattenStorageWrites(batches).some(
    write =>
      write['type'] === 'task' &&
      isRecord(write['value']) &&
      write['value']['kind'] === 'pi.tool' &&
      isRecord(write['value']['memos']) &&
      Object.hasOwn(write['value']['memos'], memoName),
  );
}

/**
 * @param {unknown} batches
 * @returns {boolean}
 */
export function hasTerminalToolTaskWrite(batches) {
  return flattenStorageWrites(batches).some(
    write =>
      write['type'] === 'task' &&
      isRecord(write['value']) &&
      write['value']['kind'] === 'pi.tool' &&
      isRecord(write['value']['state']) &&
      write['value']['state']['status'] === 'terminal',
  );
}

/**
 * @param {unknown} storage
 * @param {(batches: unknown) => Promise<void> | void} beforeCommit
 * @returns {unknown}
 */
function wrapStorageBeforeCommit(storage, beforeCommit) {
  const target = assertRecord(storage, 'storage');
  return new Proxy(target, {
    get(obj, prop) {
      if (prop === 'commit') {
        const orig = assertFunction(obj['commit'], 'storage.commit');
        return async (/** @type {unknown} */ batches, /** @type {unknown} */ receive, /** @type {unknown} */ ctx) => {
          await beforeCommit(batches);
          return await Promise.resolve(orig.call(obj, batches, receive, ctx));
        };
      }
      if (typeof prop !== 'string') {
        return;
      }
      const value = obj[prop];
      if (isCallable(value)) {
        return (/** @type {unknown[]} */ ...args) => value.call(obj, ...args);
      }
      return value;
    },
  });
}

/**
 * @param {CellId} cell
 * @param {string} durableRoot
 * @param {string} expectedAncestor
 * @param {string} repoRoot
 * @returns {Promise<{ readonly host: DurableHost; readonly graph: Record<string, string> }>}
 */
export async function loadDurableHost(cell, durableRoot, expectedAncestor, repoRoot) {
  const resolvedDurableEntry = realpathSync(fileURLToPath(import.meta.resolve('@earendil-works/pi-durable')));
  const expectedDurableEntry = realpathSync(join(durableRoot, 'dist/index.js'));
  strictEqual(
    resolvedDurableEntry,
    expectedDurableEntry,
    `Cell ${cell} expected @earendil-works/pi-durable at ${expectedDurableEntry}, got ${resolvedDurableEntry}`,
  );

  const anchor = join(durableRoot, 'package.json');
  const graph = verifyPackageGraph(
    anchor,
    expectedAncestor,
    ['@earendil-works/pi-durable', '@earendil-works/chord', '@earendil-works/pi-ai', '@earendil-works/pi-schema'],
    '1.12.0',
    cell === 4 ? expectedAncestor : undefined,
  );
  graph['gr8r-studio/durable'] = join(repoRoot, 'extensions/durable/index.js');

  const piAiDir = resolvePackageDir('@earendil-works/pi-ai', anchor);
  const chordDir = resolvePackageDir('@earendil-works/chord', anchor);
  const piCodemodeDir = resolvePackageDir('@earendil-works/pi-codemode', anchor);

  const [durable, sqliteNode, codemodeMod, piCodemode, piAi, chordCtx] = await Promise.all([
    importDynamicModule(join(durableRoot, 'dist/index.js')),
    importDynamicModule(join(durableRoot, 'dist/storage/sqlite/node.js')),
    importDynamicModule(join(durableRoot, 'dist/codemode/index.js')),
    importDynamicModule(join(piCodemodeDir, 'dist/index.js')),
    importDynamicModule(join(piAiDir, 'dist/index.js')),
    importDynamicModule(join(chordDir, 'dist/context/index.js')),
  ]);

  if (cell === 3) {
    assert.strictEqual(durable['StorageCapacityError'], undefined, 'Cell 3 Official Durable 1.12.0 must NOT export StorageCapacityError');
  } else {
    assert.notEqual(durable['StorageCapacityError'], undefined, 'Cell 4 Fitch Durable 1.12.0 MUST export StorageCapacityError');
  }
  assert.ok(chordCtx['BACKGROUND_CONTEXT'] !== undefined, 'chord/context must export BACKGROUND_CONTEXT');

  return {
    graph,
    host: {
      durable,
      sqliteNode,
      codemodeMod,
      piCodemode,
      piAi,
      backgroundContext: chordCtx['BACKGROUND_CONTEXT'],
    },
  };
}

/**
 * @param {DurableHost} host
 * @param {{
 *   readonly sqliteFile: string;
 *   readonly extensionOptions: DurableOptions;
 *   readonly responses: readonly unknown[];
 *   readonly withCodemode?: boolean | undefined;
 *   readonly beforeCommit?: ((batches: unknown) => Promise<void> | void) | undefined;
 * }} options
 * @returns {Promise<OpenedDurable>}
 */
export async function openDurableHarness(host, options) {
  const helpers = getFauxHelpers(host);
  const faux = helpers.fauxProvider({ provider: 'faux', models: [{ id: 'faux-1' }] });
  callMethod(faux, 'setResponses', options.responses);
  const models = helpers.createModels();
  callMethod(models, 'setProvider', getProp(faux, 'provider'));

  const registry = assertFunction(host.durable['createRegistry'], 'durable.createRegistry')();

  /** @type {unknown} */
  let sandbox;
  /** @type {unknown} */
  let rawStorage;
  /** @type {unknown} */
  let harness;
  let closed = false;

  const close = async () => {
    if (closed) {
      return;
    }
    closed = true;
    try {
      if (harness !== undefined) {
        await callAsyncMethod(harness, 'close', host.backgroundContext);
      }
    } finally {
      try {
        if (sandbox !== undefined && typeof getProp(sandbox, 'close') === 'function') {
          await callAsyncMethod(sandbox, 'close');
        }
      } finally {
        if (rawStorage !== undefined && typeof getProp(rawStorage, 'close') === 'function') {
          await callAsyncMethod(rawStorage, 'close', host.backgroundContext);
        }
      }
    }
  };

  try {
    if (options.withCodemode === true) {
      const createCodemodeExtension = assertFunction(host.codemodeMod['createCodemodeExtension'], 'codemode.createCodemodeExtension');
      const CodemodeSandboxCtor = assertConstructor(host.piCodemode['CodemodeSandbox'], 'pi-codemode.CodemodeSandbox');
      sandbox = new CodemodeSandboxCtor();
      callMethod(registry, 'install', createCodemodeExtension({ sandbox, models: false }));
    }

    const gr8rExt = createGr8rDurableExtension(options.extensionOptions);
    callMethod(registry, 'install', gr8rExt);

    const openSqlite = assertFunction(host.sqliteNode['openNodeSqliteStorage'], 'sqlite/node.openNodeSqliteStorage');
    rawStorage = await Promise.resolve(openSqlite(options.sqliteFile));
    const storage = options.beforeCommit === undefined ? rawStorage : wrapStorageBeforeCommit(rawStorage, options.beforeCommit);

    const harnessObj = assertRecord(host.durable['Harness'], 'durable.Harness');
    const openFn = assertFunction(harnessObj['open'], 'durable.Harness.open');
    harness = await Promise.resolve(openFn(storage, { models, registry }, host.backgroundContext));
    const root = await callAsyncMethod(harness, 'root', host.backgroundContext, {
      agent: { model: { provider: 'faux', modelId: 'faux-1' } },
    });

    return { storage, harness, root, close };
  } catch (error) {
    try {
      await close();
    } catch (closeError) {
      throw new AggregateError([error, closeError], 'Failed to open durable harness and close partial resources', { cause: closeError });
    }
    throw error;
  }
}

/**
 * @param {DurableHost} host
 * @param {unknown} harness
 * @param {string} description
 * @returns {Promise<void>}
 */
export async function waitForHarnessQuiet(host, harness, description) {
  await callAsyncMethod(harness, 'waitForIdle', host.backgroundContext);
  await pollUntil(
    () => {
      const wake = assertRecord(callMethod(harness, 'wake'), 'harness.wake()');
      return wake['active'] === false;
    },
    description,
    20_000,
  );
  await callAsyncMethod(harness, 'waitForIdle', host.backgroundContext);
}

/**
 * @param {DurableHost} host
 * @param {unknown} conversation
 * @param {string} content
 * @returns {Promise<PlainRecord>}
 */
export async function submitAndWait(host, conversation, content) {
  const submission = await callAsyncMethod(conversation, 'submit', { type: 'input', content }, host.backgroundContext);
  return assertRecord(await callAsyncMethod(submission, 'wait', host.backgroundContext), 'settled submission');
}

/**
 * Submit an input expected to trigger a simulated crash and track `submission.wait`
 * so its settlement is awaited before `opened.close()` (and never left detached).
 *
 * @param {DurableHost} host
 * @param {OpenedDurable} opened
 * @param {string} content
 * @param {() => boolean} hasCrashed
 * @param {string} description
 * @param {() => void} [afterCrash]
 * @returns {Promise<void>}
 */
export async function submitUntilCrash(host, opened, content, hasCrashed, description, afterCrash) {
  /** @type {Promise<readonly PromiseSettledResult<unknown>[]> | undefined} */
  let settledWait;
  try {
    const submission = await callAsyncMethod(opened.root, 'submit', { type: 'input', content }, host.backgroundContext);
    settledWait = Promise.allSettled([callAsyncMethod(submission, 'wait', host.backgroundContext)]);
    await pollUntil(hasCrashed, description, 10_000);
    if (afterCrash !== undefined) {
      afterCrash();
    }
  } finally {
    if (settledWait !== undefined && hasCrashed()) {
      await settledWait;
    }
    try {
      await opened.close();
    } finally {
      if (settledWait !== undefined) {
        await settledWait;
      }
    }
  }
}

/**
 * @param {DurableHost} host
 * @param {unknown} conversation
 * @returns {Promise<readonly PlainRecord[]>}
 */
export async function allConversationEntries(host, conversation) {
  const page = assertRecord(await callAsyncMethod(conversation, 'entries', {}, 500, undefined, host.backgroundContext), 'conversation.entries');
  const items = assertArray(page['items'], 'entries.items');
  return [...items].reverse().map((item, idx) => assertRecord(item, `entries.items[${idx}]`));
}

/**
 * @param {readonly PlainRecord[]} entries
 * @param {string} toolName
 * @returns {readonly PlainRecord[]}
 */
export function findToolResults(entries, toolName) {
  /** @type {PlainRecord[]} */
  const found = [];
  for (const entry of entries) {
    if (entry['kind'] !== 'pi.tool-result' || !Array.isArray(entry['model'])) {
      continue;
    }
    /** @type {unknown} */
    const msg = entry['model'][0];
    if (isRecord(msg) && msg['toolName'] === toolName) {
      found.push(msg);
    }
  }
  return found;
}

/**
 * @param {string} text
 * @returns {string}
 */
export function extractTaskKey(text) {
  const match = /\bAA-\d+\b/.exec(text);
  assert.ok(match !== null, `Expected task key AA-<n> in: ${text}`);
  return match[0];
}
