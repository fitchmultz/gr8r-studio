import { parse, todayDate } from './dates.js';
import { PCOLORS } from './constants.js';
import { seed } from '../data/seed.js';
import { clearReadFailure, readCache, writeCache } from './idb.js';
import { DEFAULT_PREFS } from './domain/base.js';
import { diffWorkspacePatch, isWorkspacePatchEmpty } from './domain/diff.js';
import { childrenOfTask, ensureLabels, isTaskOverdue, scrubViewFilters } from './domain/lookups.js';
import { applyWorkspacePatch } from './domain/merge.js';
import { logActivity } from './domain/activity.js';
import { createFeedBackfill, mergeDeltas, mergeFeedRows, rebaseFeedWindows } from './store-deltas.js';
import { FEED_COUNT_KEYS, isCount, isFeedRow, isWireRecord, isWorkspacePrefs, isWorkspaceViews } from './sync/wire.js';

/** @import { SavedView, WorkspaceComment, WorkspaceData, WorkspaceDelta, WorkspaceLabel,
 * WorkspaceMember, WorkspacePrefs, WorkspaceProject, WorkspaceState, WorkspaceTask } from '../../types/fork-domain.js' */
/** @import { AppStoreState } from '../../types/workspace-ui.js' */
/** @import { CacheRecord } from './idb.js' */
/** @import { FeedKind } from './store-deltas.js' */
/**
 * @typedef {WorkspaceState & { rev: number }} Snapshot
 * @typedef {Pick<WorkspaceState, 'collapsed' | 'views' | 'prefs'>} ViewState
 * @typedef {Partial<Pick<WorkspaceData, typeof FEED_COUNT_KEYS[number]>>} FeedCounts
 * @typedef {typeof UNDO_COLLECTIONS[number]} UndoCollection
 * @typedef {{ [K in UndoCollection]?: (row: WorkspaceData[K][number]) => boolean | readonly string[] }} UndoSelection
 * @typedef {WorkspaceData[UndoCollection][number]} UndoRow
 * @typedef {{ key: UndoCollection; index: number; id: string; row: UndoRow; values: Record<string, unknown>; whole: boolean }} UndoSnapshot
 */

export const TODAY = todayDate();
export function refreshToday() {
  TODAY.setTime(todayDate(Date.now(), S.prefs.tz).getTime());
}

// Previous and Next move from the period on screen, even if midnight passed since render.
/** @returns {Date} */
export const calendarDate = () => parse(S.ui.calDate) ?? TODAY;
const UI_KEY = 'gr8r.ui';
/** @type {ViewState | null} */
let localUI = null;
export { DEFAULT_PREFS };

const LOCAL_PREF_KEYS = /** @type {const} */ (['theme', 'accent', 'side', 'density', 'motion']);
const UNDO_COLLECTIONS = /** @type {const} */ ([
  'projects',
  'tasks',
  'comments',
  'activity',
  'notifs',
  'files',
  'docs',
  'events',
  'savedViews',
  'members',
  'teams',
  'labels',
]);
const CACHE_READ_ERROR = 'Offline cache could not be read; the saved workspace was not overwritten.';

/** @param {WorkspacePrefs | undefined} prefs @returns {WorkspacePrefs} */
function pickLocalPrefs(prefs) {
  /** @type {WorkspacePrefs} */
  const out = {};
  if (prefs) {
    for (const key of LOCAL_PREF_KEYS) {
      const value = prefs[key];
      if (value !== undefined) {
        out[key] = value;
      }
    }
  }
  return out;
}

/** @param {WorkspacePrefs} [prefs] @param {WorkspacePrefs} [local] @returns {WorkspacePrefs} */
function workspacePrefs(prefs, local) {
  return { ...DEFAULT_PREFS, hiddenProjects: [...DEFAULT_PREFS.hiddenProjects], ...structuredClone(prefs ?? {}), ...pickLocalPrefs(local) };
}

/** @param {WorkspaceState | null} blob */
function alignLocalPrefs(blob) {
  if (blob) {
    Object.assign(blob.prefs, pickLocalPrefs(S.prefs));
  }
}

function syncLocalPrefsToBases() {
  alignLocalPrefs(runtime.syncedBase);
  alignLocalPrefs(runtime.editBase);
}

