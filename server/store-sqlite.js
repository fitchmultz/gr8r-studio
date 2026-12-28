import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { DomainError, MAX_SUMMARY_CHARS } from '../src/core/domain.js';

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
const tables = WORKSPACE_TABLES;
const FEEDS = /** @type {const} */ (['activity', 'notifs']);
/** @type {ReadonlySet<string>} */
const TABLE_SET = new Set(WORKSPACE_TABLES);
/** @type {ReadonlySet<string>} */
const FEED_SET = new Set(FEEDS);
// Initial screens show 8 items on Project Overview, 50 in Task Drawer, and one 200-item page on #/activity (vs 7,552 historical rows on m1-mbp).
const LITE_ACTIVITY_LIMIT = 200;
// Measured on m1-mbp: 2,919 notifications over 21 days (~139/day); 400 covers ~3 days of inbox history (~14 KiB gzipped) as an unbroken `at DESC` prefix.
const LITE_NOTIFS_LIMIT = 400;
// Matches LITE_ACTIVITY_LIMIT (200 rows per "Load older" step, ~11 inbox viewports) and `/api/activity`'s 500-row HTTP page cap.
export const FEED_PAGE_SIZE = 200;
export const MAX_FEED_PAGE_SIZE = 500;
// Measured on m1-mbp: 7,928 revisions across 21 days (15.7/hr avg, 266/hr peak burst); 4,000 covers ~10 days of normal sync or 15h of continuous peak agent bursts.
const REV_LOG_WINDOW = 4000;

/** @param {Buffer} raw */
export function parseReplayRequest(raw) {
  /** @type {unknown} */
  let value;
  try {
    value = parseJson(raw.toString('utf8'));
  } catch {
    return;
  }
  if (!isPlainObject(value)) {
    return;
  }
  const { method, path: requestPath, body = '' } = value;
  if (typeof method !== 'string' || typeof requestPath !== 'string' || /[\s\p{Cc}]/u.test(requestPath) || typeof body !== 'string') {
    return;
  }
  return { method, path: requestPath, raw: Buffer.from(body, 'utf8') };
}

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

/** @type {WeakMap<SqliteWorkspaceStore, WeakMap<readonly WorkspaceRow[], WorkspaceRow[]>>} */
const storePagesCache = new WeakMap();
/** @type {WeakMap<SqliteWorkspaceStore, WeakMap<readonly WorkspaceRow[], number>>} */
const storeUnreadCache = new WeakMap();

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is WorkspaceRow}
 */
function isWorkspaceRow(value) {
  return isPlainObject(value) && typeof value.id === 'string' && value.id !== '';
}

/**
 * @param {Record<string, unknown>} target
 * @param {string} key
 * @param {unknown} value
 * @returns {void}
 */
