import { UNSAFE_OBJECT_IDS } from '../domain/base.js';

/** @import { WorkspaceDelta, WorkspaceState } from '../../../types/fork-domain.js' */
/**
 * @typedef {{ rev: number; state?: WorkspaceState | null; conflict?: boolean; droppedFiles?: string[];
 *   deltas?: WorkspaceDelta[]; merged?: boolean; noop?: boolean; since?: number }} SyncResponse
 * @typedef {{ blobId: string; sizeBytes: number; mime: string; url: string; name?: string }} BlobUpload
 * @typedef {Record<string, unknown>} WireRecord
 */

export const FEED_KINDS = /** @type {const} */ (['activity', 'notifs']);
export const WORKSPACE_TABLES = /** @type {const} */ (['projects', 'tasks', 'comments', 'docs', 'files', ...FEED_KINDS]);
export const FEED_COUNT_KEYS = /** @type {const} */ (['activityTotal', 'notifTotal', 'unreadInboxCount']);
const feedKeys = new Set(/** @type {readonly string[]} */ (FEED_KINDS));
const tableKeys = new Set(/** @type {readonly string[]} */ (WORKSPACE_TABLES));
const countKeys = new Set(/** @type {readonly string[]} */ (FEED_COUNT_KEYS));

/** @param {unknown} value @returns {value is WireRecord} */
export function isWireRecord(value) {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = /** @type {unknown} */ (Object.getPrototypeOf(value));
  return proto === Object.prototype || proto === null;
}

/** @param {unknown} value @returns {value is number} */
export const isCount = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** @param {unknown} value @returns {value is string} */
export const isSafeKey = value => typeof value === 'string' && isSafeField(value);
/** @param {string} key @returns {boolean} */
export const isSafeField = key => key.length > 0 && !UNSAFE_OBJECT_IDS.has(key);
/** @param {unknown} value @returns {value is string} */
const isText = value => typeof value === 'string';
/** @param {unknown} value @returns {value is boolean} */
const isBoolean = value => typeof value === 'boolean';
/** @param {unknown} value @returns {boolean} */
const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value);

/** @param {unknown} value @param {(value: unknown) => boolean} valid @returns {boolean} */
function isList(value, valid) {
  if (!Array.isArray(value)) {
    return false;
  }
  for (const item of value) {
    if (!valid(item)) {
      return false;
    }
  }
  return true;
}

/** @param {unknown} value @param {(value: unknown) => boolean} valid @returns {boolean} */
const optional = (value, valid) => value === undefined || valid(value);
/** @param {unknown} value @returns {value is string[]} */
const isStrings = value => isList(value, isText);
/** @param {unknown} value @returns {boolean} */
const isKeys = value => isList(value, isSafeKey);

/** @param {unknown} value @param {(value: unknown, key: string) => boolean} valid @param {(key: string) => boolean} [validKey] @returns {boolean} */
function isMap(value, valid, validKey = isSafeKey) {
  return isWireRecord(value) && Object.entries(value).every(([key, entry]) => validKey(key) && valid(entry, key));
}

/** @param {unknown} value @returns {value is WireRecord & { id: string; at?: number | null }} */
export function isFeedRow(value) {
  return (
    isWireRecord(value) && isSafeKey(value['id']) && Object.keys(value).every(isSafeField) && (value['at'] === null || optional(value['at'], isFiniteNumber))
  );
}

/** @param {unknown} value @param {(row: WireRecord) => boolean} [valid] @returns {boolean} */
function isRows(value, valid = () => true) {
  /** @type {Set<string>} */
  const seen = new Set();
  return isList(value, row => {
    if (!isFeedRow(row) || seen.has(row.id) || !valid(row)) {
      return false;
    }
    seen.add(row.id);
    return true;
  });
}

/** @param {unknown} row @returns {boolean} */
function isFilter(row) {
  return isWireRecord(row) && typeof row['f'] === 'string' && (row['op'] === 'is' || row['op'] === 'not') && isStrings(row['v']);
}

