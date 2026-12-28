/* ---------- store ---------- */
import { parse, todayDate } from './dates.js';
import { PCOLORS } from './constants.js';
import { seed } from '../data/seed.js';
import { clearReadFailure, readCache, writeCache } from './idb.js';
import {
  DEFAULT_PREFS,
  UNSAFE_OBJECT_IDS,
  applyWorkspacePatch,
  childrenOfTask,
  diffWorkspacePatch,
  ensureLabels,
  ensureTeams,
  isTaskOverdue,
  isWorkspacePatchEmpty,
  logActivity,
  scrubViewFilters,
} from './domain.js';

export let TODAY = todayDate();
export function refreshToday() {
  TODAY = todayDate(Date.now(), S.prefs.tz);
}
// Previous and Next move from the period on screen, even if midnight passed since render.
export const calendarDate = () => parse(S.ui.calDate) ?? TODAY;
const UI_KEY = 'gr8r.ui';
let localUI;
export { DEFAULT_PREFS };

const LOCAL_PREF_KEYS = new Set(['theme', 'accent', 'side', 'density', 'motion']);
const CACHE_READ_ERROR = 'Offline cache could not be read; the saved workspace was not overwritten.';

/** @param {unknown} prefs @returns {Record<string, unknown>} */
function pickLocalPrefs(prefs) {
  /** @type {Record<string, unknown>} */
  const out = {};
  if (!prefs || typeof prefs !== 'object') return out;
  for (const key of LOCAL_PREF_KEYS) {
    if (Object.hasOwn(prefs, key)) out[key] = prefs[key];
  }
  return out;
}

/** @param {{ prefs?: Record<string, unknown> } | null} blob */
function alignLocalPrefs(blob) {
  if (blob?.prefs && typeof blob.prefs === 'object') Object.assign(blob.prefs, pickLocalPrefs(S.prefs));
}

function syncLocalPrefsToBases() {
  alignLocalPrefs(syncedBase);
  alignLocalPrefs(editBase);
}

const cleanBlob = b => ({
  data: structuredClone(b.data),
  prefs: structuredClone(b.prefs || {}),
  views: structuredClone(b.views || {}),
  collapsed: !!b.collapsed,
});

