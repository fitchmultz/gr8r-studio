import { PCOLORS, PR, PSTAT, ST, VIEW_FILTER_FIELD_KEYS, VIEW_GROUP_LABELS, VIEW_MODES, VIEW_SORT_LABELS } from '../src/core/constants.js';
import { RECUR_DAYS, UNSAFE_OBJECT_IDS, isPlainObject } from '../src/core/domain/base.js';
import { isTaskPrUrl } from '../src/core/domain/links.js';
import { FEED_COUNTERS, WORKSPACE_TABLES } from './sqlite-deltas.js';

/**
 * @import { WorkspaceState } from '../types/fork-domain.js';
 */

/**
 * @typedef {Record<string, unknown>} PlainRecord
 * @typedef {{ s?: readonly string[]; ns?: readonly string[]; b?: readonly string[]; n?: readonly string[]; nn?: readonly string[]; sa?: readonly string[] }} RowSchema
 */

const SAFE_KEY_RE = /^[A-Za-z0-9_-]{1,32}$/;
const VIEW_FILTER_FIELDS = new Set(VIEW_FILTER_FIELD_KEYS);
const VIEW_MODE_SET = new Set(VIEW_MODES);

/** @param {unknown} value @returns {value is PlainRecord} */
const isStrictObj = value =>
  isPlainObject(value) && Object.getPrototypeOf(value) === Object.prototype && !Object.keys(value).some(k => UNSAFE_OBJECT_IDS.has(k));
/** @param {unknown} value @returns {value is string} */
const isSafeStr = value => typeof value === 'string' && value.trim() !== '' && !UNSAFE_OBJECT_IDS.has(value);
/** @param {unknown} value @returns {value is string} */
export const isValidTaskKey = value => typeof value === 'string' && SAFE_KEY_RE.test(value);
/** @param {unknown} value @returns {value is string[]} */
const isStrArr = value => Array.isArray(value) && value.every(item => typeof item === 'string');
/** @param {unknown} value @param {Record<string, unknown>} table @returns {boolean} */
const isOptEnum = (value, table) => value === undefined || (typeof value === 'string' && Object.hasOwn(table, value));
/** @param {unknown} obj @param {(value: unknown) => boolean} check @returns {boolean} */
const isOptMap = (obj, check) => obj === undefined || (isStrictObj(obj) && Object.values(obj).every(check));

/** @param {PlainRecord} row @param {RowSchema} spec @returns {boolean} */
function matchesSchema(row, spec) {
  const okS = !spec.s || spec.s.every(k => row[k] === undefined || typeof row[k] === 'string');
  const okNS = !spec.ns || spec.ns.every(k => row[k] === undefined || row[k] === null || typeof row[k] === 'string');
  const okB = !spec.b || spec.b.every(k => row[k] === undefined || typeof row[k] === 'boolean');
  const okN = !spec.n || spec.n.every(k => row[k] === undefined || (typeof row[k] === 'number' && Number.isFinite(row[k])));
  const okNN = !spec.nn || spec.nn.every(k => row[k] === undefined || row[k] === null || (typeof row[k] === 'number' && Number.isFinite(row[k])));
  const okSA = !spec.sa || spec.sa.every(k => row[k] === undefined || isStrArr(row[k]));
  return okS && okNS && okB && okN && okNN && okSA;
}

/** @param {PlainRecord} sub @returns {boolean} */
const isValidSubtaskFields = sub => matchesSchema(sub, { s: ['title', 'note'], ns: ['assignee', 'due'], b: ['done'] });
/** @param {unknown} ms @returns {boolean} */
const isValidMilestone = ms => isStrictObj(ms) && matchesSchema(ms, { s: ['name', 'date'] });
/** @param {PlainRecord} att @returns {boolean} */
const isValidAttachmentFields = att => matchesSchema(att, { s: ['id', 'name', 'blobId', 'url', 'mime', 'dataUrl'], n: ['sizeBytes'] });
/** @param {unknown} att @returns {att is PlainRecord} */
export const isValidAttachment = att => isStrictObj(att) && isValidAttachmentFields(att);
/** @param {unknown} v @returns {boolean} */
const isOptNullPrTime = v => v === undefined || v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
/** @param {unknown} pr @returns {boolean} */
const isValidPr = pr =>
  isStrictObj(pr) &&
  typeof pr['repo'] === 'string' &&
  pr['repo'].trim() !== '' &&
  typeof pr['number'] === 'number' &&
  Number.isInteger(pr['number']) &&
  pr['number'] > 0 &&
  isTaskPrUrl(pr['url']) &&
  matchesSchema(pr, { s: ['title', 'state', 'headRef', 'source'], b: ['draft', 'merged', 'mergedAtExact', 'closing'], n: ['linkedSeq', 'mergedSeq'] }) &&
  isOptNullPrTime(pr['createdAt']) &&
  isOptNullPrTime(pr['observedOpenAt']) &&
  isOptNullPrTime(pr['mergedAt']) &&
  isOptNullPrTime(pr['updatedAt']);