/** @param {WorkspaceState} blob @returns {WorkspaceState} */
function cleanBlob(blob) {
  const { data, prefs, views, collapsed } = blob;
  return structuredClone({ data, prefs, views, collapsed });
}

/** @returns {ViewState | null} */
function readLocalViewState() {
  try {
    const raw = localStorage.getItem(UI_KEY);
    const value = /** @type {unknown} */ (raw === null ? null : JSON.parse(raw));
    if (!isWireRecord(value)) {
      return null;
    }
    const { views, prefs, collapsed } = value;
    if (!isWorkspaceViews(views) || typeof collapsed !== 'boolean' || (prefs !== undefined && !isWorkspacePrefs(prefs))) {
      return null;
    }
    return { views, prefs: prefs ?? {}, collapsed };
  } catch {
    return null;
  }
}

/** @type {AppStoreState} */
export const S = {
  data: seed(),
  prefs: workspacePrefs(),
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

const runtime = {
  rev: 0,
  generation: 0,
  /** @type {Snapshot | null} */
  pendingSave: null,
  /** @type {WorkspaceState | null} */
  syncedBase: null,
  /** @type {WorkspaceState | null} */
  editBase: cleanBlob({ data: S.data, prefs: S.prefs, views: {}, collapsed: false }),
  backfilled: createFeedBackfill(),
  /** @type {((message: string) => void) | null} */
  onPersistError: null,
  /** @type {(() => void) | null} */
  onSave: null,
};

/** @returns {number} */
export const getRev = () => runtime.rev;
/** @returns {Snapshot | null} */
export const getPendingSave = () => runtime.pendingSave;
/** @returns {WorkspaceState | null} */
export const getSyncedBase = () => runtime.syncedBase;
/** @returns {WorkspaceState | null} */
export const getEditBase = () => runtime.editBase;

export function resetWorkspaceRuntime() {
  runtime.generation++;
  runtime.rev = 0;
  runtime.pendingSave = null;
  runtime.syncedBase = null;
  runtime.editBase = null;
  runtime.backfilled = createFeedBackfill();
}

/** @param {CacheRecord} saved */
function restoreCacheBases(saved) {
  runtime.rev = saved.rev;
  const synced = saved.base ?? (saved.pending === false && saved.rev > 0 ? saved : null);
  runtime.syncedBase = synced ? cleanBlob(synced) : null;
  const editBase = saved.editBase ?? saved.base ?? (saved.pending === false ? blobNow(saved.rev) : null);
  runtime.editBase = editBase ? cleanBlob(editBase) : null;
  runtime.pendingSave = saved.pending === false ? null : { rev: saved.rev, ...cleanBlob(saved) };
  for (const kind of saved.backfilledFeeds ?? []) {
    runtime.backfilled.feeds.add(kind);
  }
  syncLocalPrefsToBases();
  alignLocalPrefs(runtime.pendingSave);
}

/** @returns {Promise<void>} */
export async function loadCache() {
  localUI = readLocalViewState();
  try {
    const saved = await readCache();
    const hadLocalUI = localUI !== null;
    hydrate(saved);
    if (saved) {
      restoreCacheBases(saved);
      if (!hadLocalUI) {
        saveViewState();
      }
    }
    setPersistError('');
  } catch {
    hydrate(null);
    setPersistError(CACHE_READ_ERROR);
  }
}

export function saveViewState() {
  localUI = { views: S.views, collapsed: S.ui.collapsed, prefs: pickLocalPrefs(S.prefs) };
  try {
    localStorage.setItem(UI_KEY, JSON.stringify(localUI));
  } catch {
    /* memory-only mode */
  }
}

/** @param {(Partial<WorkspaceState> & { rev?: number }) | null | undefined} blob */
export function hydrate(blob) {
  resetWorkspaceRuntime();
  const { data, prefs, views, collapsed, rev } = blob ?? {};
  S.data = data ? structuredClone(data) : seed();
  S.prefs = workspacePrefs(prefs, localUI?.prefs);
  S.views = localUI?.views ?? structuredClone(views ?? {});
  S.ui.collapsed = localUI?.collapsed ?? collapsed ?? false;
  if (data && reconcileViews()) {
    saveViewState();
  }
  runtime.editBase = cleanBlob(blobNow(rev ?? 0));
}

/** @returns {boolean} */
function reconcileViews() {
  const labels = new Set(ensureLabels(S.data).map(label => label.id));
  const members = new Set(S.data.members.map(member => member.id));
  members.add('none');
  const projects = new Set(S.data.projects.map(project => project.id));
  return [
    scrubViewFilters(S.data.savedViews, S.views, 'labels', labels),
    scrubViewFilters(S.data.savedViews, S.views, 'assignee', members),
    scrubViewFilters(S.data.savedViews, S.views, 'project', projects),
  ].some(Boolean);
}

export function setColdWorkspace() {
  resetWorkspaceRuntime();
  Object.assign(S.data, { projects: [], tasks: [], projOrder: [] });
  runtime.editBase = cleanBlob(blobNow(0));
}

/** @param {number} rev @returns {Snapshot} */
export function blobNow(rev) {
  return { rev, data: S.data, prefs: S.prefs, views: runtime.syncedBase?.views ?? {}, collapsed: runtime.syncedBase?.collapsed ?? false };
}

/** @param {((message: string) => void) | null} fn @returns {((message: string) => void) | null} */
export function setOnPersistError(fn) {
  runtime.onPersistError = fn;
  return fn;
}

/** @param {string} message */
function setPersistError(message) {
  if (S.ui.persistError === message) {
    return;
  }
  S.ui.persistError = message;
  runtime.onPersistError?.(message);
}

function persist() {
  const { rev, pendingSave, syncedBase, editBase, backfilled, generation } = runtime;
  void writeCache({
    ...(pendingSave ?? syncedBase ?? blobNow(rev)),
    rev,
    pending: pendingSave !== null,
    ...(backfilled.feeds.size > 0 ? { backfilledFeeds: [...backfilled.feeds] } : {}),
    ...(pendingSave && syncedBase ? { base: syncedBase } : {}),
    ...(pendingSave && !syncedBase && editBase ? { editBase } : {}),
  }).then(
    ok => {
      if (runtime.generation !== generation || (!ok && S.ui.persistError === CACHE_READ_ERROR)) {
        return;
      }
      setPersistError(ok ? '' : 'Offline cache storage is unavailable.');
    },
    (/** @type {unknown} */ error) => {
      if (runtime.generation !== generation) {
        return;
      }
      setPersistError(error instanceof Error ? error.message : String(error));
      console.error('Failed to persist workspace cache:', error);
    },
  );
}

/** Only acknowledge the exact snapshot uploaded. A newer save remains pending.
 * @param {number} rev @param {WorkspaceState | null} [blob] */
export function stampRev(rev, blob) {
  runtime.rev = rev;
  if (blob) {
    runtime.syncedBase = cleanBlob(blob);
    runtime.editBase = cleanBlob(blob);
    syncLocalPrefsToBases();
  }
  if (blob === runtime.pendingSave) {
    runtime.pendingSave = null;
  }
  persist();
}

/** @param {number} rev @param {Partial<WorkspaceState> | null | undefined} state */
export function adoptSyncedState(rev, state) {
  clearReadFailure();
  hydrate(state);
  runtime.rev = rev;
  runtime.syncedBase = state?.data
    ? cleanBlob({ data: state.data, prefs: state.prefs ?? {}, views: state.views ?? {}, collapsed: state.collapsed ?? false })
    : null;
  runtime.editBase = cleanBlob(runtime.syncedBase ?? blobNow(0));
  syncLocalPrefsToBases();
  persist();
}

export function clearSyncedBase() {
  if (runtime.syncedBase) {
    runtime.editBase = cleanBlob(runtime.syncedBase);
  }
  runtime.rev = 0;
  runtime.syncedBase = null;
  persist();
}

/** @param {WorkspaceState | null} state @param {unknown} deltas @returns {WorkspaceState | null} */
export function applyDeltas(state, deltas) {
  return state ? mergeDeltas(state, deltas, runtime.backfilled.feeds) : null;
}

/** @param {number} rev @param {readonly WorkspaceDelta[]} deltas @returns {boolean} */
export function adoptDeltas(rev, deltas) {
  const local = applyDeltas(blobNow(runtime.rev), structuredClone(deltas));
  const nextBase = applyDeltas(runtime.syncedBase, deltas);
  if (!local || !nextBase) {
    return false;
  }
  S.data = local.data;
  S.prefs = workspacePrefs(local.prefs, S.prefs);
  runtime.syncedBase = nextBase;
  runtime.editBase = cleanBlob(nextBase);
  syncLocalPrefsToBases();
  runtime.rev = rev;
  persist();
  return true;
}

/** @param {FeedKind} kind @param {readonly Record<string, unknown>[]} rows @param {FeedCounts} [counts] @param {number} [pageRev] @returns {boolean} */
export function appendFeedPage(kind, rows, counts = {}, pageRev) {
  const { pendingSave, syncedBase, editBase, rev, backfilled } = runtime;
  if (pageRev !== undefined && rev > 0 && pageRev !== rev) {
    return false;
  }
  const validRows = rows.filter(isFeedRow);
  const baseIds = new Set((syncedBase?.data[kind] ?? S.data[kind]).map(row => row.id));
  backfilled.feeds.add(kind);
  for (const row of validRows) {
    if (!baseIds.has(row.id)) {
      backfilled.rows[kind].add(row.id);
    }
  }
  for (const data of [S.data, pendingSave?.data, syncedBase?.data, editBase?.data]) {
    if (!data) {
      continue;
    }
    mergeFeedRows(data, kind, validRows);
    patchFeedCounts(data, counts);
  }
  persist();
  return true;
}

/** @param {WorkspaceData} data @param {FeedCounts} counts */
function patchFeedCounts(data, counts) {
  for (const key of FEED_COUNT_KEYS) {
    const count = counts[key];
    if (isCount(count)) {
      data[key] = count;
    }
  }
}

/** Rebase local edits made while the acknowledged snapshot was in flight.
 * @param {number} rev @param {WorkspaceState} server @param {WorkspaceState} acknowledged */
export function rebasePendingSave(rev, server, acknowledged) {
  const latest = runtime.pendingSave ?? blobNow(rev);
  if (acknowledged === latest) {
    adoptSyncedState(rev, server);
    return;
  }
  const patch = diffWorkspacePatch(acknowledged, latest);
  if (isWorkspacePatchEmpty(patch)) {
    adoptSyncedState(rev, server);
    return;
  }
  const base = cleanBlob(server);
  const backfilled = rebaseFeedWindows(base, acknowledged, patch, runtime.backfilled);
  if (isWorkspacePatchEmpty(patch)) {
    adoptSyncedState(rev, server);
    return;
  }
  const local = cleanBlob(base);
  applyWorkspacePatch(local, patch);
  const {
    views,
    ui: { collapsed },
  } = S;
  hydrate(local);
  S.views = views;
  S.ui.collapsed = collapsed;
  runtime.backfilled = backfilled;
  runtime.rev = rev;
  runtime.syncedBase = base;
  runtime.pendingSave = { rev, ...cleanBlob(local) };
  alignLocalPrefs(runtime.syncedBase);
  alignLocalPrefs(runtime.pendingSave);
  persist();
}

/** @param {(() => void) | null} fn @returns {(() => void) | null} */
export function setOnSave(fn) {
  runtime.onSave = fn;
  return fn;
}

export function save() {
  saveViewState();
  syncLocalPrefsToBases();
  runtime.pendingSave = structuredClone(blobNow(runtime.rev));
  persist();
  runtime.onSave?.();
}

/** @param {UndoRow} row @returns {Record<string, unknown>} */
function rowFields(row) {
  return isWireRecord(row) ? row : {};
}

/** @template {UndoCollection} K @param {UndoSelection} select @param {K} key @returns {UndoSnapshot[]} */
function snapshotUndo(select, key) {
  const choose = select[key];
  if (!choose) {
    return [];
  }
  const rows = /** @type {WorkspaceData[K][number][]} */ (D()[key]);
  /** @type {UndoSnapshot[]} */
  const snapshots = [];
  rows.forEach((row, index) => {
    const fields = choose(row);
    if (fields === false) {
      return;
    }
    const saved = structuredClone(row);
    const values = rowFields(saved);
    const whole = fields === true;
    snapshots.push({ key, index, id: saved.id, row: saved, whole, values: whole ? values : Object.fromEntries(fields.map(field => [field, values[field]])) });
  });
  return snapshots;
}

/** @param {UndoSnapshot} before @param {Array<() => void>} undo */
function undoChangedRow(before, undo) {
  const { key, index, id, values, whole } = before;
  const row = D()[key].find(item => item.id === id);
  if (!row) {
    if (whole) {
      undo.push(() => {
        const rows = /** @type {UndoRow[]} */ (D()[key]);
        if (!rows.some(item => item.id === id)) {
          rows.splice(index, 0, before.row);
        }
      });
    }
    return;
  }
  const currentFields = rowFields(row);
  const fields = whole ? new Set([...Object.keys(values), ...Object.keys(row)]) : Object.keys(values);
  for (const field of fields) {
    const prior = values[field];
    const after = JSON.stringify(currentFields[field]);
    if (JSON.stringify(prior) === after) {
      continue;
    }
    undo.push(() => {
      const current = D()[key].find(item => item.id === id);
      if (!current) {
        return;
      }
      const record = rowFields(current);
      if (JSON.stringify(record[field]) !== after) {
        return;
      }
      if (prior === undefined) {
        delete record[field];
      } else {
        Object.defineProperty(record, field, { value: prior, writable: true, enumerable: true, configurable: true });
      }
    });
  }
}

/** @param {UndoCollection} key @param {Set<string>} old @returns {(() => void) | null} */
function undoCreatedRows(key, old) {
  const rows = D()[key];
  const created = new Set(rows.filter(row => !old.has(row.id)).map(row => row.id));
  if (created.size === 0) {
    return null;
  }
  return () => {
    const remaining = D()[key].filter(row => !created.has(row.id));
    Object.defineProperty(D(), key, { value: remaining, writable: true, enumerable: true, configurable: true });
  };
}

/** Capture selected records before a mutation; finish immediately to retain only its inverse.
 * @param {UndoSelection} select @param {readonly UndoCollection[]} [trackCreations] @returns {() => () => void} */
export function captureUndo(select, trackCreations = []) {
  const before = UNDO_COLLECTIONS.flatMap(key => snapshotUndo(select, key));
  const ids = new Map(trackCreations.map(key => [key, new Set(D()[key].map(row => row.id))]));
  return () => {
    /** @type {Array<() => void>} */
    const undo = [];
    for (const snapshot of before) {
      undoChangedRow(snapshot, undo);
    }
    for (const [key, old] of ids) {
      const revert = undoCreatedRows(key, old);
      if (revert) {
        undo.push(revert);
      }
    }
    return () => {
      for (const revert of undo) {
        revert();
      }
      save();
    };
  };
}

/** @param {readonly string[]} ids @param {string} [project] @returns {() => () => void} */
export function captureTaskRemoval(ids, project) {
  const selected = new Set(ids);
  /** @param {string | null | undefined} id */
  const removed = id => typeof id === 'string' && selected.has(id);
  /** @param {{ task?: string | null; project?: string | null }} row */
  const attached = row => removed(row.task) || (project !== undefined && row.project === project);
  /** @param {SavedView} row */
  const affectedSavedView = row =>
    attached(row) || (project !== undefined && row.filters?.some(filter => filter.f === 'project' && filter.v.includes(project)) === true && ['filters']);
  const finish = captureUndo({
    tasks: row => removed(row.id) || ((removed(row.parent) || row.deps.some(removed) || removed(row.discoveredFrom)) && ['parent', 'deps', 'discoveredFrom']),
    comments: attached,
    files: attached,
    notifs: attached,
    ...(project !== undefined && project.length > 0
      ? { projects: row => row.id === project, docs: attached, savedViews: affectedSavedView, events: attached }
      : {}),
  });
  const order = project === undefined ? -1 : D().projOrder.indexOf(project);
  return () => {
    const undo = finish();
    return () => {
      if (project !== undefined && order >= 0 && !D().projOrder.includes(project)) {
        D().projOrder.splice(order, 0, project);
      }
      undo();
    };
  };
}

/* ---------- lookups ---------- */
/** @returns {WorkspaceData} */
export const D = () => S.data;
/** @returns {number} */
export const unreadNotifCount = () => D().unreadInboxCount ?? D().notifs.filter(n => n.read !== true).length;
/** @param {FeedKind} kind @returns {number} */
export function remainingFeedCount(kind) {
  const total = D()[kind === 'notifs' ? 'notifTotal' : 'activityTotal'] ?? 0;
  const syncedLen = (runtime.syncedBase?.data[kind] ?? D()[kind]).length;
  return Math.max(0, total - syncedLen);
}
/** @param {FeedKind} kind @returns {boolean} */
export const hasMoreFeed = kind => remainingFeedCount(kind) > 0;
/** @param {number} delta */
export function adjustUnreadCount(delta) {
  if (Object.hasOwn(D(), 'unreadInboxCount')) {
    D().unreadInboxCount = Math.max(0, (D().unreadInboxCount ?? 0) + delta);
  }
}
/** @returns {WorkspaceMember | undefined} */
export const me = () => D().members.find(m => m.id === D().me);
/** @param {string | null | undefined} id @returns {WorkspaceMember | undefined} */
export const mem = id => D().members.find(m => m.id === id);
/** @param {string | null | undefined} id @returns {WorkspaceProject | undefined} */
export const proj = id => D().projects.find(p => p.id === id);
/** @param {string | null | undefined} id @returns {WorkspaceTask | undefined} */
export const task = id => D().tasks.find(t => t.id === id);
const projectColors = new Map(Object.entries(PCOLORS));
/** @param {WorkspaceProject | null | undefined} p @returns {string} */
export const pColor = p => projectColors.get(p?.color ?? '') ?? projectColors.get('slate') ?? '#6B7280';
/** @returns {WorkspaceProject[]} */
export const visibleProjects = () =>
  D()
    .projOrder.map(proj)
    .filter(p => p !== undefined)
    .filter(p => p.archived !== true);
/** @param {WorkspaceProject} p @returns {boolean} */
export const canSee = p => p.private !== true || p.members?.includes(D().me) === true;
/** @param {string} pid @returns {WorkspaceTask[]} */
export const tasksOf = pid => D().tasks.filter(t => t.project === pid && t.archived !== true);
/** @returns {WorkspaceTask[]} */
export const allTasks = () =>
  D().tasks.filter(t => {
    const p = proj(t.project);
    return t.archived !== true && p !== undefined && p.archived !== true && canSee(p);
  });
/** @param {WorkspaceTask} t @returns {boolean} */
export const isOver = t => isTaskOverdue(t, TODAY);
/** @param {string} tid @returns {WorkspaceComment[]} */
export const commentsOf = tid => D().comments.filter(c => c.task === tid);
/** @param {string} tid @returns {WorkspaceTask[]} */
export const childrenOf = tid => childrenOfTask(D(), tid);
/** @param {string} pid @returns {number} */
export function progressOf(pid) {
  const active = tasksOf(pid).filter(t => t.status !== 'canceled');
  if (active.length === 0) {
    return 0;
  }
  return Math.round((active.filter(t => t.status === 'done').length / active.length) * 100);
}
/** @type {Readonly<Record<string, number>>} */
const statusProgress = { backlog: 0, todo: 5, progress: 45, review: 80 };
/** @param {WorkspaceTask} t @returns {number} */
export function taskProg(t) {
  if (t.status === 'done') {
    return 100;
  }
  if (t.status === 'canceled') {
    return 0;
  }
  if (t.subtasks.length > 0) {
    return Math.round((t.subtasks.filter(s => s.done).length / t.subtasks.length) * 100);
  }
  return Object.hasOwn(statusProgress, t.status) ? (statusProgress[t.status] ?? 0) : 0;
}

/* ---------- activity + notification helpers ---------- */
/** @param {string} verb @param {WorkspaceTask | null} t @param {string} [extra] */
export function logAct(verb, t, extra = '') {
  logActivity(D(), verb, t, extra, { by: D().me });
}

/* ---------- workspace labels ---------- */
/** @returns {WorkspaceLabel[]} */
export function labelsList() {
  return ensureLabels(D());
}
/** @param {string} id @returns {WorkspaceLabel | null} */
export function labelOf(id) {
  return labelsList().find(l => l.id === id) || null;
}