function readLocal(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

/* rev is the sync server's revision for this workspace; 0 when never synced. */
let rev = 0;
export const getRev = () => rev;
let pendingSave = null;
export const getPendingSave = () => pendingSave;
let syncedBase = null;
export const getSyncedBase = () => syncedBase;
let editBase = null;
export const getEditBase = () => editBase;
const backfilledFeeds = new Set();
const backfilledRowIds = { activity: new Set(), notifs: new Set() };
const compareFeedRows = (a, b) => (b.at || 0) - (a.at || 0);

export const S = {
  data: null,
  prefs: {},
  views: {},
  ui: {
    fx: {},
    route: 'home',
    params: {},
    history: [],
    collapsed: false,
    mnav: false,
    expanded: { p1: true },
    drawer: null,
    drawerFull: false,
    drawerTab: 'comments',
    modals: [],
    pop: null,
    palette: null,
    loading: false,
    syncError: '',
    persistError: '',
    retryingSync: false,
    sel: new Set(),
    composer: null,
    editCell: null,
    openTasks: {},
    collapsedGroups: {},
    calDate: null,
    calMode: 'month',
    tlZoom: 'week',
    tlGroup: 'status',
    fileView: 'grid',
    projView: 'grid',
    homeTab: 'upcoming',
    inboxCat: 'all',
    inboxUnread: false,
    inboxSel: null,
    notifFilter: 'all',
    settings: 'appearance',
    searchQ: '',
    searchCat: 'all',
    myView: 'list',
    membersTab: 'members',
    collapsedCols: {},
    errors: {},
    drafts: {},
  },
};
hydrate(null);

export async function loadCache() {
  localUI = readLocal(UI_KEY);
  let saved;
  try {
    saved = await readCache();
  } catch {
    hydrate(null);
    rev = 0;
    syncedBase = null;
    pendingSave = null;
    editBase = structuredClone(blobNow(0));
    setPersistError(CACHE_READ_ERROR);
    return;
  }
  hydrate(saved);
  for (const kind of saved?.backfilledFeeds || []) backfilledFeeds.add(kind);
  if (saved && !localUI) saveViewState();
  setPersistError('');
  rev = saved?.rev || 0;
  syncedBase = saved?.base?.data ? cleanBlob(saved.base) : saved?.pending === false && rev > 0 ? cleanBlob(saved) : null;
  editBase = saved?.editBase?.data
    ? cleanBlob(saved.editBase)
    : saved?.base?.data
      ? cleanBlob(saved.base)
      : !saved || saved.pending === false
        ? structuredClone(blobNow(rev))
        : null;
  pendingSave = saved?.data && saved.pending !== false ? { rev, ...cleanBlob(saved) } : null;
  syncLocalPrefsToBases();
  alignLocalPrefs(pendingSave);
}

export function saveViewState() {
  localUI = { views: S.views, collapsed: S.ui.collapsed, prefs: pickLocalPrefs(S.prefs) };
  try {
    localStorage.setItem(UI_KEY, JSON.stringify(localUI));
  } catch {
    /* memory-only mode */
  }
}

/* hydrate: point S's persisted sections at a saved blob (or the seed when absent). */
export function hydrate(b) {
  pendingSave = null;
  backfilledFeeds.clear();
  backfilledRowIds.activity.clear();
  backfilledRowIds.notifs.clear();
  S.data = b?.data ? structuredClone(b.data) : seed();
  S.prefs = Object.assign({}, DEFAULT_PREFS, b?.prefs ? structuredClone(b.prefs) : {}, pickLocalPrefs(localUI?.prefs));
  S.views = localUI?.views ?? structuredClone(b?.views ?? {});
  S.ui.collapsed = localUI?.collapsed ?? !!b?.collapsed;
  if (b?.data && reconcileViews()) saveViewState();
  editBase = structuredClone(blobNow(b?.rev || 0));
}

function reconcileViews() {
  const labels = new Set(ensureLabels(S.data).map(l => l.id));
  const members = new Set((S.data.members || []).map(m => m.id));
  members.add('none');
  const projects = new Set((S.data.projects || []).map(p => p.id));
  let changed = scrubViewFilters(S.data.savedViews, S.views, 'labels', labels);
  if (scrubViewFilters(S.data.savedViews, S.views, 'assignee', members)) changed = true;
  if (scrubViewFilters(S.data.savedViews, S.views, 'project', projects)) changed = true;
  return changed;
}

export function setColdWorkspace() {
  Object.assign(S.data, { projects: [], tasks: [], projOrder: [] });
  editBase = structuredClone(blobNow(0));
}

/* The persisted blob: everything a device needs to boot, plus the last-synced rev. */
export function blobNow(r) {
  return { rev: r, data: S.data, prefs: S.prefs, views: syncedBase?.views ?? {}, collapsed: syncedBase?.collapsed ?? false };
}
let onPersistError = null;
export const setOnPersistError = fn => (onPersistError = fn);
function setPersistError(message) {
  if (S.ui.persistError === message) return;
  S.ui.persistError = message;
  onPersistError?.(message);
}
function persist() {
  writeCache({
    ...(pendingSave || syncedBase || blobNow(rev)),
    rev,
    pending: !!pendingSave,
    ...(backfilledFeeds.size ? { backfilledFeeds: [...backfilledFeeds] } : {}),
    ...(pendingSave && syncedBase ? { base: syncedBase } : {}),
    ...(pendingSave && !syncedBase && editBase ? { editBase } : {}),
  }).then(
    ok => {
      setPersistError(ok ? '' : S.ui.persistError === CACHE_READ_ERROR ? CACHE_READ_ERROR : 'Offline cache storage is unavailable.');
    },
    err => {
      setPersistError(err instanceof Error ? err.message : String(err));
      console.error('Failed to persist workspace cache:', err);
    },
  );
}
/* Only acknowledge the exact snapshot that was pushed. A newer save remains
   pending, and its contents must not be overwritten by an older response. */
export function stampRev(r, blob) {
  rev = r;
  if (blob?.data) {
    syncedBase = cleanBlob(blob);
    editBase = structuredClone(syncedBase);
    syncLocalPrefsToBases();
  }
  if (blob === pendingSave) pendingSave = null;
  persist();
}

export function adoptSyncedState(r, state) {
  clearReadFailure();
  hydrate(state);
  rev = r;
  syncedBase = state?.data ? cleanBlob(state) : null;
  editBase = syncedBase ? structuredClone(syncedBase) : structuredClone(blobNow(0));
  syncLocalPrefsToBases();
  persist();
}

export function clearSyncedBase() {
  editBase = syncedBase ? structuredClone(syncedBase) : editBase;
  rev = 0;
  syncedBase = null;
  persist();
}

function isValidDeltaRow(row) {
  return !!row && typeof row === 'object' && !Array.isArray(row) && typeof row.id === 'string' && row.id.length > 0;
}

function isValidDeltaPosition(entry) {
  return Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && typeof entry[1] === 'number' && Number.isInteger(entry[1]);
}

const WORKSPACE_TABLE_KEYS = new Set(['projects', 'tasks', 'comments', 'docs', 'files', 'activity', 'notifs']);
const STRUCTURED_DATA_KEYS = new Set([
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
  'activityTotal',
  'notifTotal',
  'unreadInboxCount',
]);
const FEED_COUNT_KEYS = new Set(['activityTotal', 'notifTotal', 'unreadInboxCount']);

function isSafeDeltaKey(key) {
  return typeof key === 'string' && key.length > 0 && !UNSAFE_OBJECT_IDS.has(key);
}

function isValidWatermarkMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const [k, v] of Object.entries(value)) {
    if (!isSafeDeltaKey(k) || typeof v !== 'number' || !Number.isFinite(v)) return false;
  }
  return true;
}

