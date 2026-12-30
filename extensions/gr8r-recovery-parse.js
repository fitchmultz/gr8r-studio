import { normalizeApiBase, normalizeTaskStatus } from '../cli/client-helpers.js';
import { isRecord, optStr, parseJson } from '../cli/json.js';
import { isClosedStatus, ST } from '../src/core/constants.js';
import { ACTIVE_RECOVERY_ACTIONS, REMOVE_RECOVERY_ACTIONS } from './gr8r-schema.js';
import { keyPattern } from './gr8r-shared.js';

/**
 * @import { JsonRecord } from '../cli/json.js'
 * @import { EnvMap } from '../cli/client.js'
 * @typedef {'create' | 'claim' | 'update' | 'close' | 'release' | 'delete' | 'comment' | 'subtask'} CliActionKind
 * @typedef {{ key: string; remove: boolean }} MutationChange
 */

/** @param {JsonRecord} task */
export function closed(task) {
  return isClosedStatus(task['status']) || task['archived'] === true || task['projectArchived'] === true || task['deleted'] === true;
}

/** @type {Record<string, CliActionKind>} */
const cliActions = {
  'task create': 'create',
  'task claim': 'claim',
  'task update': 'update',
  'task edit': 'update',
  'task set': 'update',
  'task start': 'update',
  'task reopen': 'update',
  'task done': 'close',
  'task close': 'close',
  'task complete': 'close',
  'task finish': 'close',
  'task cancel': 'close',
  'task release': 'release',
  'task delete': 'delete',
  'task rm': 'delete',
  'task del': 'delete',
  'comment add': 'comment',
  'task comment': 'comment',
  'subtask done': 'subtask',
  'subtask check': 'subtask',
};

/** @type {Record<Exclude<CliActionKind, 'close'>, RegExp>} */
const receipts = {
  create: /^Created (\S+): .+ \[rev \d+\]$/,
  claim: /^Claimed (\S+) \[.+\] -> (\w+): .+ \[rev \d+\]$/,
  update: /^Updated (\S+) -> (\w+)((?: \((?:task|project) archived\))*): .+ \[rev \d+\]$/,
  release: /^Released (\S+) -> (\w+): .+ \[rev \d+\]$/,
  delete: /^Deleted (\S+) \(\S+\) \[rev \d+\]$/,
  comment: /^Posted comment \S+ on (\S+) \[rev \d+\]$/,
  subtask: /^(?:Subtask \S+ \[x\]|Completed subtask \S+) on (\S+) \(\d+\/\d+\) \[rev \d+\]$/,
};

/**
 * @param {string} command
 * @returns {string[] | undefined}
 */
function tokenizeCommand(command) {
  const token = /[ \t]*((?:[\w-]+=)?)(?:'([^']*)'|"([^"`$\\]*)"|([^\s'"`$\\;|&<>()#]+))(?=\s|$)/y;
  /** @type {string[]} */
  const words = [];
  const trimmed = command.trim();
  while (token.lastIndex < trimmed.length) {
    const match = token.exec(trimmed);
    if (!match) {
      return;
    }
    words.push((match[1] ?? '') + (match[2] ?? match[3] ?? match[4] ?? ''));
  }
  return words;
}

/**
 * @param {string[]} words
 * @param {EnvMap} env
 * @returns {{ apiBase: string | null | undefined } | undefined}
 */
function consumeEnvAndBinary(words, env) {
  let apiBase;
  if (words[0] === 'env') {
    words.shift();
  }
  while (words[0] !== undefined && /^\w+=/.test(words[0])) {
    const [name = '', value = ''] = words[0].split(/=(.*)/s);
    words.shift();
    if (name === 'GR8R_URL') {
      apiBase = value.trim() !== '' ? tryNormalizeApiBase(value) : undefined;
    }
    if (['GR8R_CONFIG', 'HOME', 'XDG_CONFIG_HOME'].includes(name) && value !== env[name]) {
      return;
    }
  }
  const binary = words.shift();
  if (binary === undefined) {
    return;
  }
  if (/(?:^|\/)gr8r$/.test(binary)) {
    return { apiBase };
  }
  if (/(?:^|\/)node$/.test(binary)) {
    const script = words.shift();
    if (script !== undefined && /(?:^|[\\/])cli[\\/]gr8r\.js$/.test(script)) {
      return { apiBase };
    }
  }
  return;
}

