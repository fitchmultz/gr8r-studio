import { ago, esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { isClaimActive } from '../core/domain.js';
import { pColor, proj } from '../core/store.js';
import { agentBadge, prPill, stPill } from '../ui/helpers.js';
import { prLink } from '../ui/execution.js';
import { completedTime } from '../features/mission-control.js';

export function workRow(t, lane, extra = '') {
  const p = proj(t.project),
    active = lane === 'active',
    shipped = lane === 'shipped';
  const agent = shipped ? t.receipt?.agent : isClaimActive(t) && t.claimedBy;
  return `<div class="work-row"><div class="work-main"><div class="work-context"><span class="project-mark" style="--c:${pColor(p)}">${esc(p.name)}</span><span class="mono">${esc(t.key)}</span></div><button class="work-title" data-a="openTask" data-id="${esc(t.id)}">${esc(t.title)}</button>${shipped && t.receipt?.summary ? `<div class="work-summary">${esc(t.receipt.summary)}</div>` : ''}${extra}</div>
  <div class="work-meta">${agentBadge(agent)}${active && agent && t.claimedAt ? `<time>claimed ${ago(t.claimedAt)}</time>` : ''}${active ? `<span class="work-status">${stPill(t.status)}</span>` : ''}${(t.prs || []).map(pr => prLink(pr)).join('')}${active && t.subtasks.length ? `<span class="work-status">${ic('list-checks', 12)} ${t.subtasks.filter(s => s.done).length}/${t.subtasks.length}</span>` : ''}${shipped ? `<time>${ago(completedTime(t))}</time>` : ''}${lane === 'ready' ? `<span class="work-status">${prPill(t.priority)}</span><button class="btn btn-secondary btn-sm" data-a="copyClaim" data-id="${esc(t.id)}" title="Copy claim command">${ic('copy', 12)}Claim</button>` : ''}</div></div>`;
}
