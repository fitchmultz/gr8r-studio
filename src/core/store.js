/* ---------- store ---------- */
import { parse, todayDate } from './dates.js';
import { PCOLORS } from './constants.js';
import { seed } from '../data/seed.js';
import { readCache, writeCache } from './idb.js';
import {
  DEFAULT_PREFS,
  applyWorkspacePatch,
  childrenOfTask,
  diffWorkspacePatch,
  ensureLabels,
  ensureTeams,
  isTaskOverdue,
  isWorkspacePatchEmpty,
  logActivity,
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
  const saved = await readCache().catch(() => null);
  localUI = readLocal(UI_KEY);
  hydrate(saved);
  for (const kind of saved?.backfilledFeeds || []) backfilledFeeds.add(kind);
  if (!saved && localUI?.prefs) Object.assign(S.prefs, localUI.prefs);
  if (saved && !localUI) saveViewState();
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
}

export function saveViewState() {
  localUI = { views: S.views, collapsed: S.ui.collapsed, prefs: S.prefs };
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
  S.prefs = Object.assign({}, DEFAULT_PREFS, b?.prefs ? structuredClone(b.prefs) : {});
  S.views = localUI?.views ?? structuredClone(b?.views ?? {});
  S.ui.collapsed = localUI?.collapsed ?? !!b?.collapsed;
  editBase = structuredClone(blobNow(b?.rev || 0));
}

export function setColdWorkspace() {
  Object.assign(S.data, { projects: [], tasks: [], projOrder: [] });
  editBase = structuredClone(blobNow(0));
}

/* The persisted blob: everything a device needs to boot, plus the last-synced rev. */
export function blobNow(r) {
  return { rev: r, data: S.data, prefs: S.prefs, views: syncedBase?.views ?? {}, collapsed: syncedBase?.collapsed ?? false };
}
function persist() {
  writeCache({
    ...(pendingSave || syncedBase || blobNow(rev)),
    rev,
    pending: !!pendingSave,
    ...(backfilledFeeds.size ? { backfilledFeeds: [...backfilledFeeds] } : {}),
    ...(pendingSave && syncedBase ? { base: syncedBase } : {}),
    ...(pendingSave && !syncedBase && editBase ? { editBase } : {}),
  }).catch(() => {});
}
/* Only acknowledge the exact snapshot that was pushed. A newer save remains
   pending, and its contents must not be overwritten by an older response. */
export function stampRev(r, blob) {
  rev = r;
  if (blob?.data) {
    syncedBase = cleanBlob(blob);
    editBase = structuredClone(syncedBase);
  }
  if (blob === pendingSave) pendingSave = null;
  persist();
}

export function adoptSyncedState(r, state) {
  hydrate(state);
  rev = r;
  syncedBase = state?.data ? cleanBlob(state) : null;
  editBase = syncedBase ? structuredClone(syncedBase) : structuredClone(blobNow(0));
  persist();
}

export function clearSyncedBase() {
  editBase = syncedBase ? structuredClone(syncedBase) : editBase;
  rev = 0;
  syncedBase = null;
  persist();
}