/** @param {unknown} v @returns {boolean} */
const isValidRecur = v =>
  v === undefined || v === null || v === '' || v === 'Does not repeat' || v === 'none' || (typeof v === 'string' && Object.hasOwn(RECUR_DAYS, v));
/** @param {unknown} f @returns {boolean} */
const isValidFilter = f =>
  isStrictObj(f) && typeof f['f'] === 'string' && VIEW_FILTER_FIELDS.has(f['f']) && (f['op'] === 'is' || f['op'] === 'not') && isStrArr(f['v']);

/** @param {PlainRecord} row @returns {boolean} */
const isValidTaskLists = row =>
  (row['subtasks'] === undefined || isValidKeyedRows(row['subtasks'], isValidSubtaskFields)) &&
  (row['attachments'] === undefined || (Array.isArray(row['attachments']) && row['attachments'].every(isValidAttachment))) &&
  (row['prs'] === undefined || (Array.isArray(row['prs']) && row['prs'].every(isValidPr))) &&
  (row['receipt'] === undefined || row['receipt'] === null || isStrictObj(row['receipt'])) &&
  isValidRecur(row['recur']) &&
  matchesSchema(row, {
    sa: ['labels', 'deps'],
    b: ['archived', 'fav'],
    ns: ['assignee', 'due', 'start', 'parent', 'discoveredFrom', 'estimate', 'claimedBy', 'claimStatus', 'claimedSessionId'],
  });

/** @param {PlainRecord} row @returns {boolean} */
function isValidTaskFields(row) {
  if (row['key'] !== undefined && !isValidTaskKey(row['key'])) {
    return false;
  }
  if (row['project'] !== undefined && !isSafeStr(row['project'])) {
    return false;
  }
  return (
    isOptEnum(row['status'], ST) &&
    (row['priority'] === null || isOptEnum(row['priority'], PR)) &&
    matchesSchema(row, {
      s: ['title', 'desc', 'descMd', 'prevStatus', 'lastAgent'],
      n: ['created', 'updated', 'order'],
      nn: ['completedAt', 'canceledAt', 'archivedAt', 'claimedAt', 'claimExpiresAt'],
    }) &&
    isValidTaskLists(row)
  );
}

/** @param {PlainRecord} row @returns {boolean} */
const isValidTaskRow = row => typeof row['title'] === 'string' && isValidTaskFields(row);

/** @param {unknown} sort @returns {boolean} */
const isValidSort = sort =>
  sort === undefined ||
  (isStrictObj(sort) &&
    typeof sort['f'] === 'string' &&
    Object.hasOwn(VIEW_SORT_LABELS, sort['f']) &&
    (sort['dir'] === undefined || sort['dir'] === 1 || sort['dir'] === -1));

/** @param {PlainRecord} view @returns {boolean} */
const isValidViewCols = view =>
  (view['hidden'] === undefined || (Array.isArray(view['hidden']) && view['hidden'].every(c => typeof c === 'string' && SAFE_KEY_RE.test(c)))) &&
  isOptMap(view['colW'], w => typeof w === 'number' && Number.isFinite(w) && w > 0) &&
  (view['colW'] === undefined || (isStrictObj(view['colW']) && Object.keys(view['colW']).every(k => SAFE_KEY_RE.test(k))));

/** @param {unknown} view @returns {boolean} */
function isValidViewConfig(view) {
  if (!isStrictObj(view) || (view['filters'] !== undefined && (!Array.isArray(view['filters']) || !view['filters'].every(isValidFilter)))) {
    return false;
  }
  return (
    isValidSort(view['sort']) &&
    isOptEnum(view['group'], VIEW_GROUP_LABELS) &&
    matchesSchema(view, { s: ['q'], b: ['showDone', '_projHidden'] }) &&
    isValidViewCols(view) &&
    (view['mode'] === undefined || (typeof view['mode'] === 'string' && VIEW_MODE_SET.has(view['mode'])))
  );
}

