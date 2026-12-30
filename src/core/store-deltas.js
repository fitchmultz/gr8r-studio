import {
  FEED_COUNT_KEYS,
  FEED_KINDS,
  WORKSPACE_TABLES,
  isCount,
  isFeedRow,
  isMetaField,
  isMetaKey,
  isPosition,
  isSafeField,
  isSafeKey,
  isWireRecord,
} from './sync/wire.js';

/** @import { WorkspaceActivity, WorkspaceData, WorkspaceNotif, WorkspacePatch, WorkspaceState } from '../../types/fork-domain.js' */
/**
 * @typedef {typeof FEED_KINDS[number]} FeedKind
 * @typedef {typeof WORKSPACE_TABLES[number]} Table
 * @typedef {Record<string, unknown> & { id: string; at?: number | null }} FeedRow
 * @typedef {{ deletes: string[]; upserts: FeedRow[]; positions: Array<[string, number]> }} RowChanges
 * @typedef {{ feeds: Set<FeedKind>; rows: Record<FeedKind, Set<string>> }} FeedBackfill
 */
const STRUCTURED_DATA_KEYS = new Set([
  ...WORKSPACE_TABLES,
  ...FEED_COUNT_KEYS,
  'ws',
  'workspaces',
  'me',
  'members',
  'teams',
  'labels',
  'events',
  'projOrder',
  'savedViews',
  'recentSearches',
  'notifPrefs',
  'notifications',
  'prefs',
]);

/** @param {FeedRow} a @param {FeedRow} b @returns {number} */
export const compareFeedRows = (a, b) => (b.at ?? 0) - (a.at ?? 0);

/** @returns {FeedBackfill} */
export const createFeedBackfill = () => ({ feeds: new Set(), rows: { activity: new Set(), notifs: new Set() } });

/** @param {unknown} record @param {string} key @returns {unknown[]} */
function tableRows(record, key) {
  if (!isWireRecord(record) || !Object.hasOwn(record, key)) {
    return [];
  }
  const rows = record[key];
  return Array.isArray(rows) ? rows : [];
}

/** @param {Record<string, unknown>} delta @param {Table} table @returns {RowChanges} */
function changesFor(delta, table) {
  return {
    deletes: tableRows(delta['deletes'], table).filter(isSafeKey),
    upserts: tableRows(delta['upserts'], table).filter(isFeedRow),
    positions: tableRows(delta['positions'], table).filter(isPosition),
  };
}

/** @param {FeedRow[]} existing @param {RowChanges} changes @returns {FeedRow[]} */
function applyRows(existing, { deletes, positions, upserts }) {
  const rows = new Map(existing.map(row => [row.id, row]));
  for (const id of deletes) {
    rows.delete(id);
  }
  for (const row of upserts) {
    rows.set(row.id, row);
  }
  /** @type {Map<number, FeedRow>} */
  const placed = new Map();
  /** @type {Set<string>} */
  const moving = new Set();
  for (const [id, index] of positions) {
    const row = rows.get(id);
    if (!row || index >= rows.size || placed.has(index) || moving.has(id)) {
      continue;
    }
    placed.set(index, row);
    moving.add(id);
  }
  const unchanged = [...rows.values()].filter(row => !moving.has(row.id));
  let index = 0;
  return Array.from({ length: rows.size }, (_, i) => placed.get(i) ?? unchanged.at(index++)).filter(row => row !== undefined);
}

/** @param {FeedRow[]} existing @param {RowChanges} changes @param {RowChanges} lite @returns {FeedRow[]} */
function applyBackfilledRows(existing, { deletes, positions, upserts }, lite) {
  const rows = new Map(existing.map(row => [row.id, row]));
  const tailAt = existing.at(-1)?.at ?? Infinity;
  for (const id of deletes) {
    rows.delete(id);
  }
  const inserted = new Map(positions);
  const liteInserted = new Set(lite.positions.map(([id]) => id));
  for (const row of upserts) {
    const index = inserted.get(row.id);
    if (rows.has(row.id) || liteInserted.has(row.id) || (index !== undefined && (index <= rows.size || (row.at ?? 0) >= tailAt))) {
      rows.set(row.id, row);
    }
  }
  return [...rows.values()].sort(compareFeedRows);
}

