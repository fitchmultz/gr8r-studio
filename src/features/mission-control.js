import { PR, isClosedStatus } from '../core/constants.js';
import { isClaimActive, isTaskReady, projectLastAt, queryInbox, visibleProjectsOf } from '../core/domain.js';

export const completedTime = t => t.completedAt || t.updated || 0;
export const recentProject = (p, data) => (data ? projectLastAt(data, p) : typeof p.last === 'number' ? p.last : 0);

const DEFAULT_PERSONAL_PROJECT_RE = /\b(finance|personal)\b/i;

export function hiddenMissionProjectIds(projects, prefs) {
  const configured = Array.isArray(prefs?.hiddenProjects) ? prefs.hiddenProjects : [];
  if (configured.length) {
    const set = new Set(configured);
    return new Set(projects.filter(p => set.has(p.id) || set.has(p.key)).map(p => p.id));
  }
  return new Set(projects.filter(p => p.key === 'FIN' || DEFAULT_PERSONAL_PROJECT_RE.test(p.name || '')).map(p => p.id));
}

export function activeHiddenMissionProjectIds(projects, prefs) {
  return prefs?.hidePersonal ? hiddenMissionProjectIds(projects, prefs) : new Set();
}

export function toggleHiddenMissionProject(projects, prefs, projectId) {
  const cur = activeHiddenMissionProjectIds(projects, prefs);
  const hidden = !cur.has(projectId);
  if (hidden) cur.add(projectId);
  else cur.delete(projectId);
  return { hidden, hidePersonal: cur.size > 0, hiddenProjects: [...cur] };
}

export function resolveActiveFilter(ui, key, validValues) {
  const cur = ui[key] || '';
  if (!cur) return '';
  if (validValues.includes(cur)) return cur;
  ui[key] = '';
  return '';
}

export const latestShipped = tasks => tasks.filter(t => t.status === 'done').sort((a, b) => completedTime(b) - completedTime(a));

export function boardColumn(sortedTasks, status, sort = 'manual') {
  const column = sortedTasks.filter(t => t.status === status);
  return status === 'done' && (sort === 'manual' || sort === 'priority') ? column.sort((a, b) => completedTime(b) - completedTime(a)) : column;
}

export function projectWork(data) {
  const work = new Map(visibleProjectsOf(data).map(p => [p.id, { project: p, open: 0, claimed: false }]));
  for (const t of data.tasks) {
    const w = work.get(t.project);
    if (!w || t.archived) continue;
    if (!isClosedStatus(t.status)) w.open++;
    if (isClaimActive(t)) w.claimed = true;
  }
  return work;
}

export function missionLanes(data, prefsOrHide = false, now = Date.now()) {
  const prefs = typeof prefsOrHide === 'boolean' ? { hidePersonal: prefsOrHide } : prefsOrHide || {};
  const visible = visibleProjectsOf(data);
  const hidden = activeHiddenMissionProjectIds(visible, prefs);
  const projects = new Set(visible.filter(p => !hidden.has(p.id)).map(p => p.id));
  const tasks = data.tasks.filter(t => projects.has(t.project) && !t.archived);
  const byId = new Map(tasks.map(t => [t.id, t]));
  const needs = queryInbox(data, { type: 'blocker,mention', unread: true }).filter(n => (n.task ? byId.has(n.task) : !n.project || projects.has(n.project)));
  const ready = tasks.filter(t => isTaskReady(data, t, now)).sort((a, b) => (PR[b.priority]?.w || 0) - (PR[a.priority]?.w || 0) || b.updated - a.updated);
  const active = tasks.filter(t => ['progress', 'review'].includes(t.status) || isClaimActive(t, now)).sort((a, b) => b.updated - a.updated);
  const shipped = latestShipped(tasks);
  return { active, needs, ready, shipped, byId };
}

export function createNeedsInboxController({ getData, getRev, getRoute, isEnabled, fetchOlder, patchRead, onUpdate }) {
  let revision,
    failedAtRev,
    loading = false,
    older = [];
  const partialInbox = () => Boolean(isEnabled()) && getData().unreadInboxCount > getData().notifs.filter(n => !n.read).length;
  return {
    partialInbox,
    needsInboxData() {
      const data = getData();
      if (!partialInbox()) return data;
      const recent = new Set(data.notifs.map(n => n.id));
      return { ...data, notifs: [...data.notifs, ...older.filter(n => !recent.has(n.id))] };
    },
    inboxCoverage() {
      if (!partialInbox()) return '';
      if (failedAtRev === getRev()) return 'Showing recent inbox items';
      return revision !== getRev() || loading ? 'Checking older inbox items…' : '';
    },
    async load() {
      if (getRoute() !== 'home') {
        failedAtRev = undefined;
        return;
      }
      const targetRev = getRev();
      if (!partialInbox() || loading || revision === targetRev || failedAtRev === targetRev) return;
      loading = true;
      try {
        older = await fetchOlder();
        revision = targetRev;
        failedAtRev = undefined;
      } catch {
        failedAtRev = targetRev;
      } finally {
        loading = false;
        if (getRoute() === 'home') onUpdate?.();
      }
    },
    async dismissOlder(id) {
      await patchRead(id);
      older = older.filter(n => n.id !== id);
      onUpdate?.();
    },
  };
}