/** @type {Readonly<Record<string, (row: PlainRecord) => boolean>>} */
const ROW_VALIDATORS = {
  tasks: isValidTaskRow,
  projects: r =>
    matchesSchema(r, {
      s: ['key', 'name', 'icon', 'team', 'desc'],
      ns: ['lead', 'due', 'start'],
      b: ['fav', 'archived', 'private'],
      n: ['seq', 'last', 'created', 'updated'],
      nn: ['archivedAt'],
      sa: ['members'],
    }) &&
    isOptEnum(r['status'], PSTAT) &&
    isOptEnum(r['color'], PCOLORS) &&
    (r['milestones'] === undefined || (Array.isArray(r['milestones']) && r['milestones'].every(isValidMilestone))),
  members: r => matchesSchema(r, { s: ['name', 'email', 'role', 'team', 'title', 'c', 'status', 'tz'], nn: ['last'] }),
  teams: r => matchesSchema(r, { s: ['name', 'icon', 'c', 'desc'], sa: ['members'] }),
  labels: r => matchesSchema(r, { s: ['name', 'c'] }),
  comments: r =>
    matchesSchema(r, { s: ['task', 'text'], ns: ['by', 'agent'], b: ['needsOwner'], n: ['at', 'updated', 'editedAt'] }) && isOptMap(r['re'], isStrArr),
  docs: r => matchesSchema(r, { s: ['title', 'slug', 'body', 'by', 'updatedBy', 'agent'], ns: ['project'], b: ['pinned'], n: ['created', 'updated'] }),
  files: r =>
    matchesSchema(r, { s: ['name', 'type', 'size', 'blobId', 'mime', 'url', 'dataUrl', 'by', 'agent'], ns: ['project', 'task'], n: ['sizeBytes', 'at'] }),
  activity: r => matchesSchema(r, { s: ['verb', 'extra'], ns: ['by', 'agent', 'task', 'project'], nn: ['at'] }),
  notifs: r => matchesSchema(r, { s: ['type', 'text', 'snippet'], ns: ['by', 'agent', 'task', 'project'], b: ['read'], nn: ['at'] }),
  events: r => matchesSchema(r, { s: ['title', 'date', 'time'], ns: ['project'] }),
  savedViews: r =>
    matchesSchema(r, { s: ['name'], ns: ['project'] }) && (r['filters'] === undefined || (Array.isArray(r['filters']) && r['filters'].every(isValidFilter))),
  workspaces: r => matchesSchema(r, { s: ['name', 'url', 'c', 'plan'], b: ['brand'] }),
};

const SYNC_ROW_COLLECTIONS = [...WORKSPACE_TABLES, 'members', 'teams', 'labels', 'events', 'savedViews', 'workspaces'];
const PREFS_SCHEMA = {
  s: ['theme', 'accent', 'side', 'density', 'dateFmt', 'lang', 'tz', 'motion', 'home', 'openTasks', 'name', 'title'],
  b: ['hidePersonal'],
  sa: ['hiddenProjects'],
};
const WS_SCHEMA = { s: ['id', 'name', 'url', 'c', 'plan'], b: ['brand'] };

/** @param {unknown} rows @param {(row: PlainRecord) => boolean} validate @returns {boolean} */
function isValidKeyedRows(rows, validate) {
  if (!Array.isArray(rows)) {
    return false;
  }
  /** @type {Set<string>} */
  const seen = new Set();
  for (const row of rows) {
    if (!isStrictObj(row) || !isSafeStr(row['id']) || seen.has(row['id']) || !validate(row)) {
      return false;
    }
    seen.add(row['id']);
  }
  return true;
}

/** @param {unknown} patch @param {(set: PlainRecord) => boolean} validate @param {string} [required] @returns {boolean} */
function isValidFieldPatch(patch, validate, required) {
  if (!isStrictObj(patch)) {
    return patch === undefined;
  }
  const set = patch['set'];
  const deleted = patch['deleted'];
  if (set !== undefined && (!isStrictObj(set) || !validate(set))) {
    return false;
  }
  if (deleted !== undefined && !isStrArr(deleted)) {
    return false;
  }
  return required === undefined || deleted?.includes(required) !== true || (set !== undefined && Object.hasOwn(set, required));
}

/** @param {unknown} patch @param {(row: PlainRecord) => boolean} validate @param {(update: unknown) => boolean} [updated] @returns {boolean} */
function isValidListPatch(patch, validate, updated = item => isValidFieldPatch(item, validate)) {
  return (
    patch === undefined ||
    (isStrictObj(patch) &&
      (patch['created'] === undefined || isValidKeyedRows(patch['created'], validate)) &&
      (patch['order'] === undefined || isStrArr(patch['order'])) &&
      (patch['deleted'] === undefined || isStrArr(patch['deleted'])) &&
      isOptMap(patch['updated'], updated))
  );
}

