import { PR, isClosedStatus } from '../core/constants.js';
import { projectLastAt, queryInbox } from '../core/domain/activity.js';
import { isClaimActive, isTaskReady, visibleProjectsOf } from '../core/domain/lookups.js';
import { completedTime } from '../core/domain/query.js';

/**
 * @typedef {import('../../types/fork-domain.js').WorkspaceData} WorkspaceData
 * @typedef {import('../../types/fork-domain.js').WorkspaceNotif} WorkspaceNotif
 * @typedef {import('../../types/fork-domain.js').WorkspacePrefs} WorkspacePrefs
 * @typedef {import('../../types/fork-domain.js').WorkspaceProject} WorkspaceProject
 * @typedef {import('../../types/fork-domain.js').WorkspaceTask} WorkspaceTask
 * @typedef {{
 *   getData: () => WorkspaceData;
 *   getRev: () => number;
 *   getRoute: () => string;
 *   isEnabled: () => boolean;
 *   fetchOlder: (signal?: AbortSignal) => Promise<WorkspaceNotif[]>;
 *   patchRead: (id: string, signal?: AbortSignal) => Promise<void>;
 *   onUpdate?: () => void | Promise<void>;
 * }} NeedsInboxControllerOptions
 */

/**
 * @param {WorkspaceProject} p
 * @param {WorkspaceData | null} [data]
 * @returns {number}
 */
export const recentProject = (p, data) => {
  if (data) {
    return projectLastAt(data, p);
  }
  return typeof p.last === 'number' ? p.last : 0;
};

const DEFAULT_PERSONAL_PROJECT_RE = /\b(finance|personal)\b/i;

/**
 * @param {ReadonlyArray<WorkspaceProject>} projects
 * @param {WorkspacePrefs | null} [prefs]
 * @returns {Set<string>}
 */
export function hiddenMissionProjectIds(projects, prefs) {
  const configured = Array.isArray(prefs?.hiddenProjects) ? prefs.hiddenProjects : [];
  if (configured.length > 0) {
    const set = new Set(configured);
    return new Set(projects.filter(p => set.has(p.id) || set.has(p.key)).map(p => p.id));
  }
  return new Set(projects.filter(p => p.key === 'FIN' || DEFAULT_PERSONAL_PROJECT_RE.test(p.name)).map(p => p.id));
}

/**
 * @param {ReadonlyArray<WorkspaceProject>} projects
 * @param {WorkspacePrefs | null} [prefs]
 * @returns {Set<string>}
 */
export function activeHiddenMissionProjectIds(projects, prefs) {
  return prefs?.hidePersonal === true ? hiddenMissionProjectIds(projects, prefs) : new Set();
}

/**
 * @param {ReadonlyArray<WorkspaceProject>} projects
 * @param {WorkspacePrefs | null | undefined} prefs
 * @param {string} projectId
 * @returns {{ hidden: boolean; hidePersonal: boolean; hiddenProjects: string[] }}
 */
export function toggleHiddenMissionProject(projects, prefs, projectId) {
  const cur = activeHiddenMissionProjectIds(projects, prefs);
  const hidden = !cur.has(projectId);
  if (hidden) {
    cur.add(projectId);
  } else {
    cur.delete(projectId);
  }
  return { hidden, hidePersonal: cur.size > 0, hiddenProjects: [...cur] };
}

/**
 * @param {Record<string, unknown>} ui
 * @param {string} key
 * @param {ReadonlyArray<string>} validValues
 * @returns {string}
 */
export function resolveActiveFilter(ui, key, validValues) {
  const raw = ui[key];
  return typeof raw === 'string' && validValues.includes(raw) ? raw : '';
}

/**
 * @param {ReadonlyArray<WorkspaceTask>} tasks
 * @returns {WorkspaceTask[]}
 */
export const latestShipped = tasks => tasks.filter(t => t.status === 'done').sort((a, b) => completedTime(b) - completedTime(a));

/**
 * @param {ReadonlyArray<WorkspaceTask>} sortedTasks
 * @param {string} status
 * @param {string} [sort]
 * @returns {WorkspaceTask[]}
 */
export function boardColumn(sortedTasks, status, sort = 'manual') {
  const column = sortedTasks.filter(t => t.status === status);
  return status === 'done' && (sort === 'manual' || sort === 'priority') ? column.sort((a, b) => completedTime(b) - completedTime(a)) : column;
}

/**
 * @param {WorkspaceData} data
 * @returns {Map<string, { project: WorkspaceProject; open: number; claimed: boolean }>}
 */