function isStructuredDataMetaKey(key) {
  if (typeof key !== 'string' || !key.startsWith('data.')) return false;
  const field = key.slice(5);
  return STRUCTURED_DATA_KEYS.has(field) || WORKSPACE_TABLE_KEYS.has(field);
}

function resolveDeltaMetaTarget(next, key) {
  if (typeof key !== 'string') return null;
  if (key === 'data') return null;
  if (key.startsWith('data.')) {
    const field = key.slice(5);
    if (!isSafeDeltaKey(field) || WORKSPACE_TABLE_KEYS.has(field) || STRUCTURED_DATA_KEYS.has(field)) return null;
    return { target: next.data, field };
  }
  if (key.startsWith('state.')) {
    const field = key.slice(6);
    return isSafeDeltaKey(field) && field !== 'data' ? { target: next, field } : null;
  }
  return null;
}

// Lite caches use feed-window changes, including backfills from older history.
export function applyDeltas(state, deltas) {
  if (!state || typeof state !== 'object' || !state.data || typeof state.data !== 'object') return state;
  if (!Array.isArray(deltas)) throw new TypeError('Invalid sync deltas: expected an array.');
  const next = { ...state, data: { ...state.data } };
  const lite = Object.hasOwn(next.data, 'activityTotal');
  for (const delta of deltas) {
    if (!delta || typeof delta !== 'object' || Array.isArray(delta)) continue;
    const upserts = delta.upserts && typeof delta.upserts === 'object' && !Array.isArray(delta.upserts) ? delta.upserts : {};
    const deletes = delta.deletes && typeof delta.deletes === 'object' && !Array.isArray(delta.deletes) ? delta.deletes : {};
    const positions = delta.positions && typeof delta.positions === 'object' && !Array.isArray(delta.positions) ? delta.positions : {};
    const tables = new Set([...Object.keys(upserts), ...Object.keys(deletes), ...Object.keys(positions)].filter(k => WORKSPACE_TABLE_KEYS.has(k)));
    for (const key of tables) {
      const existing = Object.hasOwn(next.data, key) && Array.isArray(next.data[key]) ? next.data[key] : [];
      const isFeed = key === 'activity' || key === 'notifs';
      const windowLimit = key === 'notifs' ? 400 : 200;
      const backfilled = isFeed && (backfilledFeeds.has(key) || existing.length > windowLimit);
      if (lite && delta.liteFeeds && isFeed && backfilled) {
        const rows = new Map(existing.map(row => [row.id, row]));
        const tailAt = existing.at(-1)?.at ?? Infinity;
        const delIds = Object.hasOwn(deletes, key) && Array.isArray(deletes[key]) ? deletes[key] : [];
        for (const id of delIds) rows.delete(id);
        const posList = Object.hasOwn(positions, key) && Array.isArray(positions[key]) ? positions[key].filter(isValidDeltaPosition) : [];
        const inserted = new Map(posList.map(([id, index]) => [id, index]));
        const litePos =
          delta.liteFeeds.positions && Object.hasOwn(delta.liteFeeds.positions, key) && Array.isArray(delta.liteFeeds.positions[key])
            ? delta.liteFeeds.positions[key].filter(isValidDeltaPosition)
            : [];
        const liteInserted = new Set(litePos.map(([id]) => id));
        const upsRows = Object.hasOwn(upserts, key) && Array.isArray(upserts[key]) ? upserts[key] : [];
        for (const row of upsRows) {
          if (!isValidDeltaRow(row)) continue;
          if (rows.has(row.id) || liteInserted.has(row.id) || (inserted.has(row.id) && (inserted.get(row.id) <= rows.size || (row.at ?? 0) >= tailAt))) {
            rows.set(row.id, row);
          }
        }
        next.data[key] = [...rows.values()].sort(compareFeedRows);
        continue;
      }
      const changes = lite && delta.liteFeeds && isFeed ? delta.liteFeeds : delta;
      const chDel = changes.deletes && Object.hasOwn(changes.deletes, key) && Array.isArray(changes.deletes[key]) ? changes.deletes[key] : [];
      const chUps = changes.upserts && Object.hasOwn(changes.upserts, key) && Array.isArray(changes.upserts[key]) ? changes.upserts[key] : [];
      const chPosRaw =
        changes.positions && Object.hasOwn(changes.positions, key) && Array.isArray(changes.positions[key])
          ? changes.positions[key].filter(isValidDeltaPosition)
          : [];
      const rows = new Map(existing.map(row => [row.id, row]));
      for (const id of chDel) rows.delete(id);
      for (const row of chUps) {
        if (!isValidDeltaRow(row)) continue;
        rows.set(row.id, row);
      }
      const placed = new Map();
      const moving = new Set();
      for (const [id, index] of chPosRaw) {
        if (index < 0 || index >= rows.size || !rows.has(id) || placed.has(index) || moving.has(id)) continue;
        placed.set(index, rows.get(id));
        moving.add(id);
      }
      const unchanged = [...rows.values()].filter(row => !moving.has(row.id));
      let i = 0;
      next.data[key] = Array.from({ length: rows.size }, (_, index) => placed.get(index) ?? unchanged[i++]);
    }
    if (delta.metaChanged && typeof delta.metaChanged === 'object' && !Array.isArray(delta.metaChanged)) {
      for (const [key, value] of Object.entries(delta.metaChanged)) {
        if (isStructuredDataMetaKey(key)) return null;
        const resolved = resolveDeltaMetaTarget(next, key);
        if (!resolved) continue;
        if (key === 'data.prWatermarks' && !isValidWatermarkMap(value)) continue;
        Object.defineProperty(resolved.target, resolved.field, { value, writable: true, enumerable: true, configurable: true });
      }
    }
    if (delta.metaPatched && typeof delta.metaPatched === 'object' && !Array.isArray(delta.metaPatched)) {
      for (const [key, patch] of Object.entries(delta.metaPatched)) {
        if (isStructuredDataMetaKey(key)) return null;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) continue;
        const isPrWatermarks = key === 'data.prWatermarks';
        const resolved = resolveDeltaMetaTarget(next, key);
        if (!resolved) continue;
        const { target, field } = resolved;
        const prev = Object.hasOwn(target, field) ? target[field] : undefined;
        const cur = prev && typeof prev === 'object' && !Array.isArray(prev) ? { ...prev } : {};
        if (Array.isArray(patch.unset)) {
          for (const k of patch.unset) {
            if (typeof k === 'string' && (!isPrWatermarks || isSafeDeltaKey(k)) && Object.hasOwn(cur, k)) delete cur[k];
          }
        }
        if (patch.set && typeof patch.set === 'object' && !Array.isArray(patch.set)) {
          for (const [k, v] of Object.entries(patch.set)) {
            if (isPrWatermarks && (!isSafeDeltaKey(k) || typeof v !== 'number' || !Number.isFinite(v))) continue;
            Object.defineProperty(cur, k, { value: v, writable: true, enumerable: true, configurable: true });
          }
        }
        Object.defineProperty(target, field, { value: cur, writable: true, enumerable: true, configurable: true });
      }
    }
    if (Array.isArray(delta.metaDeleted)) {
      for (const key of delta.metaDeleted) {
        if (lite && (key === 'data.notifs' || key === 'data.activity')) continue;
        if (isStructuredDataMetaKey(key)) return null;
        const resolved = resolveDeltaMetaTarget(next, key);
        if (resolved && Object.hasOwn(resolved.target, resolved.field)) delete resolved.target[resolved.field];
      }
    }
    if (lite && delta.liteFeeds?.counts && typeof delta.liteFeeds.counts === 'object' && !Array.isArray(delta.liteFeeds.counts)) {
      for (const [k, v] of Object.entries(delta.liteFeeds.counts)) {
        if (FEED_COUNT_KEYS.has(k) && typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) {
          Object.defineProperty(next.data, k, { value: v, writable: true, enumerable: true, configurable: true });
        }
      }
    }
  }
  return next;
}

