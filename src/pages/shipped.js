import { dayBucket, esc, workspaceDate } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { visibleProjectsOf } from '../core/domain.js';
import { D, S } from '../core/store.js';
import { activeFilter, filterSelect, taskLink } from '../ui/execution.js';
import { empty } from '../ui/helpers.js';
import { completedTime, latestShipped } from '../features/mission-control.js';
import { workRow } from '../components/work-row.js';

export function pageShipped() {
  const projects = visibleProjectsOf(D());
  const ids = new Set(projects.map(p => p.id));
  const records = D().tasks.filter(t => !t.archived && ids.has(t.project));
  const shipped = latestShipped(records);
  const followUps = new Map();
  for (const t of records) {
    if (!t.discoveredFrom) continue;
    if (!followUps.has(t.discoveredFrom)) followUps.set(t.discoveredFrom, []);
    followUps.get(t.discoveredFrom).push(t);
  }
  const agents = [...new Set(shipped.map(t => t.receipt?.agent).filter(Boolean))].sort();
  const shipProject = activeFilter('shipProject', [...ids]);
  const shipAgent = activeFilter('shipAgent', agents);
  const q = (S.ui.shipQ || '').trim().toLowerCase();
  const tasks = shipped.filter(
    t =>
      (!shipProject || t.project === shipProject) &&
      (!shipAgent || t.receipt?.agent === shipAgent) &&
      (!q || [t.key, t.title, t.receipt?.summary].some(v => v?.toLowerCase().includes(q))),
  );
  const groups = new Map();
  for (const t of tasks) {
    const time = completedTime(t),
      bucket = dayBucket(time);
    const day =
      bucket === 'Earlier'
        ? workspaceDate(time).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })
        : bucket === 'This week'
          ? 'Earlier this week'
          : bucket;
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push(t);
  }
  return `<div class="page wide mission"><div class="ph"><div><div class="mc-kicker">Workspace / Execution log</div><h1>Shipped</h1><p>Completed work, verification, and follow-ups.</p></div></div>
  <div class="mc-filters"><div class="inwrap">${ic('search', 13)}<input id="shipped-q" class="input search-sm" data-in="missionFilter" data-k="shipQ" aria-label="Search shipped tasks" placeholder="Search shipped tasks" value="${esc(S.ui.shipQ || '')}"></div>${filterSelect(
    'Project',
    'shipProject',
    projects.map(p => [p.id, p.name]),
    shipProject,
  )}${filterSelect(
    'Agent',
    'shipAgent',
    agents.map(a => [a, a]),
    shipAgent,
  )}<span class="faint">${tasks.length} shipped</span></div>
  ${
    [...groups]
      .map(
        ([day, list]) =>
          `<section class="mc-section"><header><h2>${day}</h2><span class="cnt">${list.length}</span></header>${list
            .map(t => {
              const r = t.receipt,
                follows = followUps.get(t.id) || [];
              return workRow(
                t,
                'shipped',
                `<div class="receipt-facts">${r?.commit ? `<code title="Commit: ${esc(r.commit)}">${ic('git-commit-horizontal', 12)}${esc(String(r.commit).slice(0, 12))}</code>` : ''}${r?.verified ? `<span>${ic('check-check', 12)} ${esc(r.verified)}</span>` : ''}${r?.pr ? `<span>PR ${esc(r.pr)}</span>` : ''}${follows.length ? `Follow-ups: ${follows.map(taskLink).join(' ')}` : ''}</div>`,
              );
            })
            .join('')}</section>`,
      )
      .join('') || empty('circle-check', 'No shipped tasks', 'Completed tasks matching these filters appear here.')
  }</div>`;
}