export function projectWork(data) {
  const work = new Map(visibleProjectsOf(data).map(p => [p.id, { project: p, open: 0, claimed: false }]));
  for (const t of data.tasks) {
    const w = work.get(t.project);
    if (!w || t.archived === true) {
      continue;
    }
    if (!isClosedStatus(t.status)) {
      w.open++;
    }
    if (isClaimActive(t)) {
      w.claimed = true;
    }
  }
  return work;
}

/**
 * @param {WorkspaceData} data
 * @param {boolean | WorkspacePrefs | null} [prefsOrHide]
 * @param {number} [now]
 * @returns {{ active: WorkspaceTask[]; needs: WorkspaceNotif[]; ready: WorkspaceTask[]; shipped: WorkspaceTask[]; byId: Map<string, WorkspaceTask> }}
 */
export function missionLanes(data, prefsOrHide = false, now = Date.now()) {
  /** @type {WorkspacePrefs} */
  const prefs = typeof prefsOrHide === 'boolean' ? { hidePersonal: prefsOrHide } : (prefsOrHide ?? {});
  const visible = visibleProjectsOf(data);
  const hidden = activeHiddenMissionProjectIds(visible, prefs);
  const projects = new Set(visible.filter(p => !hidden.has(p.id)).map(p => p.id));
  const tasks = data.tasks.filter(t => projects.has(t.project) && t.archived !== true);
  const byId = new Map(tasks.map(t => [t.id, t]));
  const needs = queryInbox(data, { type: 'blocker,mention', unread: true }).filter(n => {
    if (typeof n.task === 'string' && n.task.length > 0) {
      return byId.has(n.task);
    }
    return typeof n.project !== 'string' || n.project.length === 0 || projects.has(n.project);
  });
  const ready = tasks
    .filter(t => isTaskReady(data, t, now))
    .sort((a, b) => {
      const prioDiff = (PR[b.priority ?? '']?.w ?? 0) - (PR[a.priority ?? '']?.w ?? 0);
      return prioDiff !== 0 ? prioDiff : (b.updated ?? 0) - (a.updated ?? 0);
    });
  const active = tasks.filter(t => ['progress', 'review'].includes(t.status) || isClaimActive(t, now)).sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
  const shipped = latestShipped(tasks);
  return { active, needs, ready, shipped, byId };
}

/**
 * @param {NeedsInboxControllerOptions} options
 */
export function createNeedsInboxController({ getData, getRev, getRoute, isEnabled, fetchOlder, patchRead, onUpdate }) {
  /** @type {number | undefined} */
  let revision;
  /** @type {number | undefined} */
  let failedAtRev;
  let loading = false;
  let generation = 0;
  /** @type {WorkspaceNotif[]} */
  let older = [];
  const partialInbox = () => isEnabled() && (getData().unreadInboxCount ?? 0) > getData().notifs.filter(n => n.read !== true).length;
  return {
    partialInbox,
    /** @returns {WorkspaceData} */
    needsInboxData() {
      const data = getData();
      if (!partialInbox()) {
        return data;
      }
      const recent = new Set(data.notifs.map(n => n.id));
      return { ...data, notifs: [...data.notifs, ...older.filter(n => !recent.has(n.id))] };
    },
    /** @returns {string} */
    inboxCoverage() {
      if (!partialInbox()) {
        return '';
      }
      if (failedAtRev === getRev()) {
        return 'Showing recent inbox items';
      }
      return revision !== getRev() || loading ? 'Checking older inbox items…' : '';
    },
    /** @param {AbortSignal} [signal] @returns {Promise<void>} */
    async load(signal) {
      /** @returns {boolean} */
      const aborted = () => signal?.aborted === true;
      if (getRoute() !== 'home') {
        failedAtRev = undefined;
        return;
      }
      const targetRev = getRev();
      if (aborted() || !partialInbox() || loading || revision === targetRev || failedAtRev === targetRev) {
        return;
      }
      const started = generation;
      const isCurrent = () => !aborted() && started === generation && targetRev === getRev();
      loading = true;
      try {
        const page = await fetchOlder(signal);
        if (isCurrent()) {
          older = page;
          revision = targetRev;
          failedAtRev = undefined;
        }
      } catch {
        if (isCurrent()) {
          failedAtRev = targetRev;
        }
      } finally {
        loading = false;
        if (!aborted() && getRoute() === 'home') {
          await onUpdate?.();
        }
      }
    },
    /**
     * @param {string} id
     * @param {AbortSignal} [signal]
     * @returns {Promise<void>}
     */
    async dismissOlder(id, signal) {
      await patchRead(id, signal);
      signal?.throwIfAborted();
      generation++;
      older = older.filter(n => n.id !== id);
      await onUpdate?.();
    },
  };
}
