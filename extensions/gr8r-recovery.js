import { Gr8rClient, resolveEffectiveApiBase } from '../cli/client.js';
import { errorStatus, isRecord, optStr, str } from '../cli/json.js';
import { short, uncheckedPreview } from './gr8r-shared.js';
import { closed, commandArgs, parseCustomChanges, receiptApiBase, toolReceipt } from './gr8r-recovery-parse.js';

/**
 * @typedef {Record<string, unknown>} JsonRecord
 * @typedef {import('../cli/transports.js').Gr8rTransports} Gr8rTransports
 * @import { MutationChange } from './gr8r-recovery-parse.js'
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
 *   getEntries?: ((options?: { images?: 'defer' }) => unknown[]) | undefined;
 *   getSessionId?: (() => string) | undefined;
 *   getLeafId?: (() => string | null | undefined) | undefined;
 * }} RecoverySessionManager
 * @typedef {{
 *   sessionManager: RecoverySessionManager;
 * }} RecoveryEventContext
 * @typedef {{
 *   on?: ((event: string, handler: (event: unknown, ctx: RecoveryEventContext) => Promise<void> | void) => unknown) | undefined;
 *   appendEntry?: ((customType: string, data?: unknown) => void) | undefined;
 *   events?: {
 *     on?: ((channel: string, handler: (data: unknown) => void) => () => void) | undefined;
 *   } | undefined;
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

const mutationEntry = 'gr8r-recovery:mutation';
const maxRecordedCallScopes = 1024;

/** @returns {string | undefined} */
function safeResolveEffectiveApiBase() {
  try {
    return resolveEffectiveApiBase();
  } catch {
    return;
  }
}

/**
 * @param {unknown} value
 * @returns {value is (...args: unknown[]) => unknown}
 */
function isCallable(value) {
  return typeof value === 'function';
}

/**
 * @param {unknown} value
 * @returns {value is JsonRecord & { toolName: 'bash' | 'gr8r' }}
 */
function isRecoveryToolEvent(value) {
  return isRecord(value) && (value['toolName'] === 'bash' || value['toolName'] === 'gr8r');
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

/**
 * @param {JsonRecord} task
 * @param {unknown} rev
 * @returns {string}
 */
function taskLine(task, rev) {
  const parts = [`${str(task, 'key')} [${str(task, 'status')}] ${short(str(task, 'title'))}`];
  const subtaskCount = typeof task['subtaskCount'] === 'number' ? task['subtaskCount'] : 0;
  const subtaskDoneCount = typeof task['subtaskDoneCount'] === 'number' ? task['subtaskDoneCount'] : 0;
  if (subtaskCount > 0) {
    parts.push(`subtasks ${subtaskDoneCount}/${subtaskCount}`);
  }
  const openDepKeys = Array.isArray(task['openDepKeys']) ? task['openDepKeys'].filter(k => typeof k === 'string') : [];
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
  if (!Array.isArray(task['subtasks'])) {
    return {};
  }
  return {
    subtasks: task['subtasks'].filter(isRecord).map(s => ({ title: str(s, 'title'), done: s['done'] === true })),
  };
}

/**
 * @param {unknown} value
 * @returns {RecoveryEvidenceRequest | undefined}
 */
function parseRecoveryRequest(value) {
  if (!isRecord(value) || value['version'] !== 1) {
    return;
  }
  const addSection = value['addSection'];
  if (
    typeof value['sessionId'] !== 'string' ||
    typeof value['branchLeafId'] !== 'string' ||
    (value['chainStartId'] !== null && typeof value['chainStartId'] !== 'string') ||
    typeof value['maxChars'] !== 'number' ||
    !isCallable(addSection)
  ) {
    return;
  }
  return {
    version: 1,
    sessionId: value['sessionId'],
    branchLeafId: value['branchLeafId'],
    chainStartId: value['chainStartId'],
    maxChars: value['maxChars'],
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
    if (!isRecord(entry) || !isRecord(entry['message'])) {
      return false;
    }
    return entry['message']['role'] === 'toolResult' && entry['message']['toolCallId'] === targetToolCallId;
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
    if (!isRecord(entry) || !isRecord(entry['message'])) {
      return false;
    }
    const message = entry['message'];
    if (message['role'] === 'toolResult') {
      return message['toolCallId'] === toolCallId;
    }
    return (
      message['role'] === 'assistant' &&
      Array.isArray(message['content']) &&
      message['content'].some(part => isRecord(part) && part['type'] === 'toolCall' && part['id'] === callId)
    );
  });
  return isRecord(found) ? optStr(found, 'id') : undefined;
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
  if (!Array.isArray(message['content'])) {
    return;
  }
  for (const part of message['content']) {
    if (isRecord(part) && part['type'] === 'toolCall' && (part['name'] === 'gr8r' || part['name'] === 'bash') && typeof part['id'] === 'string') {
      calls.set(part['id'], part['arguments']);
    }
  }
}

