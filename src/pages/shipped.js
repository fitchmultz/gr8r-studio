import { dayBucket, esc, workspaceDate } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { isTaskPrUrl } from '../core/domain/links.js';
import { visibleProjectsOf } from '../core/domain/lookups.js';
import { completedTime } from '../core/domain/query.js';
import { D, S } from '../core/store.js';
import { activeFilter, filterSelect, readTaskReceipt, taskLink } from '../ui/execution.js';
import { empty } from '../ui/helpers.js';
import { latestShipped } from '../features/mission-control.js';
import { workRow } from '../components/work-row.js';

/**
 * @typedef {import('../../types/fork-domain.js').WorkspaceTask} WorkspaceTask
 */

/**
 * @param {WorkspaceTask} t
 * @returns {string}
 */
function receiptAgent(t) {
  return readTaskReceipt(t.receipt)?.agent ?? '';
}

/**
 * @param {WorkspaceTask} t
 * @returns {string}
 */
function receiptSummary(t) {
  return readTaskReceipt(t.receipt)?.summary ?? '';
}

/**
 * @param {ReadonlyArray<WorkspaceTask>} records
 * @returns {Map<string, WorkspaceTask[]>}
 */
function buildFollowUps(records) {
  /** @type {Map<string, WorkspaceTask[]>} */
  const followUps = new Map();
  for (const t of records) {
    if (typeof t.discoveredFrom !== 'string' || t.discoveredFrom.length === 0) {
      continue;
    }
    const list = followUps.get(t.discoveredFrom) ?? [];
    list.push(t);
    followUps.set(t.discoveredFrom, list);
  }
  return followUps;
}

/**
 * @param {number} time
 * @returns {string}
 */
function shippedDayLabel(time) {
  const bucket = dayBucket(time);
  if (bucket === 'Earlier') {
    return workspaceDate(time).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  }
  return bucket === 'This week' ? 'Earlier this week' : bucket;
}

/**
 * @param {ReadonlyArray<WorkspaceTask>} tasks
 * @returns {Map<string, WorkspaceTask[]>}
 */
function groupShippedByDay(tasks) {
  /** @type {Map<string, WorkspaceTask[]>} */
  const groups = new Map();
  for (const t of tasks) {
    const day = shippedDayLabel(completedTime(t));
    const list = groups.get(day) ?? [];
    list.push(t);
    groups.set(day, list);
  }
  return groups;
}

/**
 * @param {string} pr
 * @returns {string}
 */
function receiptPrUrl(pr) {
  if (isTaskPrUrl(pr)) {
    return pr;
  }
  const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(pr.trim());
  if (!match) {
    return '';
  }
  const repo = match[1];
  const number = match[2];
  if (repo === undefined || number === undefined) {
    return '';
  }
  const url = `https://github.com/${repo}/pull/${number}`;
  return isTaskPrUrl(url) ? url : '';
}

/**
 * @param {WorkspaceTask} t
 * @param {Map<string, WorkspaceTask[]>} followUps
 * @returns {string}
 */
function shippedRowExtra(t, followUps) {
  const receipt = readTaskReceipt(t.receipt);
  const commit = receipt?.commit ?? '';
  const verified = receipt?.verified ?? '';
  const pr = receipt?.pr ?? '';
  const follows = followUps.get(t.id) ?? [];
  const commitHtml = commit.length > 0 ? `<code title="Commit: ${esc(commit)}">${ic('git-commit-horizontal', 12)}${esc(commit.slice(0, 12))}</code>` : '';
  const verifiedHtml = verified.length > 0 ? `<span>${ic('check-check', 12)} ${esc(verified)}</span>` : '';
  const prUrl = pr.length > 0 ? receiptPrUrl(pr) : '';
  let prHtml = '';
  if (prUrl.length > 0) {
    prHtml = `<span><a class="link" href="${esc(prUrl)}" target="_blank" rel="noopener noreferrer">PR ${esc(pr)}</a></span>`;
  } else if (pr.length > 0) {
    prHtml = `<span>PR ${esc(pr)}</span>`;
  }
  const followsHtml = follows.length > 0 ? `Follow-ups: ${follows.map(taskLink).join(' ')}` : '';
  return `<div class="receipt-facts">${commitHtml}${verifiedHtml}${prHtml}${followsHtml}</div>`;
}

/** @returns {string} */
export function pageShipped() {
  const projects = visibleProjectsOf(D());
  const ids = new Set(projects.map(p => p.id));
  const records = D().tasks.filter(t => t.archived !== true && ids.has(t.project));
  const shipped = latestShipped(records);
  const followUps = buildFollowUps(records);
  const agents = [...new Set(shipped.map(receiptAgent).filter(a => a.length > 0))].sort((a, b) => a.localeCompare(b));
  const shipProject = activeFilter('shipProject', [...ids]);
  const shipAgent = activeFilter('shipAgent', agents);
  const rawQuery = typeof S.ui['shipQ'] === 'string' ? S.ui['shipQ'] : '';
  const q = rawQuery.trim().toLowerCase();
  const tasks = shipped.filter(
    t =>
      (shipProject.length === 0 || t.project === shipProject) &&
      (shipAgent.length === 0 || receiptAgent(t) === shipAgent) &&
      (q.length === 0 || [t.key, t.title, receiptSummary(t)].some(v => v.toLowerCase().includes(q))),
  );
  const groups = groupShippedByDay(tasks);
  /** @type {Array<readonly [string, string]>} */
  const projectOpts = projects.map(p => [p.id, p.name]);
  /** @type {Array<readonly [string, string]>} */
  const agentOpts = agents.map(a => [a, a]);
  const sections = [...groups]
    .map(
      ([day, list]) =>
        `<section class="mc-section"><header><h2>${day}</h2><span class="cnt">${list.length}</span></header>${list
          .map(t => workRow(t, 'shipped', shippedRowExtra(t, followUps)))
          .join('')}</section>`,
    )
    .join('');
  const body = sections.length > 0 ? sections : empty('circle-check', 'No shipped tasks', 'Completed tasks matching these filters appear here.');
  return `<div class="page wide mission"><div class="ph"><div><div class="mc-kicker">Workspace / Execution log</div><h1>Shipped</h1><p>Completed work, verification, and follow-ups.</p></div></div>
  <div class="mc-filters"><div class="inwrap">${ic('search', 13)}<input id="shipped-q" class="input search-sm" data-in="missionFilter" data-k="shipQ" aria-label="Search shipped tasks" placeholder="Search shipped tasks" value="${esc(rawQuery)}"></div>${filterSelect(
    'Project',
    'shipProject',
    projectOpts,
    shipProject,
  )}${filterSelect('Agent', 'shipAgent', agentOpts, shipAgent)}<span class="faint">${tasks.length} shipped</span></div>
  ${body}</div>`;
}