/**
 * @param {string[]} words
 * @param {string | null | undefined} envApiBase
 * @returns {{ args: string[]; json: boolean; apiBase: string | undefined } | undefined}
 */
function parseCliFlags(words, envApiBase) {
  let apiBase = envApiBase;
  /** @type {string[]} */
  const args = [];
  let json = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === undefined || word === '--help' || word === '-h') {
      return;
    }
    if (word === '--json') {
      json = true;
    } else if (/^--url(?:=|$)/.test(word)) {
      const url = word === '--url' ? words[++i] : word.slice(6);
      if (url === undefined || url.trim() === '') {
        return;
      }
      apiBase = tryNormalizeApiBase(url);
    } else if (/^--(?:agent|proxy|token)$/.test(word)) {
      i += 1;
    } else if (!/^--(?:agent|proxy|token)=/.test(word)) {
      args.push(word);
    }
  }
  return apiBase === null ? undefined : { args, json, apiBase };
}

/**
 * @param {CliActionKind} action
 * @param {string[]} argsAfterVerb
 * @returns {Set<string> | undefined}
 */
function expectedKeysForArgs(action, argsAfterVerb) {
  /** @type {string[]} */
  const refs = [];
  for (const arg of argsAfterVerb) {
    if (arg.startsWith('-')) {
      break;
    }
    refs.push(arg.toUpperCase());
    if (action !== 'update' && action !== 'close') {
      break;
    }
  }
  const moving = action === 'update' && argsAfterVerb.some(arg => /^(?:-p|--project(?:=|$))/.test(arg));
  const matchKeys = action !== 'create' && !moving && refs.length > 0 && refs.every(ref => keyPattern.test(ref));
  return matchKeys ? new Set(refs) : undefined;
}

/**
 * Accept a single literal invocation. Shell pipelines, substitutions and compound
 * commands cannot reliably attribute stdout to the gr8r process.
 * @param {unknown} command
 * @param {EnvMap} env
 * @returns {{ action: CliActionKind; json: boolean; expected: Set<string> | undefined; apiBase: string | undefined } | undefined}
 */
export function commandArgs(command, env) {
  if (typeof command !== 'string' || !command.includes('gr8r')) {
    return;
  }
  const words = tokenizeCommand(command);
  const usedEnv = words && consumeEnvAndBinary(words, env);
  if (!words || !usedEnv) {
    return;
  }
  const parsed = parseCliFlags(words, usedEnv.apiBase);
  if (!parsed) {
    return;
  }
  const [noun = '', verb = '', ...argsAfterVerb] = parsed.args;
  const actionKey = `${noun} ${verb}`;
  const action = Object.hasOwn(cliActions, actionKey) ? cliActions[actionKey] : undefined;
  if (action === undefined) {
    return;
  }
  return { action, json: parsed.json, apiBase: parsed.apiBase, expected: expectedKeysForArgs(action, argsAfterVerb) };
}

/**
 * @param {JsonRecord} item
 * @returns {MutationChange | undefined}
 */
function parseJsonDeleteItem(item) {
  const key = optStr(item, 'key');
  const isDeleted = item['deleted'] !== undefined && item['deleted'] !== null && item['deleted'] !== false && item['deleted'] !== '';
  return isDeleted && key !== undefined ? { key, remove: true } : undefined;
}

/**
 * @param {Exclude<CliActionKind, 'delete'>} action
 * @param {JsonRecord} item
 * @returns {MutationChange | undefined}
 */
function parseJsonTaskItem(action, item) {
  const task = isRecord(item['task']) ? item['task'] : undefined;
  const status = task ? optStr(task, 'status') : undefined;
  const key = task ? optStr(task, 'key') : undefined;
  if (!task || status === undefined || key === undefined || !Object.hasOwn(ST, status)) {
    return;
  }
  if (action === 'comment' && (!isRecord(item['comment']) || item['comment']['taskKey'] !== key)) {
    return;
  }
  if (action === 'subtask' && (!isRecord(item['subtask']) || item['subtask']['done'] !== true)) {
    return;
  }
  return { key, remove: closed(task) };
}

