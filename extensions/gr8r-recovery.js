import { isRecord, optStr, parseJson, str } from '../cli/json.js';
import { isClosedStatus, ST } from '../src/core/constants.js';
import { keyPattern, short, uncheckedPreview } from './gr8r-shared.js';

/**
 * @typedef {Record<string, unknown>} JsonRecord
 * @typedef {import('../cli/transports.js').Gr8rTransports} Gr8rTransports
 * @typedef {'create' | 'claim' | 'update' | 'close' | 'release' | 'delete' | 'comment' | 'subtask'} CliActionKind
 * @typedef {{ key: string; remove: boolean }} MutationChange
 * @typedef {{ entryId: string; callId?: string | undefined }} ActiveAnchor
 * @typedef {{
 *   loading?: boolean | undefined;
 *   changed?: boolean | undefined;
 *   line?: string | undefined;
 *   preview?: string | undefined;
 *   checked?: string | undefined;
 * }} CandidateItem
 * @typedef {{
 *   getBranch: (leafId?: string, options?: { images?: 'defer' }) => unknown[];
 *   getSessionId?: (() => string) | undefined;
 *   getLeafId?: (() => string | null | undefined) | undefined;
 * }} RecoverySessionManager
 * @typedef {{
 *   sessionManager: RecoverySessionManager;
 * }} RecoveryEventContext
 * @typedef {{
 *   on: (event: string, handler: (event: unknown, ctx: RecoveryEventContext) => Promise<void> | void) => unknown;
 *   appendEntry: (customType: string, data?: unknown) => void;
 *   events: {
 *     on: (channel: string, handler: (data: unknown) => void) => () => void;
 *   };
 * }} RecoveryPi
 * @typedef {{
 *   version: 1;
 *   sessionId: string;
 *   branchLeafId: string;
 *   chainStartId: string | null;
 *   maxChars: number;
 *   addSection: (text: string) => void;
 * }} RecoveryEvidenceRequest
 */

const activeActions = new Set(['task_create', 'task_update', 'task_claim', 'subtask_done', 'comment_add']);
const removeActions = new Set(['task_done', 'task_cancel', 'task_release']);
const mutationEntry = 'gr8r-recovery:mutation';

/**
 * @param {unknown} value
 * @returns {value is (...args: unknown[]) => unknown}
 */
function isCallable(value) {
  return typeof value === 'function';
}

/**
 * @param {JsonRecord} task
 * @returns {boolean}
 */
function closed(task) {
  return isClosedStatus(task.status) || task.archived === true || task.projectArchived === true || task.deleted === true;
}

/**
 * @param {AbortSignal} signal
 * @returns {boolean}
 */
function isAborted(signal) {
  return signal.aborted;
}

/**
 * @param {CandidateItem} item
 * @returns {boolean}
 */
function wasChanged(item) {
  return item.changed === true;
}

/**
 * @param {RecoverySessionManager} manager
 * @returns {unknown[]}
 */
export function branchEntries(manager) {
  try {
    return manager.getBranch(undefined, { images: 'defer' });
  } catch {
    return manager.getBranch();
  }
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
 * @param {string | undefined} url
 * @returns {string | undefined}
 */
function normalizeBaseUrl(url) {
  return url?.replace(/\/+$/, '').replace(/\/api$/, '');
}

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
 * @returns {boolean}
 */
function consumeEnvAndBinary(words) {
  if (words[0] === 'env') {
    words.shift();
  }
  while (words[0] !== undefined && /^\w+=/.test(words[0])) {
    const assignment = words.shift();
    if (assignment === undefined) {
      break;
    }
    const [name = '', value = ''] = assignment.split(/=(.*)/s);
    if (name === 'GR8R_URL' && normalizeBaseUrl(value) !== normalizeBaseUrl(process.env.GR8R_URL)) {
      return false;
    }
    if (['GR8R_CONFIG', 'HOME', 'XDG_CONFIG_HOME'].includes(name) && value !== process.env[name]) {
      return false;
    }
  }
  const binary = words.shift();
  return binary !== undefined && /(?:^|\/)gr8r$/.test(binary);
}

/**
 * @param {string[]} words
 * @returns {{ args: string[]; json: boolean } | undefined}
 */
function parseCliFlags(words) {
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
      if (url === undefined || url === '' || normalizeBaseUrl(url) !== normalizeBaseUrl(process.env.GR8R_URL)) {
        return;
      }
    } else if (/^--(?:agent|proxy|token)$/.test(word)) {
      i += 1;
    } else if (!/^--(?:agent|proxy|token)=/.test(word)) {
      args.push(word);
    }
  }
  return { args, json };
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
 * @returns {{ action: CliActionKind; json: boolean; expected: Set<string> | undefined } | undefined}
 */
