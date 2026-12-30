import { DAY, esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { visibleProjectsOf } from '../core/domain/lookups.js';
import { completedTime } from '../core/domain/query.js';
import { S, pColor, proj } from '../core/store.js';
import { agentBadge } from '../ui/helpers.js';
import { prLink } from '../ui/execution.js';
import { workRow } from '../components/work-row.js';
import { inboxCoverage, needsInboxData } from '../features/needs-inbox.js';
import { hiddenMissionProjectIds, missionLanes } from '../features/mission-control.js';

/**
 * @typedef {import('../../types/fork-domain.js').WorkspaceNotif} WorkspaceNotif
 * @typedef {import('../../types/fork-domain.js').WorkspaceTask} WorkspaceTask
 */

/**
 * @param {string} title
 * @param {string} icon
 * @param {ReadonlyArray<string>} items
 * @param {string} emptyText
 * @param {string} [end]
 * @param {string} [cls]
 * @param {number} [total]
 * @returns {string}
 */
function section(title, icon, items, emptyText, end = '', cls = '', total = items.length) {
  const body = items.length > 0 ? items.join('') : `<p class="mc-empty">${emptyText}</p>`;
  return `<section class="mc-section ${cls}"><header><h2>${ic(icon, 16)}${title}</h2><span class="cnt">${total}</span>${end}</header>${body}</section>`;
}

/**
 * @param {ReadonlySet<string>} hiddenIds
 * @returns {string}
 */
function hiddenProjectLabel(hiddenIds) {
  if (hiddenIds.size === 1) {
    const [firstId] = hiddenIds;
    return proj(firstId)?.name ?? 'project';
  }
  if (hiddenIds.size > 1) {
    return `${hiddenIds.size} projects`;
  }
  return 'personal projects';
}

/**
 * @param {WorkspaceNotif} n
 * @param {WorkspaceTask | undefined} t
 * @returns {{ title: string; reason: string; summary: string }}
 */
function needsRowCopy(n, t) {
  const text = n.text ?? '';
  const title = t?.title ?? text;
  const reason = t && text.length > 0 && text !== t.title ? text : '';
  const snippet = n.snippet ?? '';
  const summary = snippet.length > 0 && snippet !== t?.title && snippet !== text ? snippet : '';
  return { title, reason, summary };
}

/**
 * @param {WorkspaceNotif} n
 * @param {ReadonlyMap<string, WorkspaceTask>} byId
 * @returns {string}
 */
function needsRowHtml(n, byId) {
  const t = typeof n.task === 'string' && n.task.length > 0 ? byId.get(n.task) : undefined;
  const p = t ? proj(t.project) : proj(n.project);
  const { title, reason, summary } = needsRowCopy(n, t);
  const projectMark = p ? `<span class="project-mark" style="--c:${pColor(p)}">${esc(p.name)}</span>` : '';
  const keyText = t?.key ?? p?.key ?? 'Workspace';
  const reasonHtml = reason.length > 0 ? `<span>${esc(reason)}</span>` : '';
  const openAttrs = t ? `data-a="openTask" data-id="${esc(t.id)}"` : 'data-a="go" data-r="inbox"';
  const summaryHtml = summary.length > 0 ? `<div class="work-summary">${esc(summary)}</div>` : '';
  const prsHtml = (t?.prs ?? []).map(pr => prLink(pr)).join('');
  return `<div class="work-row"><div class="work-main"><div class="work-context">${projectMark}<span class="mono">${esc(keyText)}</span>${reasonHtml}${agentBadge(n.agent)}</div><button class="work-title" ${openAttrs}>${esc(title)}</button>${summaryHtml}</div><div class="work-meta">${prsHtml}<button class="btn btn-ghost btn-sm" data-a="dismissNeeds" data-id="${esc(n.id)}">Dismiss</button></div></div>`;
}

/** @returns {string} */
export function pageHome() {
  const inboxData = needsInboxData();
  const hiddenIds = hiddenMissionProjectIds(visibleProjectsOf(inboxData), S.prefs);
  const hiding = S.prefs.hidePersonal === true && hiddenIds.size > 0;
  const hiddenLabel = hiddenProjectLabel(hiddenIds);
  const hideLabel = hiding ? `${hiddenLabel} hidden` : `Hide ${hiddenLabel}`;
  const { active, needs, ready, shipped, byId } = missionLanes(inboxData, S.prefs);
  const weekAgo = Date.now() - 7 * DAY;
  /** @type {Array<readonly [string, number, string]>} */
  const metrics = [
    ['Active', active.length, 'active'],
    ['Needs you', needs.length, 'needs'],
    ['Ready', ready.length, 'ready'],
    ['Shipped 7d', shipped.filter(t => completedTime(t) >= weekAgo).length, 'shipped'],
  ];
  const coverage = inboxCoverage();
  const toggle = S.ui['allReady'] === 'yes';
  const needsAll = S.ui['showNeeds'] === 'all';
  const needsEnd =
    needs.length > 5
      ? `<button class="section-link" aria-expanded="${needsAll}" data-a="set" data-k="showNeeds" data-v="${needsAll ? 'few' : 'all'}">${needsAll ? 'Show latest 5' : `Show all ${needs.length}`}</button>`
      : '';
  const needsSection =
    needs.length > 0
      ? section(
          'Needs you',
          'octagon-alert',
          (needsAll ? needs : needs.slice(0, 5)).map(n => needsRowHtml(n, byId)),
          '',
          needsEnd,
          'attention',
          needs.length,
        )
      : '';
  const readyEnd =
    ready.length > 15
      ? `<button class="section-link" aria-expanded="${toggle}" data-a="set" data-k="allReady" data-v="${toggle ? 'no' : 'yes'}">${toggle ? 'Show top 15' : `Show all ${ready.length} ready tasks`}</button>`
      : '';
  return `<div class="page wide mission"><div class="ph"><div><div class="mc-kicker">Workspace / Operations</div><h1>Mission Control</h1></div><div class="acts"><button class="btn btn-secondary" aria-pressed="${hiding}" data-a="togglePersonal">${ic(hiding ? 'check' : 'list-filter', 14)}${esc(hideLabel)}</button><button class="btn btn-primary" data-a="newTask">${ic('plus', 14)}New task</button></div></div>
  <div class="mc-metrics">${metrics.map(([label, n, cls]) => `<div class="metric ${cls}"><span>${label}</span><b>${n}</b></div>`).join('')}</div>
  ${coverage.length > 0 ? `<p class="faint">${coverage}</p>` : ''}
  ${needsSection}
  ${section(
    'Active execution',
    'activity',
    active.map(t => workRow(t, 'active')),
    'No active claims or tasks in progress or review.',
  )}
  ${section(
    'Ready queue',
    'list-checks',
    (toggle ? ready : ready.slice(0, 15)).map(t => workRow(t, 'ready')),
    'No unblocked tasks are waiting.',
    readyEnd,
    '',
    ready.length,
  )}
  ${section(
    'Recently shipped',
    'circle-check',
    shipped.slice(0, 12).map(t => workRow(t, 'shipped')),
    'Completed tasks will appear here.',
    '<button class="section-link" data-a="go" data-r="shipped">View all shipped →</button>',
    '',
    shipped.length,
  )}
  </div>`;
}