/** @param {unknown} value @returns {value is WorkspaceState['views']} */
export function isWorkspaceViews(value) {
  return isMap(value, view => isWireRecord(view) && optional(view['filters'], filters => isList(filters, isFilter)));
}

/** @param {unknown} value @returns {value is WorkspaceState['prefs']} */
export function isWorkspacePrefs(value) {
  if (!isWireRecord(value) || !Object.keys(value).every(isSafeKey)) {
    return false;
  }
  const strings = ['theme', 'accent', 'side', 'density', 'dateFmt', 'lang', 'tz', 'motion', 'home', 'openTasks', 'name', 'title'];
  return (
    strings.every(key => optional(value[key], isText)) &&
    optional(value['hiddenProjects'], isKeys) &&
    optional(value['hidePersonal'], isBoolean) &&
    optional(value['weekStart'], isCount)
  );
}

/** @param {WireRecord} row @returns {boolean} */
function isTaskRow(row) {
  return (
    ['key', 'project', 'title', 'status'].every(field => isText(row[field])) &&
    isKeys(row['labels']) &&
    isKeys(row['deps']) &&
    isList(row['attachments'], isWireRecord) &&
    isRows(row['subtasks'], subtask => isText(subtask['title']) && isBoolean(subtask['done'])) &&
    optional(row['prs'], prs => isList(prs, isWireRecord))
  );
}

/** @param {WireRecord} row @returns {boolean} */
function isProjectRow(row) {
  return typeof row['key'] === 'string' && typeof row['name'] === 'string' && optional(row['members'], isKeys);
}

/** @param {WireRecord} row @returns {boolean} */
const isCommentRow = row => isSafeKey(row['task']) && isText(row['text']);
/** @param {WireRecord} row @returns {boolean} */
const isDocRow = row => isText(row['title']);

/** @param {unknown} rows @param {string} table @returns {boolean} */
function isTableRows(rows, table) {
  switch (table) {
    case 'tasks':
      return isRows(rows, isTaskRow);
    case 'projects':
      return isRows(rows, isProjectRow);
    case 'comments':
      return isRows(rows, isCommentRow);
    case 'docs':
      return isRows(rows, isDocRow);
    default:
      return isRows(rows);
  }
}

/** @param {WireRecord} data @returns {boolean} */
function hasWorkspaceRows(data) {
  return (
    WORKSPACE_TABLES.every(table => isTableRows(data[table], table)) &&
    isRows(data['members'], row => isText(row['name'])) &&
    isRows(data['events']) &&
    isRows(data['savedViews'], row => optional(row['filters'], filters => isList(filters, isFilter))) &&
    optional(data['teams'], rows => isRows(rows)) &&
    optional(data['labels'], rows => isRows(rows))
  );
}

/** @param {WireRecord} data @returns {boolean} */
function hasWorkspaceMetadata(data) {
  return (
    Object.keys(data).every(isSafeKey) &&
    isWireRecord(data['ws']) &&
    isList(data['workspaces'], isWireRecord) &&
    isSafeKey(data['me']) &&
    isKeys(data['projOrder']) &&
    isStrings(data['recentSearches']) &&
    isMap(data['notifPrefs'], isBoolean) &&
    optional(data['prWatermarks'], value => isMap(value, isFiniteNumber)) &&
    FEED_COUNT_KEYS.every(key => optional(data[key], isCount))
  );
}

/** @param {unknown} value @returns {value is WorkspaceState} */
export function isWorkspaceState(value) {
  if (!isWireRecord(value) || !Object.keys(value).every(isSafeKey)) {
    return false;
  }
  const { data, prefs, views, collapsed } = value;
  return (
    isWireRecord(data) &&
    hasWorkspaceRows(data) &&
    hasWorkspaceMetadata(data) &&
    isWorkspacePrefs(prefs) &&
    isWorkspaceViews(views) &&
    typeof collapsed === 'boolean'
  );
}

