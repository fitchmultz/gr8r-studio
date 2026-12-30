import { DomainError, MAX_SUMMARY_CHARS, UNSAFE_OBJECT_IDS, isPlainObject } from '../src/core/domain/base.js';

/**
 * @import { FeedDeltaPayload, WorkspaceDelta, WorkspaceNotif, WorkspaceState } from '../types/fork-domain.js';
 */

/**
 * @typedef {typeof WORKSPACE_TABLES[number]} WorkspaceTable
 * @typedef {{ id: string; at?: number | null; read?: boolean | undefined; [key: string]: unknown }} WorkspaceRow
 * @typedef {{ rev: number; state: WorkspaceState | null }} StoreSnapshot
 * @typedef {{ rev: number; state: WorkspaceState }} CommittedSnapshot
 * @typedef {{ key: string; method: string; path: string; bodyHash: string }} IdempotencyRequest
 * @typedef {IdempotencyRequest & { status: number; responseJson: string; createdAt: number }} IdempotencyEntry
 * @typedef {{ replay: IdempotencyEntry }} Replay
 * @typedef {IdempotencyEntry | (IdempotencyRequest & { receipt: (snapshot: CommittedSnapshot) => IdempotencyEntry })} PendingReceipt
 * @typedef {{ isFullSync?: boolean | undefined; idempotency?: PendingReceipt | undefined }} CommitOptions
 * @typedef {((state: WorkspaceState) => CommittedSnapshot) & ((state: WorkspaceState, opts: CommitOptions) => CommittedSnapshot | Replay)} CommitState
 * @typedef {{
 *   save: (status: number, body: unknown, expectedRev: number, refresh?: () => void) => string | Replay;
 *   commit: (commitState: CommitState, state: WorkspaceState, status: number, format: (snapshot: CommittedSnapshot) => unknown) => string | Replay;
 * }} IdempotentWrite
 * @typedef {{ set?: Record<string, unknown> | undefined; unset?: string[] | undefined }} MetaPatch
 * @typedef {{ old: Map<string, number>; upserts: WorkspaceRow[]; deletes: string[]; positions: Array<[string, number]> }} RowDiff
 * @typedef {{
 *   upserts: Record<string, WorkspaceRow[]>;
 *   deletes: Record<string, string[]>;
 *   positions?: Record<string, Array<[string, number]>>;
 *   metaChanged?: Record<string, unknown>;
 *   metaPatched?: Record<string, MetaPatch>;
 *   metaDeleted?: string[];
 *   liteFeeds?: FeedDeltaPayload;
 * }} CommitDelta
 * @typedef {{ rev: number; reset: true } | { rev: number; since: number; deltas: WorkspaceDelta[] }} ChangesResult
 */

export const WORKSPACE_TABLES = /** @type {const} */ (['projects', 'tasks', 'comments', 'docs', 'files', 'activity', 'notifs']);
export const FEED_COUNTERS = /** @type {const} */ (['activityTotal', 'notifTotal', 'unreadInboxCount']);
export const FEEDS = /** @type {const} */ (['activity', 'notifs']);
/** @type {ReadonlySet<string>} */
export const TABLE_SET = new Set(WORKSPACE_TABLES);
/** @type {ReadonlySet<string>} */
export const FEED_SET = new Set(FEEDS);
/** @type {ReadonlySet<string>} */
const FEED_COUNTER_SET = new Set(FEED_COUNTERS);
// Initial screens show 8 items on Project Overview, 50 in Task Drawer, and one 200-item page on #/activity (vs 7,552 historical rows on m1-mbp).
export const LITE_ACTIVITY_LIMIT = 200;
// Measured on m1-mbp: 2,919 notifications over 21 days (~139/day); 400 covers ~3 days of inbox history (~14 KiB gzipped) as an unbroken `at DESC` prefix.
export const LITE_NOTIFS_LIMIT = 400;
// Matches LITE_ACTIVITY_LIMIT (200 rows per "Load older" step, ~11 inbox viewports) and `/api/activity`'s 500-row HTTP page cap.
export const FEED_PAGE_SIZE = 200;
export const MAX_FEED_PAGE_SIZE = 500;
// Measured on m1-mbp: 7,928 revisions across 21 days (15.7/hr avg, 266/hr peak burst); 4,000 covers ~10 days of normal sync or 15h of continuous peak agent bursts.
export const REV_LOG_WINDOW = 4000;