/**
 * @param {unknown[]} entries
 * @param {Map<string, string>} customApiBaseByCallId
 * @returns {void}
 */
function collectCustomApiBases(entries, customApiBaseByCallId) {
  for (const entry of entries) {
    if (!isRecord(entry) || entry['type'] !== 'custom' || entry['customType'] !== mutationEntry || !isRecord(entry['data'])) {
      continue;
    }
    const callId = optStr(entry['data'], 'toolCallId');
    const apiBase = receiptApiBase(entry['data']);
    if (callId !== undefined && callId !== '' && typeof apiBase === 'string') {
      customApiBaseByCallId.set(callId, apiBase);
    }
  }
}

/**
 * @param {unknown[]} branch
 * @param {unknown[] | undefined} allEntries
 * @param {Map<string, string>} recordedApiBaseByCallId
 * @returns {Set<string>}
 */
function collectBranchScoping(branch, allEntries, recordedApiBaseByCallId) {
  /** @type {Set<string>} */
  const toolResultCallIds = new Set();
  if (allEntries) {
    collectCustomApiBases(allEntries, recordedApiBaseByCallId);
  }
  collectCustomApiBases(branch, recordedApiBaseByCallId);
  for (const entry of branch) {
    if (!isRecord(entry)) {
      continue;
    }
    const message = isRecord(entry['message']) ? entry['message'] : undefined;
    if (message?.['role'] === 'toolResult') {
      const callId = optStr(message, 'toolCallId');
      if (callId !== undefined && callId !== '') {
        toolResultCallIds.add(callId);
      }
    }
  }
  return toolResultCallIds;
}

/**
 * @param {RecoverySessionManager} manager
 * @returns {unknown[] | undefined}
 */
function safeSessionEntries(manager) {
  if (typeof manager.getEntries !== 'function') {
    return;
  }
  try {
    return manager.getEntries({ images: 'defer' });
  } catch {
    try {
      return manager.getEntries();
    } catch {
      return;
    }
  }
}

/**
 * @param {RecoveryPi} pi
 * @param {Gr8rTransports} transports
 * @returns {void}
 */
