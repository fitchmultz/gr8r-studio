import { LABELS, TEAMS_SEED } from '../constants.js';
import { DomainError, UNSAFE_OBJECT_IDS, isPlainObject, hasText, rowsOf } from './base.js';
/** @import { WorkspaceTask, WorkspaceComment, WorkspaceActivity, WorkspaceData, WorkspaceState, FieldPatch, ListPatch, TaskPatch, WorkspacePatch } from '../../../types/fork-domain.js' */

/* ---------- atomic field-level workspace diff & merge ---------- */
export const KEYED_DATA_LISTS = /** @type {const} */ (['teams', 'labels', 'workspaces', 'files', 'docs', 'notifs', 'events', 'savedViews']);
export const KNOWN_DATA_KEYS = new Set([
  'ws',
  'notifPrefs',
  'me',
  'recentSearches',
  'projOrder',
  'projects',
  'members',
  'tasks',
  'comments',
  'activity',
  'prWatermarks',
  'activityTotal',
  'notifTotal',
  'unreadInboxCount',
  ...KEYED_DATA_LISTS,
]);

/** @param {unknown} a @param {unknown} b */
export function deepEqual(a, b) {
  if (Object.is(a, b)) {
    return true;
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) {
    return false;
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) {
    return false;
  }
  for (const k of ka) {
    if (!Object.hasOwn(b, k) || !deepEqual(a[k], b[k])) {
      return false;
    }
  }
  return true;
}

/** @param {unknown} baseObj @param {unknown} nextObj */
function diffObjectMap(baseObj, nextObj) {
  const b = isPlainObject(baseObj) ? baseObj : {};
  const n = isPlainObject(nextObj) ? nextObj : {};
  return diffPlainFields(b, n, new Set(), false);
}

/** @template {Record<string,unknown>} Obj @param {Obj} targetObj @param {FieldPatch} diff @returns {Obj} */
export function applyObjectMap(targetObj, diff) {
  if (!isPlainObject(diff)) {
    throw new DomainError('Invalid map patch', 400);
  }
  /** @type {Record<string,unknown>} */
  const out = targetObj;
  if (Array.isArray(diff.deleted)) {
    for (const k of diff.deleted) {
      if (typeof k === 'string' && !UNSAFE_OBJECT_IDS.has(k)) {
        delete out[k];
      }
    }
  }
  if (isPlainObject(diff.set)) {
    for (const [k, v] of Object.entries(diff.set)) {
      if (!UNSAFE_OBJECT_IDS.has(k)) {
        out[k] = structuredClone(v);
      }
    }
  }
  return targetObj;
}

/** @param {object} baseItem @param {object} nextItem @param {Set<string>} skip */
function diffPlainFields(baseItem, nextItem, skip = new Set(), skipId = true) {
  if (!isPlainObject(baseItem) || !isPlainObject(nextItem)) {
    throw new DomainError('Invalid record');
  }
  /** @type {Record<string,unknown>} */
  const set = {};
  const ignored = new Set([...UNSAFE_OBJECT_IDS, ...skip]);
  if (skipId) {
    ignored.add('id');
  }
  const deleted = Object.keys(baseItem).filter(k => !ignored.has(k) && (!Object.hasOwn(nextItem, k) || nextItem[k] === undefined));
  for (const k of Object.keys(nextItem)) {
    if (ignored.has(k) || nextItem[k] === undefined) {
      continue;
    }
    if (!Object.hasOwn(baseItem, k) || !deepEqual(baseItem[k], nextItem[k])) {
      set[k] = structuredClone(nextItem[k]);
    }
  }
  return Object.keys(set).length > 0 || deleted.length > 0 ? { set, deleted } : null;
}

/** @param {Record<string,unknown>} target @param {FieldPatch} fields */
function deleteFields(target, fields) {
  if (!Array.isArray(fields.deleted)) {
    return;
  }
  for (const key of fields.deleted) {
    if (typeof key === 'string' && key !== 'id' && !UNSAFE_OBJECT_IDS.has(key)) {
      delete target[key];
    }
  }
}