export class StaleRevisionError extends Error {
  status = 409;

  /** @param {number} expected @param {number} actual */
  constructor(expected, actual) {
    super('Workspace changed concurrently; retry');
    this.expected = expected;
    this.actual = actual;
  }
}

/** @template T @param {() => T | Promise<T>} build @returns {Promise<T>} */
export async function retryStale(build) {
  try {
    return await build();
  } catch (err) {
    if (!(err instanceof StaleRevisionError)) {
      throw err;
    }
    return build();
  }
}

export class IdempotencyConflictError extends DomainError {
  constructor() {
    super('Idempotency-Key already used with a different request', 409);
  }
}

/** @param {string} raw @returns {unknown} */
export function parseJson(raw) {
  return /** @type {unknown} */ (JSON.parse(raw));
}

/** @param {unknown} value @returns {boolean} */
export function hasUnsafeOwnKeys(value) {
  if (Array.isArray(value)) {
    return value.some(hasUnsafeOwnKeys);
  }
  if (!isPlainObject(value)) {
    return false;
  }
  for (const key of Object.keys(value)) {
    if (UNSAFE_OBJECT_IDS.has(key) || hasUnsafeOwnKeys(value[key])) {
      return true;
    }
  }
  return false;
}

/** @param {Buffer} raw @returns {{ method: string; path: string; raw: Buffer } | undefined} */
export function parseReplayRequest(raw) {
  /** @type {unknown} */
  let value;
  try {
    value = parseJson(raw.toString('utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) {
      return;
    }
    throw err;
  }
  if (!isPlainObject(value) || hasUnsafeOwnKeys(value)) {
    return;
  }
  const method = value['method'];
  const requestPath = value['path'];
  const body = value['body'] === undefined ? '' : value['body'];
  if (typeof method !== 'string' || typeof requestPath !== 'string' || /[\s\p{Cc}]/u.test(requestPath) || typeof body !== 'string') {
    return;
  }
  return { method, path: requestPath, raw: Buffer.from(body, 'utf8') };
}

/** @param {unknown} value @returns {value is WorkspaceRow} */
export function isWorkspaceRow(value) {
  return isPlainObject(value) && typeof value['id'] === 'string' && value['id'] !== '' && !hasUnsafeOwnKeys(value);
}

/** @param {Record<string, unknown>} target @param {string} key @param {unknown} value @returns {void} */
export function defineOwn(target, key, value) {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/** @param {unknown} value @returns {value is WorkspaceRow} */
export function isDeltaRow(value) {
  if (!isWorkspaceRow(value)) {
    return false;
  }
  const at = value['at'];
  return at === undefined || at === null || (typeof at === 'number' && Number.isFinite(at));
}

/** @param {unknown} value @returns {value is WorkspaceState} */
export function isStoredWorkspaceState(value) {
  if (!isPlainObject(value) || !isPlainObject(value['data'])) {
    return false;
  }
  if (value['prefs'] !== undefined && !isPlainObject(value['prefs'])) {
    return false;
  }
  if (value['views'] !== undefined && !isPlainObject(value['views'])) {
    return false;
  }
  return value['collapsed'] === undefined || typeof value['collapsed'] === 'boolean';
}

/** @param {unknown} value @returns {value is string[]} */
export function isStringArray(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/** @param {unknown} value @returns {number} */
function feedTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** @param {{ at?: number | null | undefined }} a @param {{ at?: number | null | undefined }} b @returns {number} */
export const compareFeedRows = (a, b) => feedTimestamp(b.at) - feedTimestamp(a.at);

/**
 * @template {{ at?: number | null | undefined }} T
 * @param {readonly T[]} rows
 * @param {number} limit
 * @returns {T[]}
 */
export const feedPage = (rows, limit) => rows.toSorted(compareFeedRows).slice(0, limit);

/** @param {readonly { read?: boolean | undefined }[]} rows @returns {number} */
export const unreadCount = rows => rows.reduce((count, row) => count + (row.read === true ? 0 : 1), 0);

/**
 * @overload
 * @param {WorkspaceState} state
 * @returns {WorkspaceState}
 *
 * @overload
 * @param {null} state
 * @returns {null}
 *
 * @overload
 * @param {WorkspaceState | null} state
 * @returns {WorkspaceState | null}
 *
 * @param {WorkspaceState | null} state
 * @returns {WorkspaceState | null}
 */
export function liteState(state) {
  if (!state) {
    return null;
  }
  const activity = Array.isArray(state.data.activity) ? state.data.activity : [];
  const notifs = Array.isArray(state.data.notifs) ? state.data.notifs : [];
  return {
    ...state,
    data: {
      ...state.data,
      activity: feedPage(activity, LITE_ACTIVITY_LIMIT),
      activityTotal: activity.length,
      notifs: feedPage(notifs, LITE_NOTIFS_LIMIT),
      notifTotal: notifs.length,
      unreadInboxCount: unreadCount(notifs),
    },
  };
}

// Diff plain-object metadata keys (e.g. data.prWatermarks) so updating one entry
// does not copy the entire map into rev_log on every commit.
/** @param {Record<string, unknown>} before @param {Record<string, unknown>} after @returns {MetaPatch} */
export function diffMetaObject(before, after) {
  /** @type {Array<[string, unknown]>} */
  const setEntries = [];
  /** @type {string[]} */
  const unset = [];
  for (const [k, v] of Object.entries(after)) {
    if (v === undefined) {
      continue;
    }
    const prev = before[k];
    if (!Object.hasOwn(before, k) || (!Object.is(prev, v) && JSON.stringify(prev) !== JSON.stringify(v))) {
      setEntries.push([k, v]);
    }
  }
  for (const k of Object.keys(before)) {
    if (!Object.hasOwn(after, k) || after[k] === undefined) {
      unset.push(k);
    }
  }
  return {
    ...(setEntries.length > 0 ? { set: Object.fromEntries(setEntries) } : {}),
    ...(unset.length > 0 ? { unset } : {}),
  };
}

/** @param {WorkspaceState | null} state @returns {Map<string, unknown>} */
export function metadata(state) {
  /** @type {Map<string, unknown>} */
  const meta = new Map();
  if (!state) {
    return meta;
  }
  meta.set(
    'collections',
    WORKSPACE_TABLES.filter(k => Object.hasOwn(state.data, k)),
  );
  for (const [k, v] of Object.entries(state)) {
    if (k !== 'data') {
      meta.set('state.' + k, v);
    }
  }
  for (const [k, v] of Object.entries(state.data)) {
    if (!TABLE_SET.has(k)) {
      meta.set('data.' + k, v);
    }
  }
  return meta;
}

/** @param {WorkspaceState | null} state @param {WorkspaceTable} table @returns {WorkspaceRow[]} */
export function readTableRows(state, table) {
  if (!state) {
    return [];
  }
  /** @type {unknown} */
  const value = state.data[table];
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new TypeError(`Workspace table "${table}" must be an array`);
  }
  /** @type {WorkspaceRow[]} */
  const rows = [];
  for (const item of value) {
    if (!isWorkspaceRow(item)) {
      throw new Error('Missing or duplicate workspace row id');
    }
    rows.push(item);
  }
  return rows;
}

// Positions are sent only for insertions and actual reorderings. Prepending one
// activity event must not update or transmit every older event.
/** @param {readonly WorkspaceRow[]} before @param {readonly WorkspaceRow[]} after @returns {RowDiff} */
export function diffRows(before, after) {
  /** @type {Map<string, number>} */
  const old = new Map();
  for (const [i, row] of before.entries()) {
    old.set(row.id, i);
  }
  /** @type {Set<string>} */
  const ids = new Set();
  /** @type {WorkspaceRow[]} */
  const upserts = [];
  /** @type {Array<[string, number]>} */
  const positions = [];
  let last = -1;
  let reordered = false;
  for (const [i, row] of after.entries()) {
    if (typeof row.id !== 'string' || row.id === '' || ids.has(row.id)) {
      throw new Error('Missing or duplicate workspace row id');
    }
    ids.add(row.id);
    const index = old.get(row.id);
    if (index === undefined) {
      positions.push([row.id, i]);
    } else {
      if (index < last) {
        reordered = true;
      }
      last = index;
    }
    const prevRow = index !== undefined ? before[index] : undefined;
    if (index === undefined || (prevRow !== row && JSON.stringify(prevRow) !== JSON.stringify(row))) {
      upserts.push(row);
    }
  }
  return {
    old,
    upserts,
    deletes: before.filter(row => !ids.has(row.id)).map(row => row.id),
    positions: reordered ? after.map((row, i) => [row.id, i]) : positions,
  };
}

/**
 * @param {{ upserts?: Record<string, WorkspaceRow[]>; deletes?: Record<string, string[]>; positions?: Record<string, Array<[string, number]>> }} target
 * @param {string} table
 * @param {RowDiff} changes
 * @returns {void}
 */
export function addRows(target, table, changes) {
  if (changes.upserts.length > 0) {
    target.upserts ??= {};
    target.upserts[table] = changes.upserts;
  }
  if (changes.deletes.length > 0) {
    target.deletes ??= {};
    target.deletes[table] = changes.deletes;
  }
  if (changes.positions.length > 0) {
    target.positions ??= {};
    target.positions[table] = changes.positions;
  }
}

/** @param {WorkspaceState} state @returns {WorkspaceState} */
export function withoutFeedCounters(state) {
  if (!FEED_COUNTERS.some(key => Object.hasOwn(state.data, key))) {
    return state;
  }
  const data = { ...state.data };
  for (const key of FEED_COUNTERS) {
    delete data[key];
  }
  return { ...state, data };
}

/** @param {WorkspaceState} state @param {WorkspaceState | null} previousState @returns {WorkspaceState} */
export function clampNotifSnippets(state, previousState) {
  const notifs = state.data.notifs;
  if (!Array.isArray(notifs) || notifs === previousState?.data.notifs) {
    return state;
  }
  /** @type {WorkspaceNotif[] | null} */
  let copy = null;
  for (const [i, n] of notifs.entries()) {
    const snippet = n.snippet;
    if (typeof snippet !== 'string' || snippet.length <= MAX_SUMMARY_CHARS) {
      continue;
    }
    if (!copy) {
      copy = notifs.slice();
    }
    copy[i] = { ...n, snippet: snippet.slice(0, MAX_SUMMARY_CHARS) };
  }
  return copy ? { ...state, data: { ...state.data, notifs: copy } } : state;
}

/** @param {CommitDelta} delta @param {string[]} prevList @param {string[]} nextList @returns {void} */
function recordCollectionChange(delta, prevList, nextList) {
  for (const table of nextList) {
    if (!prevList.includes(table)) {
      delta.upserts[table] ??= [];
    }
  }
  for (const table of prevList) {
    if (!nextList.includes(table)) {
      delta.metaDeleted ??= [];
      delta.metaDeleted.push('data.' + table);
    }
  }
}

/** @param {CommitDelta} delta @param {string} key @param {unknown} prev @param {unknown} val @returns {void} */
export function recordMetaChange(delta, key, prev, val) {
  if (key === 'collections' && isStringArray(val)) {
    recordCollectionChange(delta, isStringArray(prev) ? prev : [], val);
    return;
  }
  if (isPlainObject(prev) && isPlainObject(val)) {
    const patch = diffMetaObject(prev, val);
    if (patch.set || patch.unset) {
      delta.metaPatched ??= {};
      delta.metaPatched[key] = patch;
    }
    return;
  }
  delta.metaChanged ??= {};
  delta.metaChanged[key] = val;
}

/** @param {CommitDelta} delta @returns {boolean} */
export function hasFeedChange(delta) {
  return FEEDS.some(k => Boolean(delta.upserts[k] || delta.deletes[k] || delta.positions?.[k]));
}

/** @param {unknown} raw @param {ReadonlySet<string>} allowedTables @returns {Record<string, WorkspaceRow[]> | null | undefined} */
function parseUpserts(raw, allowedTables) {
  if (raw === undefined) {
    return;
  }
  if (!isPlainObject(raw)) {
    return null;
  }
  /** @type {Record<string, WorkspaceRow[]>} */
  const upserts = {};
  for (const [k, rows] of Object.entries(raw)) {
    if (!allowedTables.has(k) || !Array.isArray(rows) || !rows.every(isDeltaRow)) {
      return null;
    }
    defineOwn(upserts, k, rows);
  }
  return upserts;
}

/** @param {unknown} raw @param {ReadonlySet<string>} allowedTables @returns {Record<string, string[]> | null | undefined} */
function parseDeletes(raw, allowedTables) {
  if (raw === undefined) {
    return;
  }
  if (!isPlainObject(raw)) {
    return null;
  }
  /** @type {Record<string, string[]>} */
  const deletes = {};
  for (const [k, ids] of Object.entries(raw)) {
    if (!allowedTables.has(k) || !isStringArray(ids)) {
      return null;
    }
    defineOwn(deletes, k, ids);
  }
  return deletes;
}

/** @param {unknown} raw @returns {Array<[string, number]> | null} */
function parsePositionList(raw) {
  if (!Array.isArray(raw)) {
    return null;
  }
  /** @type {Array<[string, number]>} */
  const tuples = [];
  for (const item of raw) {
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      typeof item[0] !== 'string' ||
      typeof item[1] !== 'number' ||
      !Number.isSafeInteger(item[1]) ||
      item[1] < 0
    ) {
      return null;
    }
    tuples.push([item[0], item[1]]);
  }
  return tuples;
}

/** @param {unknown} raw @param {ReadonlySet<string>} allowedTables @returns {Record<string, Array<[string, number]>> | null | undefined} */
function parsePositions(raw, allowedTables) {
  if (raw === undefined) {
    return;
  }
  if (!isPlainObject(raw)) {
    return null;
  }
  /** @type {Record<string, Array<[string, number]>>} */
  const positions = {};
  for (const [k, list] of Object.entries(raw)) {
    if (!allowedTables.has(k)) {
      return null;
    }
    const tuples = parsePositionList(list);
    if (tuples === null) {
      return null;
    }
    defineOwn(positions, k, tuples);
  }
  return positions;
}

/** @param {string} key @returns {boolean} */
function isUnsafeMetaKey(key) {
  if (UNSAFE_OBJECT_IDS.has(key)) {
    return true;
  }
  const dot = key.indexOf('.');
  return dot !== -1 && UNSAFE_OBJECT_IDS.has(key.slice(dot + 1));
}

/** @param {unknown} raw @returns {Record<string, { set?: Record<string, unknown>; unset?: string[] }> | null | undefined} */
function parseMetaPatched(raw) {
  if (raw === undefined) {
    return;
  }
  if (!isPlainObject(raw)) {
    return null;
  }
  /** @type {Record<string, { set?: Record<string, unknown>; unset?: string[] }>} */
  const patched = {};
  for (const [k, patch] of Object.entries(raw)) {
    if (isUnsafeMetaKey(k) || !isPlainObject(patch)) {
      return null;
    }
    /** @type {{ set?: Record<string, unknown>; unset?: string[] }} */
    const entry = {};
    if (patch['set'] !== undefined) {
      if (!isPlainObject(patch['set'])) {
        return null;
      }
      entry.set = patch['set'];
    }
    if (patch['unset'] !== undefined) {
      if (!isStringArray(patch['unset'])) {
        return null;
      }
      entry.unset = patch['unset'];
    }
    defineOwn(patched, k, entry);
  }
  return patched;
}

/** @param {unknown} raw @returns {Record<string, number> | null | undefined} */
function parseFeedCounts(raw) {
  if (raw === undefined) {
    return;
  }
  if (!isPlainObject(raw)) {
    return null;
  }
  /** @type {Record<string, number>} */
  const counts = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!FEED_COUNTER_SET.has(k) || typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
      return null;
    }
    defineOwn(counts, k, v);
  }
  return counts;
}