/** @param {Record<string, unknown>} delta @param {Table} table @returns {boolean} */
function touchesTable(delta, table) {
  return ['upserts', 'deletes', 'positions'].some(key => {
    const entries = delta[key];
    return isWireRecord(entries) && Object.hasOwn(entries, table);
  });
}

/** @param {WorkspaceData} data @param {Table} table @param {Record<string, unknown>} delta @param {Record<string, unknown> | null} lite @param {Set<FeedKind>} backfilled */
function applyTable(data, table, delta, lite, backfilled) {
  if (!touchesTable(delta, table)) {
    return;
  }
  const existing = tableRows(data, table).filter(isFeedRow);
  if (lite && (table === 'activity' || table === 'notifs')) {
    const page = changesFor(lite, table);
    const backfill = backfilled.has(table) || existing.length > (table === 'notifs' ? 400 : 200);
    define(data, table, backfill ? applyBackfilledRows(existing, changesFor(delta, table), page) : applyRows(existing, page));
    return;
  }
  define(data, table, applyRows(existing, changesFor(delta, table)));
}

/** @param {Record<string, unknown>} target @param {string} key @param {unknown} item */
function define(target, key, item) {
  Object.defineProperty(target, key, { value: item, writable: true, enumerable: true, configurable: true });
}

/** @param {unknown} value @returns {boolean} */
function isWatermarkMap(value) {
  return isWireRecord(value) && Object.entries(value).every(([key, number]) => isSafeField(key) && typeof number === 'number' && Number.isFinite(number));
}

/** @param {unknown} patch @param {unknown} current @param {boolean} watermarks @returns {Record<string, unknown> | null} */
function patchMetadata(patch, current, watermarks) {
  if (!isWireRecord(patch)) {
    return null;
  }
  const updated = isWireRecord(current) ? { ...current } : {};
  const { set, unset } = patch;
  if (Array.isArray(unset)) {
    for (const key of unset) {
      if (typeof key === 'string' && (!watermarks || isSafeField(key))) {
        delete updated[key];
      }
    }
  }
  if (isWireRecord(set)) {
    for (const [key, value] of Object.entries(set)) {
      if (!watermarks || (isSafeField(key) && typeof value === 'number' && Number.isFinite(value))) {
        define(updated, key, value);
      }
    }
  }
  return updated;
}

/** @param {WorkspaceState} next @param {string} key */
function metaTarget(next, key) {
  const isData = key.startsWith('data.');
  return { target: isData ? next.data : next, field: key.slice(isData ? 5 : 6), structured: isData && STRUCTURED_DATA_KEYS.has(key.slice(5)) };
}

/** @param {WorkspaceState} next @param {unknown} entries @param {boolean} [patch] @returns {boolean} */
function applyMetadata(next, entries, patch = false) {
  if (!isWireRecord(entries)) {
    return true;
  }
  for (const [key, value] of Object.entries(entries)) {
    if (!isMetaField(key)) {
      continue;
    }
    const { target, field, structured } = metaTarget(next, key);
    if (structured) {
      return false;
    }
    const isWatermarks = key === 'data.prWatermarks';
    if (patch) {
      const updated = patchMetadata(value, Object.hasOwn(target, field) ? target[field] : undefined, isWatermarks);
      if (updated) {
        define(target, field, updated);
      }
    } else if (!isWatermarks || isWatermarkMap(value)) {
      define(target, field, value);
    }
  }
  return true;
}

/** @param {WorkspaceState} next @param {unknown} entries @param {boolean} lite @returns {boolean} */
function deleteMetadata(next, entries, lite) {
  if (!Array.isArray(entries)) {
    return true;
  }
  for (const key of entries) {
    if (!isMetaKey(key) || (lite && (key === 'data.notifs' || key === 'data.activity'))) {
      continue;
    }
    const { target, field, structured } = metaTarget(next, key);
    if (structured) {
      return false;
    }
    delete target[field];
  }
  return true;
}

/** @param {WorkspaceData} data @param {unknown} counts */
function applyCounts(data, counts) {
  if (!isWireRecord(counts)) {
    return;
  }
  for (const key of FEED_COUNT_KEYS) {
    const value = counts[key];
    if (isCount(value)) {
      data[key] = value;
    }
  }
}