/** @param {object} targetItem @param {FieldPatch|null} fieldDiff @param {{monotonicKeys?:string[]}} options */
export function applyPlainFields(targetItem, fieldDiff, { monotonicKeys = [] } = {}) {
  if (!isPlainObject(targetItem)) {
    throw new DomainError('Invalid record');
  }
  if (!fieldDiff) {
    return;
  }
  if (!isPlainObject(fieldDiff)) {
    throw new DomainError('Invalid field patch', 400);
  }
  const monotonic = new Set(monotonicKeys);
  deleteFields(targetItem, fieldDiff);
  if (isPlainObject(fieldDiff.set)) {
    for (const [k, v] of Object.entries(fieldDiff.set)) {
      if (k === 'id' || UNSAFE_OBJECT_IDS.has(k)) {
        continue;
      }
      if (monotonic.has(k) && typeof v === 'number' && typeof targetItem[k] === 'number') {
        targetItem[k] = Math.max(targetItem[k], v);
      } else {
        targetItem[k] = structuredClone(v);
      }
    }
  }
}

/** @template {{id?: string}} Row, Update @param {Row[]|undefined} baseArr @param {Row[]|undefined} nextArr @param {(a: Row,b: Row)=>Update|null} diffItem @returns {ListPatch<Row,Update>|null} */
function diffKeyedList(baseArr, nextArr, diffItem) {
  /** @param {Row | null | undefined} row @returns {row is Row & {id:string}} */
  function hasId(row) {
    return row !== null && row !== undefined && hasText(row.id);
  }
  const bArr = Array.isArray(baseArr) ? baseArr.filter(hasId) : [];
  const nArr = Array.isArray(nextArr) ? nextArr.filter(hasId) : [];
  const baseById = new Map(bArr.map(x => [x.id, x]));
  const nextById = new Map(nArr.map(x => [x.id, x]));
  const deleted = [...baseById.keys()].filter(id => !nextById.has(id));
  const created = [];
  /** @type {Record<string,Update>} */
  const updated = {};
  for (const item of nArr) {
    if (UNSAFE_OBJECT_IDS.has(item.id)) {
      continue;
    }
    const prev = baseById.get(item.id);
    if (!prev) {
      created.push(structuredClone(item));
    } else {
      const d = diffItem(prev, item);
      if (d !== null) {
        updated[item.id] = d;
      }
    }
  }
  const defaultOrder = [...bArr.filter(x => nextById.has(x.id)).map(x => x.id), ...created.map(x => x.id)];
  const actualOrder = nArr.map(x => x.id);
  const order = defaultOrder.join('\0') !== actualOrder.join('\0') ? actualOrder : null;
  /** @type {ListPatch<Row,Update>} */
  const changes = {};
  if (deleted.length > 0) {
    changes.deleted = deleted;
  }
  if (created.length > 0) {
    changes.created = created;
  }
  if (Object.keys(updated).length > 0) {
    changes.updated = updated;
  }
  if (order) {
    changes.order = order;
  }
  return Object.keys(changes).length === 0 ? null : changes;
}

/** @template {{id?:string}} Row @param {Row[]} list @param {string[]} orderIds @returns {Row[]} */
export function reorderByIds(list, orderIds) {
  if (!Array.isArray(orderIds) || orderIds.length === 0) {
    return list;
  }
  const byId = new Map(list.map(item => [item.id, item]));
  const seen = new Set();
  const out = [];
  for (const id of orderIds) {
    if (seen.has(id)) {
      continue;
    }
    const item = byId.get(id);
    if (item) {
      out.push(item);
      seen.add(id);
    }
  }
  for (const item of list) {
    if (!seen.has(item.id)) {
      out.push(item);
    }
  }
  return out;
}