/** @param {unknown} value @returns {FeedDeltaPayload | null} */
export function asLiteFeeds(value) {
  if (!isPlainObject(value) || hasUnsafeOwnKeys(value)) {
    return null;
  }
  const counts = parseFeedCounts(value['counts']);
  const upserts = parseUpserts(value['upserts'], FEED_SET);
  const deletes = parseDeletes(value['deletes'], FEED_SET);
  const positions = parsePositions(value['positions'], FEED_SET);
  if (counts === null || upserts === null || deletes === null || positions === null) {
    return null;
  }
  /** @type {FeedDeltaPayload} */
  const feeds = {};
  if (counts !== undefined) {
    feeds.counts = counts;
  }
  if (upserts !== undefined) {
    feeds.upserts = upserts;
  }
  if (deletes !== undefined) {
    feeds.deletes = deletes;
  }
  if (positions !== undefined) {
    feeds.positions = positions;
  }
  return feeds;
}

/** @param {WorkspaceDelta} out @param {Record<string, unknown>} value @returns {boolean} */
function applyDeltaMetadata(out, value) {
  const metaPatched = parseMetaPatched(value['metaPatched']);
  if (metaPatched === null) {
    return false;
  }
  if (value['metaChanged'] !== undefined) {
    if (!isPlainObject(value['metaChanged']) || Object.keys(value['metaChanged']).some(isUnsafeMetaKey)) {
      return false;
    }
    out.metaChanged = value['metaChanged'];
  }
  if (metaPatched !== undefined) {
    out.metaPatched = metaPatched;
  }
  if (value['metaDeleted'] !== undefined) {
    if (!isStringArray(value['metaDeleted']) || value['metaDeleted'].some(isUnsafeMetaKey)) {
      return false;
    }
    out.metaDeleted = value['metaDeleted'];
  }
  if (value['liteFeeds'] !== undefined) {
    const liteFeeds = asLiteFeeds(value['liteFeeds']);
    if (liteFeeds === null) {
      return false;
    }
    out.liteFeeds = liteFeeds;
  }
  return true;
}