export function registerRecovery(pi, transports) {
  if (typeof pi.on !== 'function') {
    return;
  }
  /** @type {string | undefined} */
  let sessionId;
  /** @type {RecoverySessionManager | undefined} */
  let sessionManager;
  /** @type {AbortController | undefined} */
  let controller;
  /** @type {string | undefined} */
  let indexedLeaf;
  let currentApiBase = safeResolveEffectiveApiBase();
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
  /** @type {Map<string, string>} */
  const recordedApiBaseByCallId = new Map();
  /** @type {(() => void) | undefined} */
  let unsubscribeRecovery;

  /** @param {string} callId @param {string} origin */
  function recordCallScope(callId, origin) {
    recordedApiBaseByCallId.delete(callId);
    recordedApiBaseByCallId.set(callId, origin);
    if (recordedApiBaseByCallId.size > maxRecordedCallScopes) {
      const oldest = recordedApiBaseByCallId.keys().next();
      if (oldest.done !== true) {
        recordedApiBaseByCallId.delete(oldest.value);
      }
    }
  }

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
    const task = isRecord(record['task']) ? record['task'] : {};
    if (closed(task) || task['key'] !== key) {
      discard(key);
      return;
    }
    item.line = taskLine(task, record['rev']);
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
      if (errorStatus(err) === 404 && !wasChanged(item) && candidates.get(key) === item) {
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
   * @param {Set<string>} toolResultCallIds
   * @param {Map<string, string>} callScopes
   * @returns {void}
   */
  function replayCustomEntry(rawEntry, toolResultCallIds, callScopes) {
    if (rawEntry['type'] !== 'custom' || rawEntry['customType'] !== mutationEntry || !isRecord(rawEntry['data'])) {
      return;
    }
    const data = rawEntry['data'];
    const callId = optStr(data, 'toolCallId');
    if (callId !== undefined && toolResultCallIds.has(callId)) {
      return;
    }
    const entryId = optStr(data, 'entryId');
    const apiBase = receiptApiBase(data);
    const origin = apiBase === undefined ? callScopes.get(callId ?? '') : apiBase;
    if (entryId === undefined || !positions.has(entryId) || typeof origin !== 'string' || origin !== currentApiBase) {
      return;
    }
    apply(parseCustomChanges(data['changes']), entryId);
  }

  /**
   * @param {unknown} rawEntry
   * @param {Map<string, unknown>} calls
   * @param {Set<string>} toolResultCallIds
   * @param {Map<string, string>} callScopes
   * @returns {void}
   */
  function replayBranchEntry(rawEntry, calls, toolResultCallIds, callScopes) {
    if (!isRecord(rawEntry)) {
      return;
    }
    const message = isRecord(rawEntry['message']) ? rawEntry['message'] : undefined;
    if (message?.['role'] === 'assistant') {
      recordAssistantToolCalls(message, calls);
      return;
    }
    const id = optStr(rawEntry, 'id');
    if (message?.['role'] === 'toolResult' && id !== undefined) {
      const callId = optStr(message, 'toolCallId') ?? '';
      const { changes, apiBase } = toolReceipt(message, process.env, calls.get(callId));
      const origin = apiBase ?? callScopes.get(callId);
      // A resumed branch may have been written against an entirely different workspace.
      if (origin !== undefined && origin === currentApiBase) {
        apply(changes, id);
      }
      return;
    }
    replayCustomEntry(rawEntry, toolResultCallIds, callScopes);
  }

  /**
   * @param {RecoverySessionManager} manager
   * @returns {void}
   */
  function replayBranch(manager) {
    const branch = index(manager);
    const callScopes = new Map(recordedApiBaseByCallId);
    const toolResultCallIds = collectBranchScoping(branch, safeSessionEntries(manager), callScopes);
    /** @type {Map<string, unknown>} */
    const calls = new Map();
    for (const entry of branch) {
      replayBranchEntry(entry, calls, toolResultCallIds, callScopes);
    }
  }

  /**
   * @param {RecoverySessionManager | undefined} manager
   * @param {boolean} shouldSchedule
   * @returns {boolean}
   */
  function syncApiBase(manager, shouldSchedule) {
    const nextApiBase = safeResolveEffectiveApiBase();
    if (nextApiBase === currentApiBase) {
      return false;
    }
    controller?.abort();
    controller = new AbortController();
    active.clear();
    candidates.clear();
    positions.clear();
    currentApiBase = nextApiBase;
    if (manager) {
      replayBranch(manager);
      if (shouldSchedule && active.size > 0) {
        schedule();
      }
    }
    return true;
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
    currentApiBase = safeResolveEffectiveApiBase();
    sessionManager = ctx.sessionManager;
    if (!isCurrentSession(sessionManager)) {
      recordedApiBaseByCallId.clear();
    }
    sessionId = sessionManager.getSessionId?.();
    if (sessionId === undefined || sessionId === '') {
      return;
    }
    replayBranch(sessionManager);
    schedule();
  }

  /**
   * @param {RecoverySessionManager} manager
   * @returns {boolean}
   */
  function isCurrentSession(manager) {
    return sessionId !== undefined && sessionId !== '' && sessionId === manager.getSessionId?.();
  }

  /**
   * @param {string} anchorId
   * @param {string} toolCallId
   * @param {boolean} isNested
   * @param {string} apiBase
   * @param {MutationChange[]} changes
   * @returns {void}
   */
  function persistMutationScope(anchorId, toolCallId, isNested, apiBase, changes) {
    if (typeof pi.appendEntry !== 'function') {
      return;
    }
    pi.appendEntry(mutationEntry, {
      entryId: anchorId,
      ...(!isNested && toolCallId !== '' ? { toolCallId } : {}),
      apiBase,
      changes,
    });
  }

  /**
   * @param {boolean} switched
   * @returns {void}
   */
  function scheduleIfSwitched(switched) {
    if (switched && active.size > 0) {
      schedule();
    }
  }

  /**
   * @param {JsonRecord} rawEvent
   * @param {RecoverySessionManager} manager
   * @returns {void}
   */
  function handleToolResult(rawEvent, manager) {
    const toolCallId = optStr(rawEvent, 'toolCallId') ?? '';
    const parentToolCallId = optStr(rawEvent, 'parentToolCallId');
    const isNested = parentToolCallId !== undefined && parentToolCallId !== '';
    const callId = isNested ? parentToolCallId : toolCallId;
    const { changes, apiBase } = toolReceipt(rawEvent, process.env);
    const origin = apiBase ?? recordedApiBaseByCallId.get(toolCallId) ?? currentApiBase;
    if (origin === undefined || changes.length === 0) {
      recordedApiBaseByCallId.delete(toolCallId);
      scheduleIfSwitched(syncApiBase(manager, false));
      return;
    }
    if (toolCallId !== '') {
      recordCallScope(toolCallId, origin);
    }
    const anchorId = findAnchorEntryId(index(manager), toolCallId, callId);
    // Bash lacks receipt details and nested results never enter the transcript.
    // Tag them before a URL switch can replay an already-appended result.
    if (anchorId !== undefined && (rawEvent['toolName'] === 'bash' || isNested)) {
      persistMutationScope(anchorId, toolCallId, isNested, origin, changes);
    }
    const switched = syncApiBase(manager, false);
    if (anchorId === undefined || origin !== currentApiBase) {
      scheduleIfSwitched(switched);
      return;
    }
    apply(changes, anchorId, isNested ? undefined : callId);
    schedule();
  }

  /**
   * @param {RecoveryEvidenceRequest} request
   * @returns {void}
   */
  function handleRecoveryEvidence(request) {
    if (!sessionManager || syncApiBase(sessionManager, false) || active.size === 0) {
      return;
    }
    // Posthorse can run first at turn_end. Catch up from Pi's in-memory branch
    // without starting or awaiting a workspace refresh on the event bus.
    const missingStart = request.chainStartId !== null && !positions.has(request.chainStartId);
    if (!positions.has(request.branchLeafId) || missingStart) {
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
  }

  for (const event of ['session_start', 'session_tree']) {
    pi.on(event, reset);
  }
  pi.on('session_shutdown', async () => {
    controller?.abort();
    controller = undefined;
    unsubscribeRecovery?.();
    unsubscribeRecovery = undefined;
    sessionId = undefined;
    sessionManager = undefined;
    indexedLeaf = undefined;
    positions.clear();
    active.clear();
    candidates.clear();
    recordedApiBaseByCallId.clear();
    if (inflightRefreshes.size > 0) {
      await Promise.allSettled(inflightRefreshes);
      inflightRefreshes.clear();
    }
  });
  pi.on('tool_call', (rawEvent, ctx) => {
    if (!isCurrentSession(ctx.sessionManager) || !isRecoveryToolEvent(rawEvent)) {
      return;
    }
    const toolCallId = optStr(rawEvent, 'toolCallId');
    if (toolCallId === undefined || toolCallId === '') {
      return;
    }
    const input = isRecord(rawEvent['input']) ? rawEvent['input'] : undefined;
    const command = rawEvent.toolName === 'bash' ? commandArgs(input?.['command'], process.env) : undefined;
    if (rawEvent.toolName === 'bash' && command === undefined) {
      return;
    }
    const startApiBase = command?.apiBase ?? safeResolveEffectiveApiBase();
    if (startApiBase === undefined) {
      return;
    }
    recordCallScope(toolCallId, startApiBase);
    if (command && typeof pi.appendEntry === 'function') {
      // Tag the origin workspace as an ancestor before toolResult is appended to any branch.
      pi.appendEntry(mutationEntry, { toolCallId, apiBase: startApiBase });
    }
  });
  pi.on('tool_result', (rawEvent, ctx) => {
    if (!isCurrentSession(ctx.sessionManager) || !isRecoveryToolEvent(rawEvent)) {
      return;
    }
    handleToolResult(rawEvent, ctx.sessionManager);
  });
  pi.on('turn_end', (_event, ctx) => {
    if (active.size === 0 || !isCurrentSession(ctx.sessionManager)) {
      return;
    }
    sessionManager = ctx.sessionManager;
    if (sessionManager.getLeafId?.() !== indexedLeaf || [...active.values()].some(item => item.callId !== undefined)) {
      index(sessionManager);
    }
  });
  pi.on('agent_settled', (_event, ctx) => {
    if (!isCurrentSession(ctx.sessionManager)) {
      return;
    }
    sessionManager = ctx.sessionManager;
    syncApiBase(sessionManager, false);
    schedule();
  });
  if (typeof pi.events?.on === 'function') {
    unsubscribeRecovery = pi.events.on('pi-posthorse:recovery-evidence', rawRequest => {
      const request = parseRecoveryRequest(rawRequest);
      if (!request || sessionId === undefined || sessionId === '' || request.sessionId !== sessionId) {
        return;
      }
      handleRecoveryEvidence(request);
    });
  }
}