/** @template {{id?:string}} Row @param {Row[]} targetArr @param {ListPatch<Row>|null} diff @param {{filterCreated?:(row:Row)=>boolean,onAdjust?:()=>void}} options @returns {Row[]} */
export function applyGenericKeyedList(targetArr, diff, { filterCreated, onAdjust } = {}) {
  let list = Array.isArray(targetArr) ? targetArr : [];
  if (!diff) {
    return list;
  }
  const changes = diff;
  if (!isPlainObject(diff)) {
    throw new DomainError('Invalid list patch', 400);
  }
  if (Array.isArray(diff.deleted) && diff.deleted.length > 0) {
    const rm = new Set(diff.deleted);
    list = list.filter(x => !hasText(x.id) || !rm.has(x.id));
  }
  if (isPlainObject(diff.updated)) {
    const byId = new Map(list.map(x => [x.id, x]));
    for (const [id, itemDiff] of Object.entries(diff.updated)) {
      if (UNSAFE_OBJECT_IDS.has(id)) {
        continue;
      }
      const cur = byId.get(id);
      if (cur) {
        applyPlainFields(cur, itemDiff);
      } else {
        onAdjust?.();
      }
    }
  }
  insertRows();
  if (Array.isArray(diff.order)) {
    list = reorderByIds(list, diff.order);
  }
  return list;
  function insertRows() {
    if (Array.isArray(changes.created)) {
      const existing = new Set(list.map(x => x.id));
      for (const raw of changes.created) {
        if (!isPlainObject(raw) || typeof raw.id !== 'string' || raw.id === '' || UNSAFE_OBJECT_IDS.has(raw.id) || existing.has(raw.id)) {
          continue;
        }
        if (filterCreated && !filterCreated(raw)) {
          onAdjust?.();
          continue;
        }
        list.push(structuredClone(raw));
        existing.add(raw.id);
      }
    }
  }
}

const SKIP_SUBTASKS = new Set(['subtasks']);
const SKIP_REACTIONS = new Set(['re']);

/** @param {WorkspaceTask} baseTask @param {WorkspaceTask} nextTask */
function diffTaskItem(baseTask, nextTask) {
  const fields = diffPlainFields(baseTask, nextTask, SKIP_SUBTASKS);
  const subtasks = diffKeyedList(baseTask.subtasks, nextTask.subtasks, diffPlainFields);
  if (!fields && !subtasks) {
    return null;
  }
  // Keep the full field replacements for older peers. Newer peers can merge concurrent edits.
  /** @type {TaskPatch} */
  const patch = { ...(fields ? { fields } : {}), ...(subtasks ? { subtasks } : {}) };
  for (const key of /** @type {const} */ (['labels', 'deps'])) {
    if (Array.isArray(fields?.set[key])) {
      patch.base ??= {};
      patch.base[key] = [...rowsOf(baseTask[key])];
    }
  }
  if (Array.isArray(fields?.set['attachments'])) {
    const before = rowsOf(baseTask.attachments);
    const after = nextTask.attachments;
    if ([...before, ...after].every(a => hasText(a.id) && !UNSAFE_OBJECT_IDS.has(a.id))) {
      const changes = diffKeyedList(before, after, diffPlainFields);
      if (changes) {
        patch.attachments = changes;
      }
    }
  }
  return patch;
}

/** @param {WorkspaceComment} baseComment @param {WorkspaceComment} nextComment */
function diffCommentItem(baseComment, nextComment) {
  const fields = diffPlainFields(baseComment, nextComment, SKIP_REACTIONS);
  const re = diffObjectMap(baseComment.re, nextComment.re);
  if (!fields && !re) {
    return null;
  }
  return { ...(fields ? { fields } : {}), ...(re ? { re } : {}) };
}