/** @param {unknown} value @returns {WorkspaceDelta | null} */
export function asWorkspaceDelta(value) {
  if (!isPlainObject(value) || Object.keys(value).some(k => UNSAFE_OBJECT_IDS.has(k))) {
    return null;
  }
  const upserts = parseUpserts(value['upserts'], TABLE_SET);
  const deletes = parseDeletes(value['deletes'], TABLE_SET);
  const positions = parsePositions(value['positions'], TABLE_SET);
  if (upserts === null || deletes === null || positions === null) {
    return null;
  }
  /** @type {WorkspaceDelta} */
  const out = {};
  if (upserts !== undefined) {
    out.upserts = upserts;
  }
  if (deletes !== undefined) {
    out.deletes = deletes;
  }
  if (positions !== undefined) {
    out.positions = positions;
  }
  return applyDeltaMetadata(out, value) ? out : null;
}

/** @param {Map<string, unknown>} meta @param {string} prefix @returns {Record<string, unknown>} */
export function readPrefixedMeta(meta, prefix) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of meta) {
    if (k.startsWith(prefix)) {
      const suffix = k.slice(prefix.length);
      if (UNSAFE_OBJECT_IDS.has(suffix)) {
        throw new Error(`Stored workspace metadata contains disallowed key "${suffix}"`);
      }
      defineOwn(out, suffix, v);
    }
  }
  return out;
}
