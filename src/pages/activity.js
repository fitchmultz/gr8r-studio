/* ---------- ACTIVITY ---------- */
import { dayBucket } from '../core/utils.js';
import { D, S, hasMoreFeed, proj, remainingFeedCount, task } from '../core/store.js';
import { canSeeProject, visibleProjectsOf } from '../core/domain.js';
import { activeFilter, filterSelect } from '../ui/execution.js';
import { empty } from '../ui/helpers.js';
import { actHtml } from '../components/task-list.js';

export function pageActivity() {
  const f = S.ui.actFilter || 'all';
  const projects = visibleProjectsOf(D());
  let as = D().activity.filter(a => {
    if (proj(a.project) && !canSeeProject(D(), proj(a.project))) return false;
    const t = a.task ? task(a.task) : null;
    if (t && proj(t.project) && !canSeeProject(D(), proj(t.project))) return false;
    return true;
  });
  const agents = [...new Set(as.map(a => a.agent).filter(Boolean))].sort();
  const actAgent = activeFilter('actAgent', agents);
  const actProject = activeFilter(
    'actProject',
    projects.map(p => p.id),
  );
  if (actAgent) as = as.filter(a => a.agent === actAgent);
  if (actProject) as = as.filter(a => a.project === actProject);
  if (f !== 'all')
    as = as.filter(a =>
      f === 'comments'
        ? a.verb.includes('comment')
        : f === 'status'
          ? /moved|completed|canceled|reopened|claimed|reclaimed|released/.test(a.verb)
          : f === 'projects'
            ? a.verb.includes('project')
            : true,
    );
  as.sort((a, b) => b.at - a.at);
  const hasMore = hasMoreFeed('activity');
  const filtered = f !== 'all' || Boolean(actAgent) || Boolean(actProject);
  const b = {};
  as.forEach(a => (b[dayBucket(a.at)] ||= []).push(a));
  return `<div class="page" style="max-width:820px">
    <div class="ph"><div><h1>Activity</h1><p>Recent changes across the workspace.</p></div></div>
    <div class="row" style="gap:8px;margin-bottom:6px;flex-wrap:wrap"><div class="seg" role="group" aria-label="Activity type">${[
      ['all', 'All'],
      ['status', 'Status changes'],
      ['comments', 'Comments'],
      ['projects', 'Projects'],
    ]
      .map(([k, n]) => `<button class="${f === k ? 'on' : ''}" aria-pressed="${f === k}" data-a="set" data-k="actFilter" data-v="${k}">${n}</button>`)
      .join('')}</div>
    ${filterSelect(
      'Agent',
      'actAgent',
      agents.map(a => [a, a]),
      actAgent,
    )}${filterSelect(
      'Project',
      'actProject',
      projects.map(p => [p.id, p.name]),
      actProject,
    )}</div>
    ${
      as.length
        ? Object.entries(b)
            .map(([k, list]) => `<div class="day-h">${k}</div><div class="feed lined">${list.map(a => actHtml(a, { proj: true })).join('')}</div>`)
            .join('')
        : filtered
          ? empty(
              'search-x',
              'No activity matches these filters',
              hasMore
                ? 'Older history may match. Load older activity, or clear filters to see everything loaded.'
                : 'Try different filters or clear them to see all activity.',
              `<button class="btn btn-secondary btn-sm" data-a="clearActFilters">Clear filters</button>`,
            )
          : empty('activity', 'No activity yet', 'Changes to tasks and projects will appear here.')
    }
    ${hasMore ? `<div style="margin-top:14px;text-align:center"><button class="btn btn-secondary btn-sm" data-a="loadMoreActivity">Load older activity (${remainingFeedCount('activity')} remaining)</button></div>` : ''}
  </div>`;
}