/**
 * @param {CliActionKind} action
 * @param {unknown} item
 * @returns {MutationChange | undefined}
 */
function parseJsonCliResultItem(action, item) {
  if (!isRecord(item) || !Number.isInteger(item['rev'])) {
    return;
  }
  return action === 'delete' ? parseJsonDeleteItem(item) : parseJsonTaskItem(action, item);
}

/**
 * @param {CliActionKind} action
 * @param {string} output
 * @returns {MutationChange[] | undefined}
 */
function parseJsonCliChanges(action, output) {
  /** @type {unknown} */
  let body;
  try {
    body = parseJson(output);
  } catch {
    return;
  }
  if (!isRecord(body) || !Number.isInteger(body['rev'])) {
    return;
  }
  const results = body['results'] ?? [body];
  if (!Array.isArray(results)) {
    return;
  }
  /** @type {MutationChange[]} */
  const changes = [];
  for (const item of results) {
    const parsed = parseJsonCliResultItem(action, item);
    if (!parsed) {
      return;
    }
    changes.push(parsed);
  }
  return changes;
}

/**
 * @param {CliActionKind} action
 * @param {string} output
 * @returns {MutationChange[] | undefined}
 */
function parseTextCliChanges(action, output) {
  const pattern = receipts[action === 'close' ? 'update' : action];
  /** @type {MutationChange[]} */
  const changes = [];
  for (const line of output.trimEnd().split(/\r?\n/)) {
    if ((action === 'update' || action === 'close') && changes.length > 0 && /^(?:Spawned next occurrence \S+ \(due .+\)|Unblocked: \S+ \(.+\))$/.test(line)) {
      continue;
    }
    const match = pattern.exec(line);
    if (!match) {
      return;
    }
    const [, key = '', status, archived] = match;
    if (status !== undefined && status !== '' && !Object.hasOwn(ST, status)) {
      return;
    }
    changes.push({ key, remove: isClosedStatus(status) || (archived !== undefined && archived !== '') });
  }
  return changes;
}

/**
 * @param {JsonRecord} event
 * @returns {boolean}
 */
function isFailedOrTruncatedBashEvent(event) {
  const data = isRecord(event['structuredContent']) ? event['structuredContent'] : undefined;
  const details = isRecord(event['details']) ? event['details'] : undefined;
  const truncation = details && isRecord(details['truncation']) ? details['truncation'] : undefined;
  const exitCode = data?.['exit_code'];
  const hasExitFailure = typeof exitCode === 'number' && exitCode !== 0;
  const dataOutput = data ? optStr(data, 'output') : undefined;
  const missingOutputAndTruncated = (dataOutput === undefined || dataOutput === '') && truncation?.['truncated'] === true;
  return event['isError'] === true || hasExitFailure || data?.['truncated'] === true || missingOutputAndTruncated;
}

/**
 * @param {JsonRecord} event
 * @returns {string | undefined}
 */
function extractBashOutput(event) {
  if (isFailedOrTruncatedBashEvent(event)) {
    return;
  }
  const data = isRecord(event['structuredContent']) ? event['structuredContent'] : undefined;
  const dataOutput = data ? optStr(data, 'output') : undefined;
  if (dataOutput !== undefined) {
    return dataOutput;
  }
  if (Array.isArray(event['content']) && event['content'].length === 1) {
    /** @type {unknown} */
    const first = event['content'][0];
    if (isRecord(first) && typeof first['text'] === 'string') {
      return first['text'];
    }
  }
  return;
}

/**
 * @param {CliActionKind} action
 * @param {MutationChange[]} changes
 * @param {Set<string> | undefined} expected
 * @returns {MutationChange[]}
 */
function finalizeCliChanges(action, changes, expected) {
  if (changes.some(({ key }) => !keyPattern.test(key) || (expected !== undefined && !expected.has(key)))) {
    return [];
  }
  const firstKey = changes[0]?.key;
  if (action !== 'update' && action !== 'close' && firstKey !== undefined && changes.some(change => change.key !== firstKey)) {
    return [];
  }
  if (action === 'close' || action === 'release' || action === 'delete') {
    for (const change of changes) {
      change.remove = true;
    }
  }
  return action === 'subtask' ? changes.slice(-1) : changes;
}