function defineOwn(target, key, value) {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * @param {unknown} value
 * @returns {value is WorkspaceRow}
 */
function isDeltaRow(value) {
  return isWorkspaceRow(value) && (value.at === undefined || value.at === null || typeof value.at === 'number');
}

/**
 * @param {unknown} value
 * @returns {value is WorkspaceState}
 */
function isStoredWorkspaceState(value) {
  if (!isPlainObject(value) || !isPlainObject(value.data)) {
    return false;
  }
  if (value.prefs !== undefined && !isPlainObject(value.prefs)) {
    return false;
  }
  if (value.views !== undefined && !isPlainObject(value.views)) {
    return false;
  }
  return value.collapsed === undefined || typeof value.collapsed === 'boolean';
}

/**
 * @param {string} raw
 * @returns {unknown}
 */
function parseJson(raw) {
  return /** @type {unknown} */ (JSON.parse(raw));
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isStringArray(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function feedTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * @param {{ at?: number | null | undefined }} a
 * @param {{ at?: number | null | undefined }} b
 * @returns {number}
 */
export const compareFeedRows = (a, b) => feedTimestamp(b.at) - feedTimestamp(a.at);

/**
 * @template {{ at?: number | null | undefined }} T
 * @param {readonly T[]} rows
 * @param {number} limit
 * @returns {T[]}
 */
const feedPage = (rows, limit) => rows.toSorted(compareFeedRows).slice(0, limit);

/**
 * @param {readonly { read?: boolean | undefined }[]} rows
 * @returns {number}
 */
const unreadCount = rows => rows.reduce((count, row) => count + (row.read === true ? 0 : 1), 0);

// SQLite inherits permissions for the WAL from the database. Set the mode
// at creation without changing access on an existing shared installation.
/**
 * @param {string} file
 * @returns {void}
 */
function ensurePrivateFile(file) {
  if (file !== ':memory:' && !fs.existsSync(file)) {
    fs.closeSync(fs.openSync(file, 'a', 0o600));
  }
}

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
/**
 * @param {Record<string, unknown>} before
 * @param {Record<string, unknown>} after
 * @returns {MetaPatch}
 */
function diffMetaObject(before, after) {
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

/**
 * @param {WorkspaceState | null} state
 * @returns {Map<string, unknown>}
 */
function metadata(state) {
  /** @type {Map<string, unknown>} */
  const meta = new Map();
  if (!state) {
    return meta;
  }
  meta.set(
    'collections',
    tables.filter(k => Object.hasOwn(state.data, k)),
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

/**
 * @param {WorkspaceState | null} state
 * @param {WorkspaceTable} table
 * @returns {WorkspaceRow[]}
 */
function readTableRows(state, table) {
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
/**
 * @param {readonly WorkspaceRow[]} before
 * @param {readonly WorkspaceRow[]} after
 * @returns {RowDiff}
 */
function diffRows(before, after) {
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
function addRows(target, table, changes) {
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
function withoutFeedCounters(state) {
  if (!FEED_COUNTERS.some(key => Object.hasOwn(state.data, key))) {
    return state;
  }
  const data = { ...state.data };
  for (const key of FEED_COUNTERS) {
    delete data[key];
  }
  return { ...state, data };
}

/**
 * @param {WorkspaceState} state
 * @param {WorkspaceState | null} previousState
 * @returns {WorkspaceState}
 */
function clampNotifSnippets(state, previousState) {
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

/**
 * @param {DatabaseSync} db
 * @param {WorkspaceTable} table
 * @param {readonly WorkspaceRow[]} after
 * @param {RowDiff} changes
 * @returns {void}
 */
function writeTableChanges(db, table, after, changes) {
  const { old } = changes;
  const first = after.findIndex(row => old.has(row.id));
  const firstRow = after[first];
  const firstOldOrd = firstRow !== undefined ? old.get(firstRow.id) : undefined;
  const shift = firstOldOrd !== undefined ? firstOldOrd - first : 0;
  const minRow = db.prepare(`SELECT min(ord) AS n FROM ${table}`).get();
  const minOrd = typeof minRow?.n === 'number' ? minRow.n : 0;
  const start = minOrd + shift;
  const isFeed = FEED_SET.has(table);
  const isNotifs = table === 'notifs';
  const put = db.prepare(`INSERT OR REPLACE INTO ${table} VALUES(?,?,${isFeed ? '?,' : ''}${isNotifs ? '?,' : ''}?)`);
  const move = db.prepare(`UPDATE ${table} SET ord=? WHERE id=?`);
  const changed = new Set(changes.upserts.map(row => row.id));
  for (const [i, row] of after.entries()) {
    if (changed.has(row.id)) {
      const feedParams = isFeed ? [row.at ?? null] : [];
      const notifParams = isNotifs ? [Number(Boolean(row.read))] : [];
      put.run(row.id, start + i, ...feedParams, ...notifParams, JSON.stringify(row));
    } else if (old.get(row.id) !== i + shift) {
      move.run(start + i, row.id);
    }
  }
  const del = db.prepare(`DELETE FROM ${table} WHERE id=?`);
  for (const id of changes.deletes) {
    del.run(id);
  }
}

/**
 * @param {CommitDelta} delta
 * @param {string[]} prevList
 * @param {string[]} nextList
 * @returns {void}
 */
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

/**
 * @param {CommitDelta} delta
 * @param {string} key
 * @param {unknown} prev
 * @param {unknown} val
 * @returns {void}
 */
function recordMetaChange(delta, key, prev, val) {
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

/**
 * @param {DatabaseSync} db
 * @param {CommitDelta} delta
 * @param {WorkspaceState | null} previousState
 * @param {WorkspaceState} nextState
 * @returns {void}
 */
function writeMetaChanges(db, delta, previousState, nextState) {
  const oldMeta = metadata(previousState);
  const nextMeta = metadata(nextState);
  const put = db.prepare('INSERT OR REPLACE INTO kv_meta VALUES(?,?)');
  for (const [key, val] of nextMeta) {
    const prev = oldMeta.get(key);
    if (val !== prev && JSON.stringify(val) !== JSON.stringify(prev)) {
      put.run(key, JSON.stringify(val));
      recordMetaChange(delta, key, prev, val);
    }
  }
  const del = db.prepare('DELETE FROM kv_meta WHERE key=?');
  for (const key of oldMeta.keys()) {
    if (!nextMeta.has(key)) {
      del.run(key);
      delta.metaDeleted ??= [];
      delta.metaDeleted.push(key);
    }
  }
}

/**
 * @param {DatabaseSync} db
 * @param {CommitDelta} delta
 * @param {WorkspaceState | null} previousState
 * @param {WorkspaceState} nextState
 * @returns {void}
 */
function writeAllTableChanges(db, delta, previousState, nextState) {
  for (const table of tables) {
    if (previousState?.data[table] === nextState.data[table]) {
      continue;
    }
    const before = readTableRows(previousState, table);
    const after = readTableRows(nextState, table);
    const changes = diffRows(before, after);
    addRows(delta, table, changes);
    if (changes.upserts.length === 0 && changes.deletes.length === 0 && changes.positions.length === 0) {
      continue;
    }
    writeTableChanges(db, table, after, changes);
  }
}

/**
 * @param {CommitDelta} delta
 * @returns {boolean}
 */
function hasFeedChange(delta) {
  return FEEDS.some(k => Boolean(delta.upserts[k] || delta.deletes[k] || delta.positions?.[k]));
}

/**
 * @param {unknown} raw
 * @returns {Record<string, WorkspaceRow[]> | undefined}
 */
function parseUpserts(raw) {
  if (!isPlainObject(raw)) {
    return;
  }
  /** @type {Record<string, WorkspaceRow[]>} */
  const upserts = {};
  for (const [k, rows] of Object.entries(raw)) {
    if (Array.isArray(rows)) {
      defineOwn(upserts, k, rows.filter(isDeltaRow));
    }
  }
  return upserts;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, string[]> | undefined}
 */
function parseDeletes(raw) {
  if (!isPlainObject(raw)) {
    return;
  }
  /** @type {Record<string, string[]>} */
  const deletes = {};
  for (const [k, ids] of Object.entries(raw)) {
    if (isStringArray(ids)) {
      defineOwn(deletes, k, ids);
    }
  }
  return deletes;
}

/**
 * @param {unknown} raw
 * @returns {Array<[string, number]>}
 */
function parsePositionList(raw) {
  if (!Array.isArray(raw)) {
    return [];
  }
  /** @type {Array<[string, number]>} */
  const tuples = [];
  for (const item of raw) {
    if (Array.isArray(item) && item.length === 2 && typeof item[0] === 'string' && typeof item[1] === 'number') {
      tuples.push([item[0], item[1]]);
    }
  }
  return tuples;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, Array<[string, number]>> | undefined}
 */
function parsePositions(raw) {
  if (!isPlainObject(raw)) {
    return;
  }
  /** @type {Record<string, Array<[string, number]>>} */
  const positions = {};
  for (const [k, list] of Object.entries(raw)) {
    if (Array.isArray(list)) {
      defineOwn(positions, k, parsePositionList(list));
    }
  }
  return positions;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, { set?: Record<string, unknown>; unset?: string[] }> | undefined}
 */
function parseMetaPatched(raw) {
  if (!isPlainObject(raw)) {
    return;
  }
  /** @type {Record<string, { set?: Record<string, unknown>; unset?: string[] }>} */
  const patched = {};
  for (const [k, patch] of Object.entries(raw)) {
    if (!isPlainObject(patch)) {
      continue;
    }
    /** @type {{ set?: Record<string, unknown>; unset?: string[] }} */
    const entry = {};
    if (isPlainObject(patch.set)) {
      entry.set = patch.set;
    }
    if (isStringArray(patch.unset)) {
      entry.unset = patch.unset;
    }
    defineOwn(patched, k, entry);
  }
  return patched;
}

/**
 * @param {unknown} value
 * @returns {WorkspaceDelta}
 */
function asWorkspaceDelta(value) {
  if (!isPlainObject(value)) {
    return {};
  }
  /** @type {WorkspaceDelta} */
  const out = {};
  const upserts = parseUpserts(value.upserts);
  if (upserts !== undefined) {
    out.upserts = upserts;
  }
  const deletes = parseDeletes(value.deletes);
  if (deletes !== undefined) {
    out.deletes = deletes;
  }
  const positions = parsePositions(value.positions);
  if (positions !== undefined) {
    out.positions = positions;
  }
  if (isPlainObject(value.metaChanged)) {
    out.metaChanged = value.metaChanged;
  }
  const metaPatched = parseMetaPatched(value.metaPatched);
  if (metaPatched !== undefined) {
    out.metaPatched = metaPatched;
  }
  if (isStringArray(value.metaDeleted)) {
    out.metaDeleted = value.metaDeleted;
  }
  if (isPlainObject(value.liteFeeds)) {
    out.liteFeeds = asLiteFeeds(value.liteFeeds);
  }
  return out;
}

/**
 * @param {Record<string, unknown>} value
 * @returns {FeedDeltaPayload}
 */
function asLiteFeeds(value) {
  /** @type {FeedDeltaPayload} */
  const feeds = {};
  if (isPlainObject(value.counts)) {
    /** @type {Record<string, number>} */
    const counts = {};
    for (const [k, v] of Object.entries(value.counts)) {
      if (typeof v === 'number') {
        defineOwn(counts, k, v);
      }
    }
    feeds.counts = counts;
  }
  const upserts = parseUpserts(value.upserts);
  if (upserts !== undefined) {
    feeds.upserts = upserts;
  }
  const deletes = parseDeletes(value.deletes);
  if (deletes !== undefined) {
    feeds.deletes = deletes;
  }
  const positions = parsePositions(value.positions);
  if (positions !== undefined) {
    feeds.positions = positions;
  }
  return feeds;
}

/**
 * @param {DatabaseSync} db
 * @param {WorkspaceTable} table
 * @returns {WorkspaceRow[]}
 */
function loadTableRows(db, table) {
  /** @type {WorkspaceRow[]} */
  const out = [];
  for (const row of db.prepare(`SELECT json FROM ${table} ORDER BY ord`).all()) {
    if (typeof row.json !== 'string') {
      throw new Error(`Invalid stored row in ${table}`);
    }
    const parsed = parseJson(row.json);
    if (!isWorkspaceRow(parsed)) {
      throw new Error(`Invalid stored row in ${table}`);
    }
    out.push(parsed);
  }
  return out;
}

/**
 * @param {Map<string, unknown>} meta
 * @param {string} prefix
 * @returns {Record<string, unknown>}
 */
function readPrefixedMeta(meta, prefix) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of meta) {
    if (k.startsWith(prefix)) {
      defineOwn(out, k.slice(prefix.length), v);
    }
  }
  return out;
}

/**
 * @param {SqliteWorkspaceStore} instance
 * @returns {WeakMap<readonly WorkspaceRow[], WorkspaceRow[]>}
 */
function getPagesCache(instance) {
  let cache = storePagesCache.get(instance);
  if (!cache) {
    cache = new WeakMap();
    storePagesCache.set(instance, cache);
  }
  return cache;
}

/**
 * @param {SqliteWorkspaceStore} instance
 * @returns {WeakMap<readonly WorkspaceRow[], number>}
 */
function getUnreadCache(instance) {
  let cache = storeUnreadCache.get(instance);
  if (!cache) {
    cache = new WeakMap();
    storeUnreadCache.set(instance, cache);
  }
  return cache;
}

export class SqliteWorkspaceStore {
  inboxRev = 0;
  /** @type {DatabaseSync} */
  db;

  /**
   * @param {CommitDelta} delta
   * @param {WorkspaceState} previous
   * @param {WorkspaceState} next
   * @returns {void}
   */
  #feedDelta(delta, previous, next) {
    const pages = getPagesCache(this);
    const unread = getUnreadCache(this);
    const counts = {
      activityTotal: Array.isArray(next.data.activity) ? next.data.activity.length : 0,
      notifTotal: Array.isArray(next.data.notifs) ? next.data.notifs.length : 0,
      unreadInboxCount: 0,
    };
    /** @type {FeedDeltaPayload} */
    const liteFeeds = { counts };
    for (const table of FEEDS) {
      if (previous.data[table] === next.data[table]) {
        continue;
      }
      const before = readTableRows(previous, table);
      const after = readTableRows(next, table);
      const limit = table === 'activity' ? LITE_ACTIVITY_LIMIT : LITE_NOTIFS_LIMIT;
      const old = pages.get(Array.isArray(previous.data[table]) ? previous.data[table] : before) ?? feedPage(before, limit);
      // A stable sort keeps new events ahead of existing ties. No older
      // row outside the previous prefix can enter it on a pure prepend.
      const added = after.length - before.length;
      const prepend = added > 0 && before.every((row, i) => row === after[i + added]);
      const page = feedPage(prepend ? after.slice(0, added).concat(old) : after, limit);
      addRows(liteFeeds, table, diffRows(old, page));
      const nextKey = Array.isArray(next.data[table]) ? next.data[table] : after;
      pages.set(nextKey, page);
    }
    const notifsKey = Array.isArray(next.data.notifs) ? next.data.notifs : [];
    counts.unreadInboxCount = unread.get(notifsKey) ?? unreadCount(notifsKey);
    unread.set(notifsKey, counts.unreadInboxCount);
    delta.liteFeeds = liteFeeds;
  }

  /**
   * @param {string} file
   */
  constructor(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    ensurePrivateFile(file);
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS kv_meta(key TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS rev_log(rev INTEGER PRIMARY KEY, at INTEGER NOT NULL, delta_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS idempotency_keys (
          key TEXT PRIMARY KEY, method TEXT NOT NULL, path TEXT NOT NULL, body_hash TEXT NOT NULL,
          status INTEGER NOT NULL, response_json TEXT NOT NULL, created_at INTEGER NOT NULL
        );`);
      for (const table of tables) {
        const atCol = FEED_SET.has(table) ? 'at INTEGER,' : '';
        const readCol = table === 'notifs' ? 'read INTEGER,' : '';
        this.db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY, ord INTEGER NOT NULL, ${atCol} ${readCol} json TEXT NOT NULL)`);
      }
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  /**
   * @returns {StoreSnapshot}
   */
  read() {
    // A peer can commit between the metadata and table reads. Pin one WAL snapshot.
    this.db.exec('BEGIN');
    try {
      return this.#readSnapshot();
    } finally {
      this.db.exec('END');
    }
  }

  /** @returns {StoreSnapshot} */
  #readSnapshot() {
    /** @type {Map<string, unknown>} */
    const meta = new Map();
    for (const row of this.db.prepare('SELECT key,json FROM kv_meta').all()) {
      if (typeof row.key === 'string' && typeof row.json === 'string') {
        meta.set(row.key, parseJson(row.json));
      }
    }
    const rawRev = meta.get('rev');
    const rev = typeof rawRev === 'number' ? rawRev : 0;
    const rawInboxRev = meta.get('inboxRev');
    this.inboxRev = typeof rawInboxRev === 'number' ? rawInboxRev : rev;
    const rawCollections = meta.get('collections');
    if (!isStringArray(rawCollections)) {
      return { rev, state: null };
    }
    const data = readPrefixedMeta(meta, 'data.');
    for (const table of tables) {
      if (rawCollections.includes(table)) {
        data[table] = loadTableRows(this.db, table);
      }
    }
    const state = { ...readPrefixedMeta(meta, 'state.'), data };
    if (!isStoredWorkspaceState(state)) {
      throw new Error('Stored workspace state is malformed');
    }
    return { rev, state: withoutFeedCounters(state) };
  }

  currentRev() {
    const row = this.db.prepare("SELECT json FROM kv_meta WHERE key = 'rev'").get();
    const rev = typeof row?.json === 'string' ? parseJson(row.json) : undefined;
    return typeof rev === 'number' ? rev : 0;
  }

  /** @param {string} key @returns {IdempotencyEntry | undefined} */
  getIdempotency(key) {
    const row = this.db.prepare('SELECT * FROM idempotency_keys WHERE key = ?').get(key);
    if (!row) {
      return;
    }
    const { method, path: pathname, body_hash: bodyHash, status, response_json: responseJson, created_at: createdAt } = row;
    if (
      typeof method !== 'string' ||
      typeof pathname !== 'string' ||
      typeof bodyHash !== 'string' ||
      typeof status !== 'number' ||
      typeof responseJson !== 'string' ||
      typeof createdAt !== 'number'
    ) {
      throw new Error('Invalid stored idempotency receipt');
    }
    return { key, method, path: pathname, bodyHash, status, responseJson, createdAt };
  }

  /** @param {IdempotencyRequest} request @returns {Replay | { conflict: true } | undefined} */
  #lookupIdempotency(request) {
    const previous = this.getIdempotency(request.key);
    if (!previous) {
      return;
    }
    return previous.method === request.method && previous.path === request.path && previous.bodyHash === request.bodyHash
      ? { replay: previous }
      : { conflict: true };
  }

  /** @param {IdempotencyRequest} request @returns {Replay | { conflict: true } | { write: IdempotentWrite }} */
  resolveIdempotency(request) {
    const existing = this.#lookupIdempotency(request);
    if (existing) {
      return existing;
    }
    /** @param {number} status @param {unknown} body */
    const receipt = (status, body) => ({ ...request, status, responseJson: JSON.stringify(body), createdAt: Date.now() });
    return {
      write: {
        save: (status, body, expectedRev, refresh) => {
          const entry = receipt(status, body);
          let replay;
          try {
            replay = this.saveIdempotency(entry, expectedRev);
          } catch (err) {
            if (err instanceof StaleRevisionError) {
              refresh?.();
            }
            throw err;
          }
          if (replay) {
            refresh?.();
          }
          return replay ?? entry.responseJson;
        },
        commit: (commitState, state, status, format) => {
          // Lite workspace responses need the just-written revision log, before COMMIT.
          let responseJson = '';
          const result = commitState(state, {
            idempotency: {
              ...request,
              receipt: snapshot => {
                const entry = receipt(status, format(snapshot));
                responseJson = entry.responseJson;
                return entry;
              },
            },
          });
          return 'replay' in result ? result : responseJson;
        },
      },
    };
  }

  /** @param {IdempotencyEntry} entry */
  #insertIdempotency({ key, method, path: pathname, bodyHash, status, responseJson, createdAt }) {
    this.db.prepare('INSERT INTO idempotency_keys VALUES(?,?,?,?,?,?,?)').run(key, method, pathname, bodyHash, status, responseJson, createdAt);
    this.db
      .prepare(`DELETE FROM idempotency_keys WHERE rowid IN (
        SELECT rowid FROM idempotency_keys ORDER BY rowid
        LIMIT max(0, (SELECT count(*) FROM idempotency_keys) - ?)
      )`)
      .run(REV_LOG_WINDOW);
  }

  /** @template T @param {IdempotencyRequest | undefined} request @param {number | undefined} expectedRev @param {() => T} write @returns {T | Replay} */
  #transaction(request, expectedRev, write) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = request && this.#lookupIdempotency(request);
      if (existing && 'conflict' in existing) {
        throw new IdempotencyConflictError();
      }
      if (!existing && expectedRev !== undefined) {
        const persistedRev = this.currentRev();
        if (persistedRev !== expectedRev) {
          throw new StaleRevisionError(expectedRev, persistedRev);
        }
      }
      const result = existing ?? write();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** @param {IdempotencyEntry} entry @param {number} [expectedRev] */
  saveIdempotency(entry, expectedRev) {
    return this.#transaction(entry, expectedRev, () => this.#insertIdempotency(entry));
  }

  /**
   * @overload
   * @param {WorkspaceState} state
   * @param {StoreSnapshot} previous
   * @param {{ rev?: number; isFullSync?: boolean; idempotency?: undefined }} [opts]
   * @returns {CommittedSnapshot}
   *
   * @overload
   * @param {WorkspaceState} state
   * @param {StoreSnapshot} previous
   * @param {CommitOptions & { rev?: number }} opts
   * @returns {CommittedSnapshot | Replay}
   *
   * @param {WorkspaceState} state
   * @param {StoreSnapshot} previous
   * @param {CommitOptions & { rev?: number }} [opts]
   * @returns {CommittedSnapshot | Replay}
   */
  commit(state, previous, { rev = previous.rev + 1, isFullSync = false, idempotency } = {}) {
    const nextState = withoutFeedCounters(clampNotifSnippets(state, previous.state));
    const snapshot = { rev, state: nextState };
    /** @type {CommitDelta} */
    const delta = { upserts: {}, deletes: {} };
    const db = this.db;
    const inboxChanged = this.#transaction(idempotency, previous.rev, () => {
      writeAllTableChanges(db, delta, previous.state, nextState);
      writeMetaChanges(db, delta, previous.state, nextState);
      const putMeta = db.prepare('INSERT OR REPLACE INTO kv_meta VALUES(?,?)');
      putMeta.run('rev', JSON.stringify(rev));
      const changed = Boolean(delta.upserts.notifs || delta.deletes.notifs || delta.positions?.notifs);
      if (changed) {
        putMeta.run('inboxRev', JSON.stringify(rev));
      }
      if (previous.state && hasFeedChange(delta)) {
        this.#feedDelta(delta, previous.state, nextState);
      }
      db.prepare('INSERT OR REPLACE INTO rev_log VALUES(?,?,?)').run(
        rev,
        Date.now(),
        JSON.stringify(isFullSync || !previous.state ? { fullReset: true } : delta),
      );
      db.prepare('DELETE FROM rev_log WHERE rev < ?').run(rev - REV_LOG_WINDOW);
      if (idempotency) {
        this.#insertIdempotency('receipt' in idempotency ? idempotency.receipt(snapshot) : idempotency);
      }
      return changed;
    });
    if (typeof inboxChanged !== 'boolean') {
      return inboxChanged;
    }
    if (inboxChanged) {
      this.inboxRev = rev;
    }
    return snapshot;
  }

  /**
   * @param {number} since
   * @param {number} rev
   * @returns {ChangesResult}
   */
  changes(since, rev) {
    const rows = this.db.prepare('SELECT rev,delta_json FROM rev_log WHERE rev>? AND rev<=? ORDER BY rev').all(since, rev);
    if (rows.length !== rev - since || rows.some((r, i) => r.rev !== since + i + 1)) {
      return { rev, reset: true };
    }
    /** @type {WorkspaceDelta[]} */
    const deltas = [];
    for (const row of rows) {
      if (typeof row.delta_json !== 'string') {
        return { rev, reset: true };
      }
      const parsed = parseJson(row.delta_json);
      if (isPlainObject(parsed) && parsed.fullReset === true) {
        return { rev, reset: true };
      }
      deltas.push(asWorkspaceDelta(parsed));
    }
    return { rev, since, deltas };
  }

  /**
   * @param {string} file
   * @returns {Promise<number>}
   */
  async backupTo(file) {
    ensurePrivateFile(file);
    await backup(this.db, file);
    // Writes can continue during backup. Read the revision from the snapshot itself.
    const snapshot = new DatabaseSync(file, { readOnly: true });
    try {
      const row = snapshot.prepare("SELECT json FROM kv_meta WHERE key='rev'").get();
      return typeof row?.json === 'string' ? Number(row.json) : 0;
    } finally {
      snapshot.close();
    }
  }

  /**
   * @returns {void}
   */
  close() {
    this.db.close();
  }
}