function commandArgs(command) {
  if (typeof command !== 'string' || !command.includes('gr8r')) {
    return;
  }
  const words = tokenizeCommand(command);
  if (!words || !consumeEnvAndBinary(words)) {
    return;
  }
  const parsed = parseCliFlags(words);
  if (!parsed) {
    return;
  }
  const [noun = '', verb = '', ...argsAfterVerb] = parsed.args;
  const actionKey = `${noun} ${verb}`;
  const action = Object.hasOwn(cliActions, actionKey) ? cliActions[actionKey] : undefined;
  if (action === undefined) {
    return;
  }
  return { action, json: parsed.json, expected: expectedKeysForArgs(action, argsAfterVerb) };
}

/**
 * @param {JsonRecord} item
 * @returns {MutationChange | undefined}
 */
function parseJsonDeleteItem(item) {
  const key = optStr(item, 'key');
  const isDeleted = item.deleted !== undefined && item.deleted !== null && item.deleted !== false && item.deleted !== '';
  return isDeleted && key !== undefined ? { key, remove: true } : undefined;
}

/**
 * @param {Exclude<CliActionKind, 'delete'>} action
 * @param {JsonRecord} item
 * @returns {MutationChange | undefined}
 */
function parseJsonTaskItem(action, item) {
  const task = isRecord(item.task) ? item.task : undefined;
  const status = task ? optStr(task, 'status') : undefined;
  const key = task ? optStr(task, 'key') : undefined;
  if (!task || status === undefined || key === undefined || !Object.hasOwn(ST, status)) {
    return;
  }
  if (action === 'comment' && (!isRecord(item.comment) || item.comment.taskKey !== key)) {
    return;
  }
  if (action === 'subtask' && (!isRecord(item.subtask) || item.subtask.done !== true)) {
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
  if (!isRecord(item) || !Number.isInteger(item.rev)) {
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
  if (!isRecord(body) || !Number.isInteger(body.rev)) {
    return;
  }
  const results = body.results ?? [body];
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
  const data = isRecord(event.structuredContent) ? event.structuredContent : undefined;
  const details = isRecord(event.details) ? event.details : undefined;
  const truncation = details && isRecord(details.truncation) ? details.truncation : undefined;
  const exitCode = data?.exit_code;
  const hasExitFailure = typeof exitCode === 'number' && exitCode !== 0;
  const dataOutput = data ? optStr(data, 'output') : undefined;
  const missingOutputAndTruncated = (dataOutput === undefined || dataOutput === '') && truncation?.truncated === true;
  return event.isError === true || hasExitFailure || data?.truncated === true || missingOutputAndTruncated;
}

/**
 * @param {JsonRecord} event
 * @returns {string | undefined}
 */
function extractBashOutput(event) {
  if (isFailedOrTruncatedBashEvent(event)) {
    return;
  }
  const data = isRecord(event.structuredContent) ? event.structuredContent : undefined;
  const dataOutput = data ? optStr(data, 'output') : undefined;
  if (dataOutput !== undefined) {
    return dataOutput;
  }
  if (Array.isArray(event.content) && event.content.length === 1) {
    /** @type {unknown} */
    const first = event.content[0];
    if (isRecord(first) && typeof first.text === 'string') {
      return first.text;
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
 * @param {JsonRecord | undefined} input
 * @returns {MutationChange[]}
 */
function cliChanges(event, input) {
  const output = extractBashOutput(event);
  if (output === undefined) {
    return [];
  }
  const command = commandArgs(input?.command);
  if (!command) {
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
  const count = details?.count;
  const keys = details?.keys;
  const rev = details?.rev;
  if (typeof count !== 'number' || count === 0 || !Number.isInteger(rev) || !Array.isArray(keys) || action === undefined) {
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
  const details = isRecord(rawEvent.details) ? rawEvent.details : undefined;
  const parsed = parseGr8rDetails(details);
  if (!parsed) {
    return [];
  }
  const { action, keys } = parsed;
  const inputAction = input ? optStr(input, 'action') : undefined;
  if ((inputAction !== undefined && inputAction !== '' && inputAction !== action) || (!activeActions.has(action) && !removeActions.has(action))) {
    return [];
  }
  const remove = removeActions.has(action) || isClosedStatus(input?.status);
  return keys.filter(key => typeof key === 'string' && keyPattern.test(key)).map(key => ({ key: String(key), remove }));
}

/**
 * @param {unknown} rawEvent
 * @param {unknown} [rawInput]
 * @returns {MutationChange[]}
 */
function mutations(rawEvent, rawInput) {
  if (!isRecord(rawEvent)) {
    return [];
  }
  const inputSource = rawInput !== undefined ? rawInput : rawEvent.input;
  const input = isRecord(inputSource) ? inputSource : undefined;
  const toolName = optStr(rawEvent, 'toolName');
  if (toolName === 'bash') {
    return cliChanges(rawEvent, input);
  }
  if (toolName === 'gr8r') {
    return gr8rToolMutations(rawEvent, input);
  }
  return [];
}

/**
 * @param {JsonRecord} task
 * @param {unknown} rev
 * @returns {string}
 */
function taskLine(task, rev) {
  const parts = [`${str(task, 'key')} [${str(task, 'status')}] ${short(str(task, 'title'))}`];
  const subtaskCount = typeof task.subtaskCount === 'number' ? task.subtaskCount : 0;
  const subtaskDoneCount = typeof task.subtaskDoneCount === 'number' ? task.subtaskDoneCount : 0;
  if (subtaskCount > 0) {
    parts.push(`subtasks ${subtaskDoneCount}/${subtaskCount}`);
  }
  const openDepKeys = Array.isArray(task.openDepKeys) ? task.openDepKeys.filter(k => typeof k === 'string') : [];
  if (openDepKeys.length > 0) {
    parts.push(`blocked by ${short(openDepKeys.join(', '), 80)}`);
  }
  const revStr = typeof rev === 'number' || typeof rev === 'string' ? String(rev) : '';
  return [...parts, `rev ${revStr}`].join(' · ');
}

/**
 * @param {JsonRecord} task
 * @returns {import('./gr8r-shared.js').PreviewTask}
 */
function toPreviewTask(task) {
  if (!Array.isArray(task.subtasks)) {
    return {};
  }
  return {
    subtasks: task.subtasks.filter(isRecord).map(s => ({ title: str(s, 'title'), done: s.done === true })),
  };
}

/**
 * @param {unknown} value
 * @returns {RecoveryEvidenceRequest | undefined}
 */
function parseRecoveryRequest(value) {
  if (!isRecord(value) || value.version !== 1) {
    return;
  }
  const addSection = value.addSection;
  if (
    typeof value.sessionId !== 'string' ||
    typeof value.branchLeafId !== 'string' ||
    (value.chainStartId !== null && typeof value.chainStartId !== 'string') ||
    typeof value.maxChars !== 'number' ||
    !isCallable(addSection)
  ) {
    return;
  }
  return {
    version: 1,
    sessionId: value.sessionId,
    branchLeafId: value.branchLeafId,
    chainStartId: value.chainStartId,
    maxChars: value.maxChars,
    addSection: text => {
      addSection.call(value, text);
    },
  };
}

/**
 * @param {unknown[]} branch
 * @param {string} targetToolCallId
 * @returns {string | undefined}
 */
function findToolResultEntryId(branch, targetToolCallId) {
  const found = branch.findLast(entry => {
    if (!isRecord(entry) || !isRecord(entry.message)) {
      return false;
    }
    return entry.message.role === 'toolResult' && entry.message.toolCallId === targetToolCallId;
  });
  return isRecord(found) ? optStr(found, 'id') : undefined;
}

/**
 * @param {unknown[]} branch
 * @param {string} toolCallId
 * @param {string} callId
 * @returns {string | undefined}
 */
function findAnchorEntryId(branch, toolCallId, callId) {
  const found = branch.findLast(entry => {
    if (!isRecord(entry) || !isRecord(entry.message)) {
      return false;
    }
    const message = entry.message;
    if (message.role === 'toolResult') {
      return message.toolCallId === toolCallId;
    }
    return (
      message.role === 'assistant' &&
      Array.isArray(message.content) &&
      message.content.some(part => isRecord(part) && part.type === 'toolCall' && part.id === callId)
    );
  });
  return isRecord(found) ? optStr(found, 'id') : undefined;
}

/**
 * @param {unknown} rawChanges
 * @returns {MutationChange[]}
 */
function parseCustomChanges(rawChanges) {
  if (!Array.isArray(rawChanges)) {
    return [];
  }
  /** @type {MutationChange[]} */
  const out = [];
  for (const item of rawChanges) {
    if (isRecord(item) && typeof item.key === 'string' && keyPattern.test(item.key)) {
      out.push({ key: item.key, remove: item.remove === true });
    }
  }
  return out;
}

/**
 * @param {Map<string, CandidateItem>} candidates
 * @param {Map<string, ActiveAnchor>} active
 * @param {Map<string, number>} positions
 * @param {number} start
 * @param {number} leaf
 * @param {number} budget
 * @returns {{ selected: Array<{ line: string; preview: string }>; checked: string | undefined; size: number }}
 */
function selectRecoveryCandidates(candidates, active, positions, start, leaf, budget) {
  /** @type {string | undefined} */
  let checked;
  /** @param {string} date */
  const heading = date => `Gr8r Studio (last checked ${date}; verify before acting):`;
  /** @type {Array<{ line: string; preview: string }>} */
  const selected = [];
  let size = 0;
  for (const [key, item] of [...candidates].reverse()) {
    const anchor = active.get(key);
    const pos = anchor ? positions.get(anchor.entryId) : undefined;
    if (item.line === undefined || item.line === '' || item.checked === undefined || pos === undefined || pos < start || pos > leaf) {
      continue;
    }
    const next = size + 1 + item.line.length;
    if (heading(item.checked).length + next > budget) {
      continue;
    }
    if (checked === undefined || item.checked < checked) {
      checked = item.checked;
    }
    selected.push({ line: item.line, preview: item.preview ?? '' });
    size = next;
  }
  return { selected, checked, size };
}

/**
 * @param {Map<string, CandidateItem>} candidates
 * @param {Map<string, ActiveAnchor>} active
 * @param {Map<string, number>} positions
 * @param {number} start
 * @param {number} leaf
 * @param {number} maxChars
 * @returns {string | undefined}
 */
function buildRecoverySection(candidates, active, positions, start, leaf, maxChars) {
  const budget = Math.min(maxChars, 800);
  const { selected, checked, size } = selectRecoveryCandidates(candidates, active, positions, start, leaf, budget);
  if (selected.length === 0 || checked === undefined) {
    return;
  }
  // Reserve every fitting task line, including blockers and revision, before adding previews.
  const firstLine = `Gr8r Studio (last checked ${checked}; verify before acting):`;
  const lines = [firstLine];
  let spare = budget - size - firstLine.length;
  for (const { line, preview } of selected) {
    const extra = preview.length <= spare ? preview : '';
    lines.push(line + extra);
    spare -= extra.length;
  }
  return lines.join('\n');
}

/**
 * @param {JsonRecord} message
 * @param {Map<string, unknown>} calls
 * @returns {void}
 */
function recordAssistantToolCalls(message, calls) {
  if (!Array.isArray(message.content)) {
    return;
  }
  for (const part of message.content) {
    if (isRecord(part) && part.type === 'toolCall' && (part.name === 'gr8r' || part.name === 'bash') && typeof part.id === 'string') {
      calls.set(part.id, part.arguments);
    }
  }
}

/**
 * @param {RecoveryPi} pi
 * @param {Gr8rTransports} transports
 * @returns {void}
 */
export function registerRecovery(pi, transports) {
  /** @type {string | undefined} */
  let sessionId;
  /** @type {RecoverySessionManager | undefined} */
  let sessionManager;
  /** @type {AbortController | undefined} */
  let controller;
  /** @type {string | undefined} */
  let indexedLeaf;
  /** @type {Map<string, number>} */
  let positions = new Map();
  // Keep all open anchors in mutation order, but cache live data only for the
  // newest three. An earlier task can re-enter the window without a new write.
  /** @type {Map<string, ActiveAnchor>} */
  const active = new Map();
  /** @type {Map<string, CandidateItem>} */
  let candidates = new Map();
  /** @type {Set<Promise<void>>} */
  const inflightRefreshes = new Set();
  /** @type {(() => void) | undefined} */
  let unsubscribeRecovery;

  /**
   * @param {string} key
   * @param {CandidateItem} item
   * @param {AbortSignal} signal
   * @returns {void}
   */
  function launchRefresh(key, item, signal) {
    const task = refresh(key, item, signal)
      .catch(() => undefined)
      .finally(() => {
        inflightRefreshes.delete(task);
      });
    inflightRefreshes.add(task);
  }

  /**
   * @param {string} key
   * @param {CandidateItem} item
   * @param {unknown} fetched
   * @returns {void}
   */
  function applyFetchedTask(key, item, fetched) {
    const record = isRecord(fetched) ? fetched : {};
    const task = isRecord(record.task) ? record.task : {};
    if (closed(task) || task.key !== key) {
      discard(key);
      return;
    }
    item.line = taskLine(task, record.rev);
    item.preview = uncheckedPreview(toPreviewTask(task));
    item.checked = new Date().toISOString();
  }

  /**
   * @param {string} key
   * @param {CandidateItem} item
   * @param {AbortSignal} signal
   * @returns {Promise<void>}
   */
  async function refresh(key, item, signal) {
    item.loading = true;
    item.changed = false;
    try {
      const { Gr8rClient } = await import('../cli/gr8r.js');
      if (isAborted(signal) || candidates.get(key) !== item) {
        return;
      }
      item.changed = false;
      const client = new Gr8rClient({ signal, sessionId, agent: null, transports });
      const fetched = await client.request('GET', `/tasks/${encodeURIComponent(key)}`);
      if (isAborted(signal) || candidates.get(key) !== item || wasChanged(item)) {
        return;
      }
      applyFetchedTask(key, item, fetched);
    } catch (err) {
      // Keep the last successful check on transient failures.
      const status = err instanceof Error && 'status' in err ? err.status : undefined;
      if (status === 404 && !wasChanged(item) && candidates.get(key) === item) {
        discard(key);
      }
    } finally {
      item.loading = false;
      // Coalesce mutations received during a read into one follow-up check.
      if (wasChanged(item) && !isAborted(signal) && candidates.get(key) === item) {
        launchRefresh(key, item, signal);
      }
    }
  }

  /** @param {string} key */
  function discard(key) {
    active.delete(key);
    schedule(true);
  }

  /** @param {boolean} [promotionsOnly] */
  function schedule(promotionsOnly = false) {
    const previous = candidates;
    candidates = new Map();
    const signal = controller?.signal;
    if (!signal) {
      return;
    }
    for (const key of [...active.keys()].slice(-3)) {
      const item = previous.get(key) ?? {};
      candidates.set(key, item);
      if (item.loading !== true && (!promotionsOnly || !previous.has(key))) {
        launchRefresh(key, item, signal);
      }
    }
  }

  /**
   * @param {MutationChange[]} changes
   * @param {string} entryId
   * @param {string} [callId]
   */
  function apply(changes, entryId, callId) {
    for (const { key, remove } of changes) {
      active.delete(key);
      if (remove) {
        continue;
      }
      active.set(key, { entryId, callId });
      const item = candidates.get(key);
      if (item) {
        // A confirmed write may have just checked off the cached item.
        item.preview = '';
        if (item.loading === true) {
          item.changed = true;
        }
      }
    }
  }

  /**
   * @param {RecoverySessionManager} manager
   * @returns {unknown[]}
   */
  function index(manager) {
    sessionManager = manager;
    const branch = branchEntries(manager);
    const lastEntry = branch.at(-1);
    indexedLeaf = isRecord(lastEntry) ? optStr(lastEntry, 'id') : undefined;
    positions = new Map();
    for (const [i, entry] of branch.entries()) {
      const id = isRecord(entry) ? optStr(entry, 'id') : undefined;
      if (id !== undefined) {
        positions.set(id, i);
      }
    }
    // tool_result fires before Pi appends the result. Replace the provisional
    // assistant anchor once the top-level result has its own branch entry.
    for (const item of active.values()) {
      if (item.callId === undefined) {
        continue;
      }
      const resultId = findToolResultEntryId(branch, item.callId);
      if (resultId !== undefined) {
        item.entryId = resultId;
        delete item.callId;
      }
    }
    return branch;
  }

  /**
   * @param {JsonRecord} rawEntry
   * @returns {void}
   */
  function replayCustomEntry(rawEntry) {
    if (rawEntry.type !== 'custom' || rawEntry.customType !== mutationEntry) {
      return;
    }
    const data = isRecord(rawEntry.data) ? rawEntry.data : undefined;
    const entryId = data ? optStr(data, 'entryId') : undefined;
    if (entryId !== undefined && positions.has(entryId)) {
      apply(parseCustomChanges(data?.changes), entryId);
    }
  }

  /**
   * @param {unknown} rawEntry
   * @param {Map<string, unknown>} calls
   * @returns {void}
   */
  function replayBranchEntry(rawEntry, calls) {
    if (!isRecord(rawEntry)) {
      return;
    }
    const message = isRecord(rawEntry.message) ? rawEntry.message : undefined;
    if (message?.role === 'assistant') {
      recordAssistantToolCalls(message, calls);
      return;
    }
    const id = optStr(rawEntry, 'id');
    if (message?.role === 'toolResult' && id !== undefined) {
      const callId = optStr(message, 'toolCallId');
      apply(mutations(message, callId !== undefined ? calls.get(callId) : undefined), id);
      return;
    }
    replayCustomEntry(rawEntry);
  }

  /**
   * @param {unknown} _event
   * @param {RecoveryEventContext} ctx
   * @returns {void}
   */
  function reset(_event, ctx) {
    controller?.abort();
    controller = new AbortController();
    active.clear();
    candidates.clear();
    positions.clear();
    sessionManager = ctx.sessionManager;
    sessionId = sessionManager.getSessionId?.();
    if (sessionId === undefined || sessionId === '') {
      return;
    }
    /** @type {Map<string, unknown>} */
    const calls = new Map();
    for (const entry of index(sessionManager)) {
      replayBranchEntry(entry, calls);
    }
    schedule();
  }

  for (const event of ['session_start', 'session_switch', 'session_tree']) {
    pi.on(event, reset);
  }
  pi.on('session_shutdown', async () => {
    controller?.abort();
    unsubscribeRecovery?.();
    unsubscribeRecovery = undefined;
    sessionId = undefined;
    sessionManager = undefined;
    active.clear();
    candidates.clear();
    if (inflightRefreshes.size > 0) {
      await Promise.allSettled(inflightRefreshes);
      inflightRefreshes.clear();
    }
  });
  pi.on('tool_result', (rawEvent, ctx) => {
    if (sessionId === undefined || sessionId === '' || sessionId !== ctx.sessionManager.getSessionId?.() || !isRecord(rawEvent)) {
      return;
    }
    const changes = mutations(rawEvent);
    if (changes.length === 0) {
      return;
    }
    const branch = index(ctx.sessionManager);
    const toolCallId = optStr(rawEvent, 'toolCallId') ?? '';
    const parentToolCallId = optStr(rawEvent, 'parentToolCallId');
    const callId = parentToolCallId ?? toolCallId;
    const anchorId = findAnchorEntryId(branch, toolCallId, callId);
    if (anchorId === undefined) {
      return;
    }
    // Nested results never enter the transcript. Persist only their confirmed
    // keys and disposition, not the script, its output or the task contents.
    if (parentToolCallId !== undefined && parentToolCallId !== '') {
      pi.appendEntry(mutationEntry, { entryId: anchorId, changes });
    }
    apply(changes, anchorId, parentToolCallId !== undefined && parentToolCallId !== '' ? undefined : callId);
    schedule();
  });
  pi.on('turn_end', (_event, ctx) => {
    if (active.size === 0 || sessionId !== ctx.sessionManager.getSessionId?.()) {
      return;
    }
    sessionManager = ctx.sessionManager;
    if (sessionManager.getLeafId?.() !== indexedLeaf || [...active.values()].some(item => item.callId !== undefined)) {
      index(sessionManager);
    }
  });
  pi.on('agent_settled', (_event, ctx) => {
    if (sessionId === undefined || sessionId === '' || sessionId !== ctx.sessionManager.getSessionId?.()) {
      return;
    }
    sessionManager = ctx.sessionManager;
    schedule();
  });
  unsubscribeRecovery = pi.events.on('pi-posthorse:recovery-evidence', rawRequest => {
    const request = parseRecoveryRequest(rawRequest);
    if (!request || sessionId === undefined || sessionId === '' || request.sessionId !== sessionId || active.size === 0 || !sessionManager) {
      return;
    }
    // Posthorse can run first at turn_end. Catch up from Pi's in-memory branch
    // without starting or awaiting a workspace refresh on the event bus.
    if (!positions.has(request.branchLeafId) || (request.chainStartId !== null && !positions.has(request.chainStartId))) {
      index(sessionManager);
    }
    const start = request.chainStartId === null ? 0 : positions.get(request.chainStartId);
    const leaf = positions.get(request.branchLeafId);
    if (start === undefined || leaf === undefined || start > leaf) {
      return;
    }
    const section = buildRecoverySection(candidates, active, positions, start, leaf, request.maxChars);
    if (section !== undefined) {
      request.addSection(section);
    }
  });
}
