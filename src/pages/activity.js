/* ---------- ACTIVITY ---------- */
import { dayBucket } from '../core/utils.js';
import { D, S, hasMoreFeed, proj, remainingFeedCount, task } from '../core/store.js';
import { canSeeProject, visibleProjectsOf } from '../core/domain/lookups.js';
import { activeFilter, filterSelect } from '../ui/execution.js';
import { empty } from '../ui/helpers.js';
import { actHtml } from '../components/task-list.js';

/**
 * @typedef {import('../../types/fork-domain.js').WorkspaceActivity} WorkspaceActivity
 */

const STATUS_VERB_RE = /moved|completed|canceled|reopened|claimed|reclaimed|released/;

/** @type {ReadonlyArray<readonly [string, string]>} */
const ACTIVITY_TABS = [
  ['all', 'All'],
  ['status', 'Status changes'],
  ['comments', 'Comments'],
  ['projects', 'Projects'],
];

/**
 * @param {WorkspaceActivity} a
 * @returns {boolean}
 */
function isVisibleActivity(a) {
  const project = proj(a.project);
  if (project && !canSeeProject(D(), project)) {
    return false;
  }
  const t = typeof a.task === 'string' && a.task.length > 0 ? task(a.task) : undefined;
  const taskProject = t ? proj(t.project) : undefined;
  if (taskProject && !canSeeProject(D(), taskProject)) {
    return false;
  }
  return true;
}

/**
 * @param {WorkspaceActivity} a
 * @param {string} filter
 * @returns {boolean}
 */
function matchesActivityFilter(a, filter) {
  const verb = a.verb ?? '';
  if (filter === 'comments') {
    return verb.includes('comment');
  }
  if (filter === 'status') {
    return STATUS_VERB_RE.test(verb);
  }
  if (filter === 'projects') {
    return verb.includes('project');
  }
  return true;
}

/**
 * @param {ReadonlyArray<WorkspaceActivity>} items
 * @returns {Map<string, WorkspaceActivity[]>}
 */
function groupActivityByDay(items) {
  /** @type {Map<string, WorkspaceActivity[]>} */
  const buckets = new Map();
  for (const a of items) {
    const bucket = dayBucket(a.at ?? 0);
    const list = buckets.get(bucket) ?? [];
    list.push(a);
    buckets.set(bucket, list);
  }
  return buckets;
}

/**
 * @param {ReadonlyArray<WorkspaceActivity>} items
 * @param {boolean} filtered
 * @param {boolean} hasMore
 * @returns {string}
 */
function activityBodyHtml(items, filtered, hasMore) {
  if (items.length > 0) {
    return [...groupActivityByDay(items)]
      .map(([k, list]) => `<div class="day-h">${k}</div><div class="feed lined">${list.map(a => actHtml(a, { proj: true })).join('')}</div>`)
      .join('');
  }
  if (filtered) {
    const text = hasMore
      ? 'Older history may match. Load older activity, or clear filters to see everything loaded.'
      : 'Try different filters or clear them to see all activity.';
    return empty(
      'search-x',
      'No activity matches these filters',
      text,
      '<button class="btn btn-secondary btn-sm" data-a="clearActFilters">Clear filters</button>',
    );
  }
  return empty('activity', 'No activity yet', 'Changes to tasks and projects will appear here.');
}

/** @returns {string} */
export function pageActivity() {
  const rawFilter = S.ui['actFilter'];
  const f = typeof rawFilter === 'string' && rawFilter.length > 0 ? rawFilter : 'all';
  const projects = visibleProjectsOf(D());
  let items = D().activity.filter(isVisibleActivity);
  const agents = [...new Set(items.map(a => a.agent).filter(/** @returns {a is string} */ a => typeof a === 'string' && a.length > 0))].sort((a, b) =>
    a.localeCompare(b),
  );
  const actAgent = activeFilter('actAgent', agents);
  const actProject = activeFilter(
    'actProject',
    projects.map(p => p.id),
  );
  if (actAgent.length > 0) {
    items = items.filter(a => a.agent === actAgent);
  }
  if (actProject.length > 0) {
    items = items.filter(a => a.project === actProject);
  }
  if (f !== 'all') {
    items = items.filter(a => matchesActivityFilter(a, f));
  }
  items.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const hasMore = hasMoreFeed('activity');
  const filtered = f !== 'all' || actAgent.length > 0 || actProject.length > 0;
  /** @type {Array<readonly [string, string]>} */
  const agentOpts = agents.map(a => [a, a]);
  /** @type {Array<readonly [string, string]>} */
  const projectOpts = projects.map(p => [p.id, p.name]);
  const tabsHtml = ACTIVITY_TABS.map(
    ([k, n]) => `<button class="${f === k ? 'on' : ''}" aria-pressed="${f === k}" data-a="set" data-k="actFilter" data-v="${k}">${n}</button>`,
  ).join('');
  const loadMoreHtml = hasMore
    ? `<div style="margin-top:14px;text-align:center"><button class="btn btn-secondary btn-sm" data-a="loadMoreActivity">Load older activity (${remainingFeedCount('activity')} remaining)</button></div>`
    : '';
  return `<div class="page" style="max-width:820px">
    <div class="ph"><div><h1>Activity</h1><p>Recent changes across the workspace.</p></div></div>
    <div class="row" style="gap:8px;margin-bottom:6px;flex-wrap:wrap"><div class="seg" role="group" aria-label="Activity type">${tabsHtml}</div>
    ${filterSelect('Agent', 'actAgent', agentOpts, actAgent)}${filterSelect('Project', 'actProject', projectOpts, actProject)}</div>
    ${activityBodyHtml(items, filtered, hasMore)}
    ${loadMoreHtml}
  </div>`;
}