// Lite caches use feed-window changes, including backfills from older history.
export function applyDeltas(state, deltas) {
  const next = { ...state, data: { ...state.data } };
  const lite = 'activityTotal' in next.data;
  for (const delta of deltas) {
    const tables = new Set([...Object.keys(delta.upserts || {}), ...Object.keys(delta.deletes || {}), ...Object.keys(delta.positions || {})]);
    for (const key of tables) {
      const isFeed = key === 'activity' || key === 'notifs';
      const windowLimit = key === 'notifs' ? 400 : 200;
      const backfilled = isFeed && (backfilledFeeds.has(key) || (next.data[key] || []).length > windowLimit);
      if (lite && delta.liteFeeds && isFeed && backfilled) {
        const rows = new Map((next.data[key] || []).map(row => [row.id, row]));
        const tailAt = (next.data[key] || []).at(-1)?.at ?? Infinity;
        for (const id of delta.deletes?.[key] || []) rows.delete(id);
        const inserted = new Map((delta.positions?.[key] || []).map(([id, index]) => [id, index]));
        const liteInserted = new Set((delta.liteFeeds.positions?.[key] || []).map(([id]) => id));
        for (const row of delta.upserts?.[key] || []) {
          if (rows.has(row.id) || liteInserted.has(row.id) || (inserted.has(row.id) && (inserted.get(row.id) <= rows.size || (row.at ?? 0) >= tailAt))) {
            rows.set(row.id, row);
          }
        }
        next.data[key] = [...rows.values()].sort(compareFeedRows);
        continue;
      }
      const changes = lite && delta.liteFeeds && isFeed ? delta.liteFeeds : delta;
      const rows = new Map((next.data[key] || []).map(row => [row.id, row]));
      for (const id of changes.deletes?.[key] || []) rows.delete(id);
      for (const row of changes.upserts?.[key] || []) rows.set(row.id, row);
      const positions = changes.positions?.[key] || [];
      const placed = new Map(positions.map(([id, index]) => [index, rows.get(id)]));
      const moving = new Set(positions.map(([id]) => id));
      const unchanged = [...rows.values()].filter(row => !moving.has(row.id));
      let i = 0;
      next.data[key] = Array.from({ length: rows.size }, (_, index) => placed.get(index) ?? unchanged[i++]);
    }
    for (const [key, value] of Object.entries(delta.metaChanged || {})) {
      const target = key.startsWith('data.') ? next.data : key.startsWith('state.') ? next : null;
      if (target) Object.defineProperty(target, key.slice(key.indexOf('.') + 1), { value, writable: true, enumerable: true, configurable: true });
    }
    for (const [key, patch] of Object.entries(delta.metaPatched || {})) {
      const target = key.startsWith('data.') ? next.data : key.startsWith('state.') ? next : null;
      if (!target) continue;
      const field = key.slice(key.indexOf('.') + 1);
      const cur = target[field] && typeof target[field] === 'object' && !Array.isArray(target[field]) ? { ...target[field] } : {};
      for (const k of patch.unset || []) delete cur[k];
      for (const [k, v] of Object.entries(patch.set || {})) Object.defineProperty(cur, k, { value: v, writable: true, enumerable: true, configurable: true });
      Object.defineProperty(target, field, { value: cur, writable: true, enumerable: true, configurable: true });
    }
    for (const key of delta.metaDeleted || []) {
      if (lite && (key === 'data.notifs' || key === 'data.activity')) continue;
      if (key.startsWith('data.')) delete next.data[key.slice(5)];
      if (key.startsWith('state.')) delete next[key.slice(6)];
    }
    if (lite && delta.liteFeeds) Object.assign(next.data, delta.liteFeeds.counts);
  }
  return next;
}

export function adoptDeltas(r, deltas) {
  const local = applyDeltas(blobNow(rev), structuredClone(deltas));
  S.data = local.data;
  S.prefs = { ...DEFAULT_PREFS, ...local.prefs };
  syncedBase = applyDeltas(syncedBase, deltas);
  editBase = structuredClone(syncedBase);
  rev = r;
  persist();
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
  syncedBase = cleanBlob(serverState);
  pendingSave = { rev: newRev, ...cleanBlob(mergedLocal) };
  persist();
}

let onSave = null;
export const setOnSave = fn => (onSave = fn);
export function save() {
  saveViewState();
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
  const finish = captureUndo({
    tasks: t => selected.has(t.id) || ((selected.has(t.parent) || t.deps?.some(id => selected.has(id))) && ['parent', 'deps']),
    comments: attached,
    files: attached,
    notifs: attached,
    ...(project ? { projects: p => p.id === project, docs: attached, savedViews: attached } : {}),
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
export const allTasks = () => D().tasks.filter(t => !t.archived && canSee(proj(t.project)));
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
