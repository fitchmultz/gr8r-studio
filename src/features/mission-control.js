import { PR, isClosedStatus } from '../core/constants.js';
import { isClaimActive, isTaskReady, queryInbox, visibleProjectsOf } from '../core/domain.js';

export const completedTime = t => t.completedAt || t.updated || 0;
export const recentProject = p => (typeof p.last === 'number' ? p.last : 0);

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

export function missionLanes(data, hidePersonal, now = Date.now()) {
  const projects = new Set(
    visibleProjectsOf(data)
      .filter(p => !(hidePersonal && p.key === 'FIN'))
      .map(p => p.id),
  );
  const tasks = data.tasks.filter(t => projects.has(t.project) && !t.archived);
  const byId = new Map(tasks.map(t => [t.id, t]));
  const needs = queryInbox(data, { type: 'blocker,mention', unread: true }).filter(n => (n.task ? byId.has(n.task) : !n.project || projects.has(n.project)));
  const ready = tasks.filter(t => isTaskReady(data, t, now)).sort((a, b) => (PR[b.priority]?.w || 0) - (PR[a.priority]?.w || 0) || b.updated - a.updated);
  const active = tasks.filter(t => ['progress', 'review'].includes(t.status) || isClaimActive(t, now)).sort((a, b) => b.updated - a.updated);
  const shipped = latestShipped(tasks);
  return { active, needs, ready, shipped, byId };
}