/**
 * @param {JsonRecord} event
 * @param {ReturnType<typeof commandArgs>} command
 * @returns {MutationChange[]}
 */
function cliChanges(event, command) {
  const output = extractBashOutput(event);
  if (output === undefined || !command) {
    return [];
  }
  const { action, json, expected } = command;
  const changes = json ? parseJsonCliChanges(action, output) : parseTextCliChanges(action, output);
  return changes ? finalizeCliChanges(action, changes, expected) : [];
}

/**
 * @param {JsonRecord | undefined} details
 * @returns {{ action: string; keys: unknown[] } | undefined}
 */
function parseGr8rDetails(details) {
  const action = details ? optStr(details, 'action') : undefined;
  const count = details?.['count'];
  const keys = details?.['keys'];
  const rev = details?.['rev'];
  if (
    typeof count !== 'number' ||
    !Number.isInteger(count) ||
    count < 1 ||
    typeof rev !== 'number' ||
    !Number.isInteger(rev) ||
    rev < 0 ||
    !Array.isArray(keys) ||
    action === undefined
  ) {
    return;
  }
  return { action, keys };
}

/**
 * @param {JsonRecord} rawEvent
 * @param {JsonRecord | undefined} input
 * @returns {MutationChange[]}
 */
function gr8rToolMutations(rawEvent, input) {
  // Failed batches still carry the confirmed prefix in details, never in input.keys.
  const details = isRecord(rawEvent['details']) ? rawEvent['details'] : undefined;
  const parsed = parseGr8rDetails(details);
  if (!parsed) {
    return [];
  }
  const { action, keys } = parsed;
  const inputAction = input ? optStr(input, 'action') : undefined;
  if (
    (inputAction !== undefined && inputAction !== '' && inputAction !== action) ||
    (!ACTIVE_RECOVERY_ACTIONS.has(action) && !REMOVE_RECOVERY_ACTIONS.has(action))
  ) {
    return [];
  }
  const remove = REMOVE_RECOVERY_ACTIONS.has(action) || isClosedStatus(normalizeTaskStatus(input ? optStr(input, 'status') : undefined));
  return keys.filter(key => typeof key === 'string' && keyPattern.test(key)).map(key => ({ key: String(key), remove }));
}

/**
 * @param {JsonRecord} event
 * @param {EnvMap} env
 * @param {unknown} [rawInput]
 * @returns {{ changes: MutationChange[]; apiBase: string | undefined }}
 */
export function toolReceipt(event, env, rawInput = event['input']) {
  const input = isRecord(rawInput) ? rawInput : undefined;
  if (event['toolName'] === 'bash') {
    const command = commandArgs(input?.['command'], env);
    return { changes: cliChanges(event, command), apiBase: command?.apiBase };
  }
  if (event['toolName'] === 'gr8r') {
    const apiBase = receiptApiBase(event['details']);
    return apiBase === null ? { changes: [], apiBase: undefined } : { changes: gr8rToolMutations(event, input), apiBase };
  }
  return { changes: [], apiBase: undefined };
}

/**
 * @param {unknown} rawChanges
 * @returns {MutationChange[]}
 */
export function parseCustomChanges(rawChanges) {
  if (!Array.isArray(rawChanges)) {
    return [];
  }
  /** @type {MutationChange[]} */
  const out = [];
  for (const item of rawChanges) {
    if (isRecord(item) && typeof item['key'] === 'string' && keyPattern.test(item['key'])) {
      out.push({ key: item['key'], remove: item['remove'] === true });
    }
  }
  return out;
}

/**
 * @param {string} raw
 * @returns {string | null}
 */
function tryNormalizeApiBase(raw) {
  try {
    return normalizeApiBase(raw);
  } catch {
    return null;
  }
}

/**
 * Return undefined for a legacy receipt and null for an invalid stated origin.
 * @param {unknown} data
 * @returns {string | null | undefined}
 */
export function receiptApiBase(data) {
  const raw = isRecord(data) ? data['apiBase'] : undefined;
  if (raw === undefined) {
    return;
  }
  return typeof raw === 'string' && raw.trim() !== '' ? tryNormalizeApiBase(raw) : null;
}
