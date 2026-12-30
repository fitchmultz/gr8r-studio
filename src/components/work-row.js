import { ago, esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { isClaimActive } from '../core/domain/lookups.js';
import { completedTime } from '../core/domain/query.js';
import { pColor, proj } from '../core/store.js';
import { agentBadge, av, dueHtml, prPill, stPill } from '../ui/helpers.js';
import { prLink, readTaskReceipt } from '../ui/execution.js';

/**
 * @typedef {import('../../types/fork-domain.js').Subtask} Subtask
 * @typedef {import('../../types/fork-domain.js').WorkspaceTask} WorkspaceTask
 */

/**
 * @param {Subtask[] | null | undefined} subtasks
 * @returns {ReadonlyArray<Subtask>}
 */
function safeSubtasks(subtasks) {
  return Array.isArray(subtasks) ? subtasks : [];
}

/**
 * @param {WorkspaceTask} t
 * @param {string} lane
 * @param {string | null} agent
 * @returns {string}
 */
function workMetaHtml(t, lane, agent) {
  const active = lane === 'active';
  const shipped = lane === 'shipped';
  const subtasks = safeSubtasks(t.subtasks);
  const claimedAtHtml =
    active && agent !== null && agent.length > 0 && typeof t.claimedAt === 'number' && t.claimedAt !== 0 ? `<time>claimed ${ago(t.claimedAt)}</time>` : '';
  const statusHtml = active ? `<span class="work-status">${stPill(t.status)}</span>` : '';
  const prsHtml = (t.prs ?? []).map(pr => prLink(pr)).join('');
  const subtasksHtml =
    active && subtasks.length > 0 ? `<span class="work-status">${ic('list-checks', 12)} ${subtasks.filter(s => s.done).length}/${subtasks.length}</span>` : '';
  const shippedAtHtml = shipped ? `<time>${ago(completedTime(t))}</time>` : '';
  const readyHtml =
    lane === 'ready'
      ? `<span class="work-status">${prPill(t.priority)}</span>${typeof t.assignee === 'string' && t.assignee.length > 0 ? av(t.assignee, 'sm') : ''}${dueHtml(t)}<button class="btn btn-secondary btn-sm" data-a="copyClaim" data-id="${esc(t.id)}" title="Copy claim command" aria-label="Copy claim command for ${esc(t.key)}">${ic('copy', 12)}Copy command</button>`
      : '';
  return `<div class="work-meta">${agentBadge(agent)}${claimedAtHtml}${statusHtml}${prsHtml}${subtasksHtml}${shippedAtHtml}${readyHtml}</div>`;
}

/**
 * @param {WorkspaceTask} t
 * @param {string} lane
 * @param {string} [extra]
 * @returns {string}
 */
export function workRow(t, lane, extra = '') {
  const p = proj(t.project);
  const shipped = lane === 'shipped';
  const receipt = readTaskReceipt(t.receipt);
  const receiptAgent = receipt !== null && receipt.agent.length > 0 ? receipt.agent : null;
  const receiptSummary = receipt?.summary ?? '';
  /** @type {string | null} */
  let agent = null;
  if (shipped) {
    agent = receiptAgent;
  } else if (isClaimActive(t)) {
    agent = t.claimedBy ?? null;
  }
  const summaryHtml = shipped && receiptSummary.length > 0 ? `<div class="work-summary">${esc(receiptSummary)}</div>` : '';
  return `<div class="work-row"><div class="work-main"><div class="work-context"><span class="project-mark" style="--c:${pColor(p)}">${esc(p?.name ?? '')}</span><span class="mono">${esc(t.key)}</span></div><button class="work-title" data-a="openTask" data-id="${esc(t.id)}">${esc(t.title)}</button>${summaryHtml}${extra}</div>
  ${workMetaHtml(t, lane, agent)}</div>`;
}