/** @param {unknown} update @returns {boolean} */
function isValidTaskUpdate(update) {
  return (
    isStrictObj(update) &&
    isValidFieldPatch(update['fields'], isValidTaskFields, 'title') &&
    isValidListPatch(update['subtasks'], isValidSubtaskFields) &&
    isValidListPatch(update['attachments'], isValidAttachmentFields) &&
    (update['base'] === undefined || (isStrictObj(update['base']) && matchesSchema(update['base'], { sa: ['labels', 'deps'] })))
  );
}

/** @param {unknown} update @param {(set: PlainRecord) => boolean} validate @returns {boolean} */
function isValidCommentUpdate(update, validate) {
  return isStrictObj(update) && isValidFieldPatch(update['fields'], validate) && isValidFieldPatch(update['re'], set => Object.values(set).every(isStrArr));
}

/** @param {PlainRecord} patch @returns {boolean} */
export function isValidWorkspacePatch(patch) {
  if (
    !isValidFieldPatch(patch['prefs'], isValidSyncPrefs) ||
    !isValidFieldPatch(patch['views'], isValidSyncViews) ||
    !isValidFieldPatch(patch['ws'], set => matchesSchema(set, WS_SCHEMA)) ||
    !isValidFieldPatch(patch['notifPrefs'], set => Object.values(set).every(value => typeof value === 'boolean')) ||
    !matchesSchema(patch, { b: ['collapsed', 'activityCleared'] }) ||
    !isValidSyncObjectsAndScalars({ me: patch['me'], projOrder: patch['projOrder'], recentSearches: patch['recentSearches'] })
  ) {
    return false;
  }
  return Object.entries(ROW_VALIDATORS).every(([table, validate]) => {
    if (table === 'activity') {
      return patch['activityAdded'] === undefined || isValidKeyedRows(patch['activityAdded'], validate);
    }
    if (table === 'tasks') {
      return isValidListPatch(patch[table], validate, isValidTaskUpdate);
    }
    if (table === 'comments') {
      return isValidListPatch(patch[table], validate, update => isValidCommentUpdate(update, validate));
    }
    return isValidListPatch(patch[table], validate);
  });
}

/** @param {unknown} prefs @returns {boolean} */
function isValidSyncPrefs(prefs) {
  if (prefs === undefined) {
    return true;
  }
  if (!isStrictObj(prefs)) {
    return false;
  }
  const ws = prefs['weekStart'];
  return (ws === undefined || (typeof ws === 'number' && Number.isInteger(ws) && ws >= 0 && ws <= 6)) && matchesSchema(prefs, PREFS_SCHEMA);
}

/** @param {unknown} views @returns {boolean} */
const isValidSyncViews = views =>
  views === undefined ||
  (isStrictObj(views) &&
    Object.entries(views).every(([k, v]) => (k === 'sidebar' ? isStrictObj(v) && matchesSchema(v, { b: ['idleOpen'] }) : isValidViewConfig(v))));

/** @param {PlainRecord} data @returns {boolean} */
function isValidSyncObjectsAndScalars(data) {
  const validOrder = data['projOrder'] === undefined || (Array.isArray(data['projOrder']) && data['projOrder'].every(isSafeStr));
  const validWs = data['ws'] === undefined || (isStrictObj(data['ws']) && matchesSchema(data['ws'], WS_SCHEMA));
  const validCounters = FEED_COUNTERS.every(f => data[f] === undefined || (typeof data[f] === 'number' && Number.isSafeInteger(data[f]) && data[f] >= 0));
  return (
    validOrder &&
    (data['recentSearches'] === undefined || isStrArr(data['recentSearches'])) &&
    (data['me'] === undefined || isSafeStr(data['me'])) &&
    validWs &&
    isOptMap(data['notifPrefs'], v => typeof v === 'boolean') &&
    isOptMap(data['prWatermarks'], v => typeof v === 'number' && Number.isFinite(v)) &&
    validCounters
  );
}

/**
 * Accepts sparse legacy snapshots (only `data.tasks` is required); present collections are strictly validated.
 * @param {unknown} state
 * @returns {state is WorkspaceState}
 */
export function isValidSyncState(state) {
  if (!isStrictObj(state) || !isStrictObj(state['data']) || !Array.isArray(state['data']['tasks'])) {
    return false;
  }
  for (const table of SYNC_ROW_COLLECTIONS) {
    const rows = state['data'][table];
    const validate = ROW_VALIDATORS[table];
    if (rows !== undefined && (validate === undefined || !isValidKeyedRows(rows, validate))) {
      return false;
    }
  }
  return (
    isValidSyncObjectsAndScalars(state['data']) &&
    isValidSyncPrefs(state['prefs']) &&
    isValidSyncViews(state['views']) &&
    matchesSchema(state, { b: ['collapsed'] })
  );
}