/** @param {unknown} value @returns {value is [string, number]} */
export const isPosition = value => Array.isArray(value) && value.length === 2 && isSafeKey(value[0]) && isCount(value[1]);

/** @param {unknown} value @returns {boolean} */
function isPositions(value) {
  /** @type {Set<string>} */
  const ids = new Set();
  /** @type {Set<number>} */
  const indexes = new Set();
  return isList(value, tuple => {
    if (!isPosition(tuple) || ids.has(tuple[0]) || indexes.has(tuple[1])) {
      return false;
    }
    ids.add(tuple[0]);
    indexes.add(tuple[1]);
    return true;
  });
}

/** @param {WireRecord} value @param {ReadonlySet<string>} keys @returns {boolean} */
function isDeltaCollections(value, keys) {
  /** @param {string} key */
  const known = key => keys.has(key);
  const { upserts, deletes, positions } = value;
  return (
    optional(upserts, v => isMap(v, isTableRows, known)) &&
    optional(deletes, v => isMap(v, isKeys, known)) &&
    optional(positions, v => isMap(v, isPositions, known))
  );
}

/** @param {unknown} key @returns {key is string} */
export function isMetaKey(key) {
  return typeof key === 'string' && isMetaField(key);
}

/** @param {string} key @returns {boolean} */
export function isMetaField(key) {
  const dot = key.indexOf('.');
  if (dot <= 0) {
    return false;
  }
  const prefix = key.slice(0, dot);
  const field = key.slice(dot + 1);
  return (prefix === 'data' || prefix === 'state') && isSafeField(field) && !(prefix === 'state' && field === 'data');
}

/** @param {unknown} value @param {string} key @returns {boolean} */
function isMetaValue(value, key) {
  switch (key) {
    case 'state.prefs':
      return isWorkspacePrefs(value);
    case 'state.views':
      return isWorkspaceViews(value);
    case 'state.collapsed':
      return isBoolean(value);
    case 'data.prWatermarks':
      return isMap(value, isFiniteNumber);
    default:
      return true;
  }
}

/** @param {unknown} value @param {string} key @returns {boolean} */
function isMetaPatch(value, key) {
  return (
    key !== 'state.collapsed' &&
    isWireRecord(value) &&
    optional(value['set'], set => isWireRecord(set) && isMetaValue(set, key)) &&
    optional(value['unset'], key === 'data.prWatermarks' ? isKeys : isStrings)
  );
}
/** @param {unknown} value @returns {boolean} */
const isLiteFeeds = value =>
  isWireRecord(value) && isDeltaCollections(value, feedKeys) && optional(value['counts'], counts => isMap(counts, isCount, k => countKeys.has(k)));

/** @param {unknown} value @returns {value is WorkspaceDelta} */
export function isWorkspaceDelta(value) {
  return (
    isWireRecord(value) &&
    isDeltaCollections(value, tableKeys) &&
    optional(value['metaChanged'], v => isMap(v, isMetaValue, isMetaKey)) &&
    optional(value['metaPatched'], v => isMap(v, isMetaPatch, isMetaKey)) &&
    optional(value['metaDeleted'], v => isList(v, isMetaKey)) &&
    optional(value['liteFeeds'], isLiteFeeds)
  );
}

/** @param {unknown} raw @returns {WorkspaceDelta[]} */
export function parseSyncDeltas(raw) {
  if (!Array.isArray(raw) || !raw.every(isWorkspaceDelta)) {
    throw new Error('Invalid workspace deltas.');
  }
  return raw;
}

/** @param {unknown} value @returns {WorkspaceState | null | undefined} */
function optionalWorkspaceState(value) {
  if (value === null || value === undefined || isWorkspaceState(value)) {
    return value;
  }
  // Older imports could omit the comments table entirely. The server reads it
  // as empty; preserve that interpretation without accepting malformed rows.
  if (isWireRecord(value) && isWireRecord(value['data']) && !Object.hasOwn(value['data'], 'comments')) {
    const state = { ...value, data: { ...value['data'], comments: [] } };
    if (isWorkspaceState(state)) {
      return state;
    }
  }
  throw new Error('Invalid workspace response.');
}