export function adoptDeltas(r, deltas) {
  const local = applyDeltas(blobNow(rev), structuredClone(deltas));
  const nextBase = applyDeltas(syncedBase, deltas);
  if (!local || !nextBase) return false;
  S.data = local.data;
  S.prefs = { ...DEFAULT_PREFS, ...local.prefs, ...pickLocalPrefs(S.prefs) };
  syncedBase = nextBase;
  syncLocalPrefsToBases();
  editBase = structuredClone(syncedBase);
  rev = r;
  persist();
  return true;
}

export function appendFeedPage(kind, rows, counts = {}, pageRev) {
  if (typeof pageRev === 'number' && rev > 0 && pageRev !== rev) return false;
  backfilledFeeds.add(kind);
  const tracked = backfilledRowIds[kind];
  const baseIds = new Set((syncedBase?.data?.[kind] || S.data[kind] || []).map(r => r.id));
  for (const r of rows) if (r?.id && !baseIds.has(r.id)) tracked?.add(r.id);
  const mergeInto = list => {
    const seen = new Set(list.map(r => r.id));
    const added = rows.filter(r => r?.id && !seen.has(r.id));
    return [...list, ...added].sort(compareFeedRows);
  };
  S.data[kind] = mergeInto(S.data[kind] || []);
  Object.assign(S.data, counts);
  if (pendingSave?.data) {
    pendingSave.data[kind] = mergeInto(pendingSave.data[kind] || []);
    Object.assign(pendingSave.data, counts);
  }
  if (syncedBase?.data) {
    syncedBase.data[kind] = mergeInto(syncedBase.data[kind] || []);
    Object.assign(syncedBase.data, counts);
  }
  if (editBase?.data) {
    editBase.data[kind] = mergeInto(editBase.data[kind] || []);
    Object.assign(editBase.data, counts);
  }
  persist();
  return true;
}

