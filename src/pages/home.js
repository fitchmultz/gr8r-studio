import { DAY, esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { visibleProjectsOf } from '../core/domain.js';
import { S, pColor, proj } from '../core/store.js';
import { agentBadge } from '../ui/helpers.js';
import { prLink } from '../ui/execution.js';
import { workRow } from '../components/work-row.js';
import { needsInboxData, inboxCoverage } from '../features/needs-inbox.js';
import { completedTime, hiddenMissionProjectIds, missionLanes } from '../features/mission-control.js';

function section(title, icon, items, empty, end = '', cls = '', total = items.length) {
  return `<section class="mc-section ${cls}"><header><h2>${ic(icon, 16)}${title}</h2><span class="cnt">${total}</span>${end}</header>${items.join('') || `<p class="mc-empty">${empty}</p>`}</section>`;
}
export function pageHome() {
  const inboxData = needsInboxData();
  const hiddenIds = hiddenMissionProjectIds(visibleProjectsOf(inboxData), S.prefs);
  const hiding = Boolean(S.prefs.hidePersonal && hiddenIds.size);
  const hiddenLabel =
    hiddenIds.size === 1 ? proj([...hiddenIds][0])?.name || 'project' : hiddenIds.size > 1 ? `${hiddenIds.size} projects` : 'personal projects';
  const hideLabel = hiding ? `${hiddenLabel} hidden` : `Hide ${hiddenLabel}`;
  const { active, needs, ready, shipped, byId } = missionLanes(inboxData, S.prefs);
  const metrics = [
    ['Active', active.length, 'active'],
    ['Needs you', needs.length, 'needs'],
    ['Ready', ready.length, 'ready'],
    ['Shipped 7d', shipped.filter(t => completedTime(t) >= Date.now() - 7 * DAY).length, 'shipped'],
  ];
  const coverage = inboxCoverage();
  const toggle = S.ui.allReady === 'yes';
  const needsAll = S.ui.showNeeds === 'all';
  return `<div class="page wide mission"><div class="ph"><div><div class="mc-kicker">Workspace / Operations</div><h1>Mission Control</h1></div><div class="acts"><button class="btn btn-secondary" aria-pressed="${hiding}" data-a="togglePersonal">${ic(hiding ? 'check' : 'list-filter', 14)}${esc(hideLabel)}</button><button class="btn btn-primary" data-a="newTask">${ic('plus', 14)}New task</button></div></div>
  <div class="mc-metrics">${metrics.map(([label, n, cls]) => `<div class="metric ${cls}"><span>${label}</span><b>${n}</b></div>`).join('')}</div>
  ${coverage ? `<p class="faint">${coverage}</p>` : ''}
  ${
    needs.length
      ? section(
          'Needs you',
          'octagon-alert',
          (needsAll ? needs : needs.slice(0, 5)).map(n => {
            const t = byId.get(n.task);
            const p = t ? proj(t.project) : proj(n.project);
            const title = t?.title || n.text;
            const reason = t && n.text && n.text !== t.title ? n.text : '';
            const summary = n.snippet && n.snippet !== t?.title && n.snippet !== n.text ? n.snippet : '';
            return `<div class="work-row"><div class="work-main"><div class="work-context">${p ? `<span class="project-mark" style="--c:${pColor(p)}">${esc(p.name)}</span>` : ''}<span class="mono">${esc(t?.key || p?.key || 'Workspace')}</span>${reason ? `<span>${esc(reason)}</span>` : ''}${agentBadge(n.agent)}</div><button class="work-title" ${t ? `data-a="openTask" data-id="${esc(t.id)}"` : 'data-a="go" data-r="inbox"'}>${esc(title)}</button>${summary ? `<div class="work-summary">${esc(summary)}</div>` : ''}</div><div class="work-meta">${(t?.prs || []).map(pr => prLink(pr)).join('')}<button class="btn btn-ghost btn-sm" data-a="dismissNeeds" data-id="${esc(n.id)}">Dismiss</button></div></div>`;
          }),
          '',
          needs.length > 5
            ? `<button class="section-link" aria-expanded="${needsAll}" data-a="set" data-k="showNeeds" data-v="${needsAll ? 'few' : 'all'}">${needsAll ? 'Show latest 5' : `Show all ${needs.length}`}</button>`
            : '',
          'attention',
          needs.length,
        )
      : ''
  }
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
    ready.length > 15
      ? `<button class="section-link" aria-expanded="${toggle}" data-a="set" data-k="allReady" data-v="${toggle ? 'no' : 'yes'}">${toggle ? 'Show top 15' : `Show all ${ready.length} ready tasks`}</button>`
      : '',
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