/** @param {WireRecord} raw @param {boolean} [conflict] @returns {SyncResponse} */
export function buildSyncResponse(raw, conflict = false) {
  const { rev, since, deltas, droppedFiles, merged, noop } = raw;
  const state = optionalWorkspaceState(raw['state']);
  if (
    !isCount(rev) ||
    !optional(since, isCount) ||
    (droppedFiles !== undefined && !isStrings(droppedFiles)) ||
    !optional(merged, isBoolean) ||
    !optional(noop, isBoolean)
  ) {
    throw new Error('Invalid workspace response.');
  }
  return {
    rev,
    ...(isCount(since) ? { since } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(droppedFiles !== undefined ? { droppedFiles } : {}),
    ...(conflict ? { conflict: true } : {}),
    ...(deltas !== undefined ? { deltas: parseSyncDeltas(deltas) } : {}),
    ...(merged === true ? { merged: true } : {}),
    ...(noop === true ? { noop: true } : {}),
  };
}

/** @param {Response} response @param {string} message @returns {Promise<unknown>} */
export async function readJson(response, message) {
  try {
    return await response.json();
  } catch (cause) {
    throw new Error(message, { cause });
  }
}

/** @param {Response | null | undefined} response @returns {Promise<void>} */
export async function discardResponse(response) {
  // An aborted or errored stream has already stopped; keep the original outcome.
  await response?.body?.cancel().catch(() => undefined);
}

/** @param {Response} response @param {boolean} [isWrite] @returns {Promise<SyncResponse>} */
export async function decodeSyncResponse(response, isWrite = false) {
  const { ok, status } = response;
  const raw = await readJson(response, ok ? 'Invalid workspace response.' : `HTTP ${status}`);
  const conflict = isWrite && status === 409 && isWireRecord(raw) && raw['state'] !== undefined;
  if (!ok && !conflict) {
    const detail = isWireRecord(raw) ? raw['error'] : undefined;
    throw new Error(typeof detail === 'string' && detail.length > 0 ? `HTTP ${status}: ${detail}` : `HTTP ${status}`);
  }
  if (!isWireRecord(raw)) {
    throw new Error('Invalid workspace response.');
  }
  return buildSyncResponse(raw, conflict);
}

/** @param {Response} response @returns {Promise<BlobUpload>} */
export async function decodeBlobUploadResponse(response) {
  const message = response.ok ? 'Invalid attachment upload response.' : `Upload failed (HTTP ${response.status})`;
  const raw = await readJson(response, message);
  if (!isWireRecord(raw)) {
    throw new Error(message);
  }
  if (!response.ok) {
    throw new Error(typeof raw['error'] === 'string' && raw['error'].length > 0 ? raw['error'] : message);
  }
  const { blobId, sizeBytes, mime, url, name } = raw;
  if (!isSafeKey(blobId) || !isCount(sizeBytes) || typeof mime !== 'string' || typeof url !== 'string' || url.length === 0 || !optional(name, isText)) {
    throw new Error(message);
  }
  return { blobId, sizeBytes, mime, url, ...(typeof name === 'string' ? { name } : {}) };
}

/** @param {unknown} raw @param {readonly string[]} [stripKeys] @returns {Array<WireRecord & { id: string; at?: number | null }>} */
export function sanitizeFeedRows(raw, stripKeys = []) {
  if (!Array.isArray(raw) || !raw.every(isFeedRow)) {
    throw new Error('Invalid feed response.');
  }
  return raw.map(row => {
    const copy = { ...row };
    for (const key of stripKeys) {
      delete copy[key];
    }
    if (typeof copy['agent'] !== 'string' || copy['agent'].length === 0) {
      delete copy['agent'];
    }
    return copy;
  });
}