/* Rebase any newer local clicks made while `ackedBlob` was in flight onto `serverState`. */
export function rebasePendingSave(newRev, serverState, ackedBlob) {
  const latestLocal = pendingSave || blobNow(newRev);
  if (ackedBlob === latestLocal) return adoptSyncedState(newRev, serverState);
  const newerPatch = diffWorkspacePatch(ackedBlob, latestLocal);
  if (isWorkspacePatchEmpty(newerPatch)) return adoptSyncedState(newRev, serverState);
  const mergedLocal = cleanBlob(serverState);
  const baseLocal = cleanBlob(serverState);
  const lite = 'activityTotal' in (mergedLocal.data || {});
  const keptBackfilled = [];
  const keptBackfilledRowIds = { activity: new Set(), notifs: new Set() };
  if (lite) {
    for (const kind of ['activity', 'notifs']) {
      const ackedTailId = ackedBlob?.data?.[kind]?.at(-1)?.id;
      const serverIds = new Set((mergedLocal.data[kind] || []).map(r => r.id));
      const deletedInNewer = new Set(newerPatch[kind]?.deleted || []);
      const gapAtTail = Boolean(ackedTailId && !serverIds.has(ackedTailId) && !deletedInNewer.has(ackedTailId));
      if (gapAtTail) {
        if (newerPatch[kind]?.created) {
          newerPatch[kind].created = newerPatch[kind].created.filter(r => !backfilledRowIds[kind].has(r.id));
          if (!newerPatch[kind].created.length && !newerPatch[kind].updated?.length && !newerPatch[kind].deleted?.length) {
            delete newerPatch[kind];
          }
        }
      } else if (backfilledFeeds.has(kind)) {
        keptBackfilled.push(kind);
        keptBackfilledRowIds[kind] = new Set(backfilledRowIds[kind]);
      }
      const feedPatch = newerPatch[kind];
      if (!feedPatch) continue;
      const missingIds = [...Object.keys(feedPatch.updated || {}), ...(feedPatch.deleted || [])].filter(id => !serverIds.has(id));
      if (missingIds.length === 0) continue;
      const serverRows = mergedLocal.data[kind] ?? [];
      const anchorId = serverRows.at(-1)?.id;
      const ackedRows = Array.isArray(ackedBlob?.data?.[kind]) ? ackedBlob.data[kind] : [];
      const anchorIndex = typeof anchorId === 'string' ? ackedRows.findIndex(row => row?.id === anchorId) : -1;
      if (anchorIndex < 0) continue;
      const extraRows = ackedRows.slice(anchorIndex + 1).filter(row => row && typeof row.id === 'string' && !serverIds.has(row.id));
      if (extraRows.length === 0) continue;
      for (const row of extraRows) {
        (mergedLocal.data[kind] ??= []).push(structuredClone(row));
        (baseLocal.data[kind] ??= []).push(structuredClone(row));
      }
      mergedLocal.data[kind].sort(compareFeedRows);
      baseLocal.data[kind].sort(compareFeedRows);
      if (!keptBackfilled.includes(kind)) keptBackfilled.push(kind);
      keptBackfilledRowIds[kind] = new Set(backfilledRowIds[kind]);
    }
    if (isWorkspacePatchEmpty(newerPatch)) return adoptSyncedState(newRev, serverState);
  }
  applyWorkspacePatch(mergedLocal, newerPatch);
  const views = S.views,
    collapsed = S.ui.collapsed;
  hydrate(mergedLocal);
  for (const kind of keptBackfilled) {
    backfilledFeeds.add(kind);
    for (const id of keptBackfilledRowIds[kind]) backfilledRowIds[kind].add(id);
  }
  S.views = views;
  S.ui.collapsed = collapsed;
  rev = newRev;
  syncedBase = cleanBlob(baseLocal);
  alignLocalPrefs(syncedBase);
  pendingSave = { rev: newRev, ...cleanBlob(mergedLocal) };
  alignLocalPrefs(pendingSave);
  persist();
}