/** @param {Partial<WorkspaceState>|null|undefined} baseState @param {Partial<WorkspaceState>|null|undefined} nextState @returns {WorkspacePatch} */
export function diffWorkspacePatch(baseState, nextState) {
  const b = baseState ?? {};
  const n = nextState ?? {};
  /** @type {Partial<WorkspaceData>} */
  const bd = b.data || {};
  /** @type {Partial<WorkspaceData>} */
  const nd = n.data || {};
  /** @type {WorkspacePatch} */
  const patch = {};

  const projects = diffKeyedList(bd.projects, nd.projects, diffPlainFields);
  if (projects) {
    patch.projects = projects;
  }
  const members = diffKeyedList(bd.members, nd.members, diffPlainFields);
  if (members) {
    patch.members = members;
  }
  const tasks = diffKeyedList(bd.tasks, nd.tasks, diffTaskItem);
  if (tasks) {
    patch.tasks = tasks;
  }
  const comments = diffKeyedList(bd.comments, nd.comments, diffCommentItem);
  if (comments) {
    patch.comments = comments;
  }

  diffCollections();

  diffActivity();

  diffOrder();

  diffMetadata();

  diffExtraData();

  const prefs = diffObjectMap(b.prefs, n.prefs);
  if (prefs) {
    patch.prefs = prefs;
  }
  const views = diffObjectMap(b.views, n.views);
  if (views) {
    patch.views = views;
  }
  if (Boolean(b.collapsed) !== Boolean(n.collapsed)) {
    patch.collapsed = Boolean(n.collapsed);
  }

  return patch;
  function diffExtraData() {
    /** @type {Record<string,unknown>} */
    const extraData = {};
    for (const k of Object.keys(nd)) {
      if (KNOWN_DATA_KEYS.has(k) || UNSAFE_OBJECT_IDS.has(k)) {
        continue;
      }
      if (!deepEqual(bd[k], nd[k])) {
        extraData[k] = structuredClone(nd[k]);
      }
    }
    if (Object.keys(extraData).length > 0) {
      patch.extraData = extraData;
    }
  }

  function diffMetadata() {
    const ws = diffObjectMap(bd.ws, nd.ws);
    if (ws) {
      patch.ws = ws;
    }
    const notifPrefs = diffObjectMap(bd.notifPrefs, nd.notifPrefs);
    if (notifPrefs) {
      patch.notifPrefs = notifPrefs;
    }
    if (!deepEqual(bd.me, nd.me) && nd.me !== undefined) {
      patch.me = nd.me;
    }
    if (!deepEqual(bd.recentSearches, nd.recentSearches) && nd.recentSearches !== undefined) {
      patch.recentSearches = structuredClone(nd.recentSearches);
    }
  }

  function diffOrder() {
    const nextProjIds = new Set((nd.projects || []).map(p => p.id));
    const createdProjIds = (projects?.created || []).map(p => p.id);
    const expectedProjOrder = [...createdProjIds, ...(bd.projOrder || []).filter(id => nextProjIds.has(id) && !createdProjIds.includes(id))];
    const actualProjOrder = (nd.projOrder || []).filter(id => nextProjIds.has(id));
    if (expectedProjOrder.join('\0') !== actualProjOrder.join('\0')) {
      patch.projOrder = [...actualProjOrder];
    }
  }

  /** @param {(WorkspaceActivity|null|undefined)[]} rows */
  function activityRows(rows) {
    return rows.filter(a => a !== null && a !== undefined).filter(a => typeof a.id === 'string' && a.id !== '');
  }

  function diffActivity() {
    const rawBaseAct = Array.isArray(bd.activity) ? bd.activity : [];
    const rawNextAct = Array.isArray(nd.activity) ? nd.activity : [];
    if (rawBaseAct.length > 0 && rawNextAct.length === 0) {
      patch.activityCleared = true;
    } else {
      const seenAct = new Set(activityRows(rawBaseAct).map(a => a.id));
      const added = activityRows(rawNextAct)
        .filter(a => !seenAct.has(a.id))
        .map(a => structuredClone(a));
      if (added.length > 0) {
        patch.activityAdded = added;
      }
    }
  }

  function diffCollections() {
    for (const key of KEYED_DATA_LISTS) {
      const baseList = collection(bd, key);
      const nextList = collection(nd, key);
      const listDiff = diffKeyedList(baseList, nextList, diffPlainFields);
      if (listDiff) {
        Object.assign(patch, { [key]: listDiff });
      }
    }
  }

  /** @param {Partial<WorkspaceData>} workspace @param {typeof KEYED_DATA_LISTS[number]} key */
  function collection(workspace, key) {
    if (key === 'labels') {
      return workspace.labels ?? [...LABELS];
    }
    if (key === 'teams') {
      return workspace.teams ?? [...TEAMS_SEED];
    }
    return workspace[key] ?? [];
  }
}

/** @param {unknown} patch */
export function isWorkspacePatchEmpty(patch) {
  return !isPlainObject(patch) || Object.keys(patch).length === 0;
}