/** @param {WorkspaceState} state @param {unknown} deltas @param {Set<FeedKind>} backfilled @returns {WorkspaceState | null} */
export function mergeDeltas(state, deltas, backfilled) {
  if (!Array.isArray(deltas)) {
    throw new TypeError('Invalid sync deltas: expected an array.');
  }
  const next = { ...state, data: { ...state.data } };
  const lite = Object.hasOwn(next.data, 'activityTotal');
  for (const delta of deltas) {
    if (!isWireRecord(delta)) {
      continue;
    }
    const liteFeeds = lite && isWireRecord(delta['liteFeeds']) ? delta['liteFeeds'] : null;
    for (const table of WORKSPACE_TABLES) {
      applyTable(next.data, table, delta, liteFeeds, backfilled);
    }
    if (!applyMetadata(next, delta['metaChanged']) || !applyMetadata(next, delta['metaPatched'], true) || !deleteMetadata(next, delta['metaDeleted'], lite)) {
      return null;
    }
    applyCounts(next.data, liteFeeds?.['counts']);
  }
  return next;
}

/** @param {WorkspaceData} data @param {FeedKind} kind @param {readonly FeedRow[]} rows */
export function mergeFeedRows(data, kind, rows) {
  const existing = data[kind];
  const seen = new Set(existing.map(row => row.id));
  const added = rows.filter(row => {
    if (seen.has(row.id)) {
      return false;
    }
    seen.add(row.id);
    return true;
  });
  define(data, kind, [...existing, ...added].sort(compareFeedRows));
}

/** @param {WorkspacePatch} patch @param {FeedKind} kind @param {Set<string>} backfilled */
function discardBackfilledCreations(patch, kind, backfilled) {
  if (kind === 'activity') {
    if (patch.activityAdded) {
      patch.activityAdded = patch.activityAdded.filter(row => !backfilled.has(row.id));
      if (patch.activityAdded.length === 0) {
        delete patch.activityAdded;
      }
    }
    return;
  }
  const feed = patch.notifs;
  if (!feed?.created) {
    return;
  }
  feed.created = feed.created.filter(row => !backfilled.has(row.id));
  if (feed.created.length === 0 && Object.keys(feed.updated ?? {}).length === 0 && (feed.deleted?.length ?? 0) === 0 && (feed.order?.length ?? 0) === 0) {
    delete patch.notifs;
  }
}

/** @param {Array<WorkspaceActivity | WorkspaceNotif>} acknowledged @param {Array<WorkspaceActivity | WorkspaceNotif>} server @param {Set<string>} ids */
function anchoredRows(acknowledged, server, ids) {
  const anchor = server.at(-1)?.id;
  if (anchor === undefined) {
    return [];
  }
  const index = acknowledged.findIndex(row => row.id === anchor);
  return index < 0 ? [] : acknowledged.slice(index + 1).filter(row => !ids.has(row.id));
}

/** @param {WorkspaceState} base @param {WorkspaceState} acked @param {WorkspacePatch} patch @param {FeedKind} kind @param {FeedBackfill} backfilled @returns {boolean} */
function rebaseFeed(base, acked, patch, kind, backfilled) {
  const acknowledged = acked.data[kind];
  const server = base.data[kind];
  const ids = new Set(server.map(row => row.id));
  const tail = acknowledged.at(-1)?.id;
  const feed = kind === 'notifs' ? patch.notifs : undefined;
  const gap = tail !== undefined && !ids.has(tail) && feed?.deleted?.includes(tail) !== true;
  if (gap) {
    discardBackfilledCreations(patch, kind, backfilled.rows[kind]);
  }
  const missing = [...Object.keys(feed?.updated ?? {}), ...(feed?.deleted ?? [])].some(id => !ids.has(id));
  if (missing) {
    const extra = anchoredRows(acknowledged, server, ids);
    if (extra.length > 0) {
      mergeFeedRows(base.data, kind, structuredClone(extra));
      return true;
    }
  }
  return !gap && backfilled.feeds.has(kind);
}

/** @param {WorkspaceState} base @param {WorkspaceState} acked @param {WorkspacePatch} patch @param {FeedBackfill} backfilled */
export function rebaseFeedWindows(base, acked, patch, backfilled) {
  const keep = createFeedBackfill();
  if (!Object.hasOwn(base.data, 'activityTotal')) {
    return keep;
  }
  for (const kind of FEED_KINDS) {
    if (!rebaseFeed(base, acked, patch, kind, backfilled)) {
      continue;
    }
    keep.feeds.add(kind);
    keep.rows[kind] = new Set(backfilled.rows[kind]);
  }
  return keep;
}