let onSave = null;
export const setOnSave = fn => (onSave = fn);
export function save() {
  saveViewState();
  syncLocalPrefsToBases();
  pendingSave = structuredClone(blobNow(rev));
  persist();
  onSave?.();
}

// Capture just the selected records before a mutation. Finish immediately after
// the mutation so the toast retains only its inverse, not live workspace objects.
export function captureUndo(select, trackCreations = []) {
  const before = [];
  for (const [key, choose] of Object.entries(select)) {
    (D()[key] || []).forEach((row, index) => {
      const fields = choose(row);
      if (fields)
        before.push({
          key,
          index,
          id: row.id,
          values: structuredClone(fields === true ? row : Object.fromEntries(fields.map(k => [k, row[k]]))),
          whole: fields === true,
        });
    });
  }
  const ids = new Map(trackCreations.map(k => [k, new Set((D()[k] || []).map(r => r.id))]));
  return () => {
    const undo = [];
    for (const { key, index, id, values, whole } of before) {
      const row = D()[key]?.find(r => r.id === id);
      if (!row && whole)
        undo.push(() => {
          const rows = (D()[key] ??= []);
          if (!rows.some(r => r.id === id)) rows.splice(index, 0, values);
        });
      if (!row) continue;
      const fields = whole ? new Set([...Object.keys(values), ...Object.keys(row)]) : Object.keys(values);
      for (const field of fields) {
        const prior = values[field],
          after = JSON.stringify(row[field]);
        if (JSON.stringify(prior) === after) continue;
        undo.push(() => {
          const current = D()[key]?.find(r => r.id === id);
          if (!current || JSON.stringify(current[field]) !== after) return;
          if (prior === undefined) delete current[field];
          else current[field] = prior;
        });
      }
    }
    for (const [key, old] of ids) {
      const rows = D()[key];
      const created = new Set(rows.filter(r => !old.has(r.id)).map(r => r.id));
      if (created.size)
        undo.push(() => {
          D()[key] = D()[key].filter(r => !created.has(r.id));
        });
    }
    return () => {
      for (const run of undo) run();
      save();
    };
  };
}

export function captureTaskRemoval(ids, project) {
  const selected = new Set(ids);
  const attached = row => selected.has(row.task) || (!!project && row.project === project);
  const affectedSavedView = row =>
    attached(row) || (!!project && Array.isArray(row.filters) && row.filters.some(f => f.f === 'project' && f.v?.includes(project)) && ['filters']);
  const finish = captureUndo({
    tasks: t =>
      selected.has(t.id) ||
      ((selected.has(t.parent) || t.deps?.some(id => selected.has(id)) || selected.has(t.discoveredFrom)) && ['parent', 'deps', 'discoveredFrom']),
    comments: attached,
    files: attached,
    notifs: attached,
    ...(project ? { projects: p => p.id === project, docs: attached, savedViews: affectedSavedView, events: attached } : {}),
  });
  const order = project ? D().projOrder.indexOf(project) : -1;
  return () => {
    const undo = finish();
    return () => {
      if (order >= 0 && !D().projOrder.includes(project)) D().projOrder.splice(order, 0, project);
      undo();
    };
  };
}

/* ---------- lookups ---------- */
export const D = () => S.data;
export const unreadNotifCount = () => D().unreadInboxCount ?? D().notifs.filter(n => !n.read).length;
export function remainingFeedCount(kind) {
  const total = D()[kind === 'notifs' ? 'notifTotal' : 'activityTotal'] ?? 0;
  const syncedLen = (syncedBase?.data?.[kind] ?? D()[kind] ?? []).length;
  return Math.max(0, total - syncedLen);
}
export const hasMoreFeed = kind => remainingFeedCount(kind) > 0;
export function adjustUnreadCount(delta) {
  if ('unreadInboxCount' in D()) D().unreadInboxCount = Math.max(0, (D().unreadInboxCount || 0) + delta);
}
export const me = () => D().members.find(m => m.id === D().me);
export const mem = id => D().members.find(m => m.id === id);
export const proj = id => D().projects.find(p => p.id === id);
export const task = id => D().tasks.find(t => t.id === id);
export const pColor = p => PCOLORS[p?.color] || PCOLORS.slate;
export const visibleProjects = () =>
  D()
    .projOrder.map(proj)
    .filter(Boolean)
    .filter(p => !p.archived);
export const canSee = p => !p.private || p.members.includes(D().me);
export const tasksOf = pid => D().tasks.filter(t => t.project === pid && !t.archived);
export const allTasks = () =>
  D().tasks.filter(t => {
    const p = proj(t.project);
    return !t.archived && p && !p.archived && canSee(p);
  });
export const isOver = t => isTaskOverdue(t, TODAY);
export const commentsOf = tid => D().comments.filter(c => c.task === tid);
export const childrenOf = tid => childrenOfTask(D(), tid);
export function progressOf(pid) {
  const active = tasksOf(pid).filter(t => t.status !== 'canceled');
  if (!active.length) return 0;
  return Math.round((active.filter(t => t.status === 'done').length / active.length) * 100);
}
export function taskProg(t) {
  if (t.status === 'done') return 100;
  if (t.status === 'canceled') return 0;
  if (t.subtasks.length) return Math.round((t.subtasks.filter(s => s.done).length / t.subtasks.length) * 100);
  return { backlog: 0, todo: 5, progress: 45, review: 80 }[t.status] || 0;
}

/* ---------- activity + notification helpers ---------- */
export function logAct(verb, t, extra = '') {
  logActivity(D(), verb, t, extra, { by: D().me });
}

/* ---------- teams (workspace data, seeded on first use) ---------- */
function teamsList() {
  return ensureTeams(D());
}
export function team(id) {
  return teamsList().find(t => t.id === id) || null;
}
/* ---------- workspace labels ---------- */
export function labelsList() {
  return ensureLabels(D());
}
export function labelOf(id) {
  return labelsList().find(l => l.id === id) || null;
}
