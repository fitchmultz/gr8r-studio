/* =====================================================================
   PAGES
   ===================================================================== */
import { ago, esc, fmtDate, relDate } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { PR, ST, VIEW_SORT_LABELS, isClosedStatus } from '../core/constants.js';
import { openDepsOfTask } from '../core/domain/lookups.js';
import { D, S, canSee, childrenOf, commentsOf, isOver, mem, pColor, proj, task, visibleProjects } from '../core/store.js';
import { agentBadge, av, dueHtml, empty, lbl, prIcon, prPill, stIcon, stPill } from '../ui/helpers.js';
import { soloAssignee, taskSignals } from '../ui/execution.js';
import { fxc } from '../shell/render.js';

/* ---------- shared list renderer ---------- */
export const LCOLS = {
  status: ['Status', '126px'],
  assignee: ['Assignee', '150px'],
  priority: ['Priority', '108px'],
  due: ['Due date', '104px'],
  labels: ['Labels', '168px'],
  project: ['Project', '160px'],
};
export function cellStatus(t) {
  return `<button class="pillbtn" data-a="pop" data-pop="status" data-id="${t.id}" aria-label="Status: ${ST[t.status].name}">${stPill(t.status)}</button>`;
}
export function cellAssignee(t) {
  const m = mem(t.assignee);
  return `<button class="pillbtn ${m ? '' : 'empty'}" data-a="pop" data-pop="assignee" data-id="${t.id}"><span class="sr">Assignee: </span>${soloAssignee(t) ? '' : av(t.assignee, 'sm', false)}<span class="trunc">${m ? esc(m.name) : 'Unassigned'}</span></button>`;
}
export function cellPrio(t) {
  return `<button class="pillbtn ${t.priority === 'none' ? 'empty' : ''}" data-a="pop" data-pop="priority" data-id="${t.id}"><span class="sr">Priority: </span>${prPill(t.priority)}</button>`;
}
export function cellDue(t) {
  return `<button class="pillbtn ${t.due ? (isOver(t) ? 'over' : '') : 'empty'}" data-a="pop" data-pop="date" data-field="due" data-id="${t.id}"><span class="sr">Due date: </span>${t.due ? `${ic('calendar', 13)}<span class="num">${relDate(t.due)}</span>` : `${ic('calendar', 13)}<span>Set date</span>`}</button>`;
}
export function cellLabels(t) {
  return `<button class="pillbtn ${t.labels.length ? '' : 'empty'}" data-a="pop" data-pop="labels" data-id="${t.id}" style="gap:4px;overflow:hidden"><span class="sr">Labels: </span>${t.labels.length ? t.labels.slice(0, 2).map(lbl).join('') + (t.labels.length > 2 ? `<span class="faint" style="font-size:11px">+${t.labels.length - 2}</span>` : '') : `${ic('tag', 13)}<span>Add</span>`}</button>`;
}
export function cellProject(t) {
  const p = proj(t.project);
  return `<button class="pillbtn" data-a="pop" data-pop="project" data-id="${t.id}"><span class="sr">Project: </span><span class="pdot" style="--c:${pColor(p)}"></span><span class="trunc">${esc(p?.name)}</span></button>`;
}
export const CELL = { status: cellStatus, assignee: cellAssignee, priority: cellPrio, due: cellDue, labels: cellLabels, project: cellProject };

export function taskRow(t, cols, tpl, opt = {}) {
  const sel = S.ui.sel.has(t.id);
  const open = S.ui.openTasks[t.id];
  const editing = S.ui.editCell && S.ui.editCell.id === t.id && S.ui.editCell.f === 'title';
  const cc = commentsOf(t.id).length;
  const parentTask = t.parent ? task(t.parent) : null;
  const kids = childrenOf(t.id);
  const activeKids = kids.filter(c => c.status !== 'canceled');
  const doneKids = activeKids.filter(c => c.status === 'done').length;
  const openDeps = openDepsOfTask(D(), t);
  const sd = t.subtasks.filter(s => s.done).length;
  return `<div class="trow ${isClosedStatus(t.status) ? 'done' : ''} ${sel ? 'sel' : ''}${fxc('done', t.id)}${fxc('added', t.id)}" style="--cols:${tpl}" data-task-row="${t.id}" data-group="${opt.group || ''}" data-lkey="${opt.key || ''}" data-ctx="task" data-id="${t.id}">
    <div class="handle" draggable="${opt.drag !== false}" data-drag-row="${t.id}" aria-hidden="true">${opt.drag !== false ? ic('grip-vertical', 14) : ''}</div>
    <div class="c-check">${
      opt.complete
        ? `<input type="checkbox" class="check round" ${isClosedStatus(t.status) ? 'checked' : ''} data-a="toggleDone" data-id="${t.id}" aria-label="${isClosedStatus(t.status) ? 'Reopen' : 'Mark complete'}: ${esc(t.title)}">`
        : `<input type="checkbox" class="check" ${sel ? 'checked' : ''} data-a="selRow" data-id="${t.id}" aria-label="Select ${esc(t.title)}">`
    }</div>
    <div class="ttl" ${editing ? '' : `data-a="openTask" data-id="${t.id}"`}>
      ${t.subtasks.length ? `<span class="ibtn ibtn-xs" data-a="expandRow" data-id="${t.id}" aria-label="${open ? 'Hide' : 'Show'} subtasks" aria-expanded="${!!open}" style="margin-left:-4px">${ic(open ? 'chevron-down' : 'chevron-right', 13)}</span>` : '<span style="width:18px;flex-shrink:0"></span>'}
      <span class="key">${t.key}</span>
      ${parentTask ? `<span class="meta-mini mono" data-tip="Sub-issue of ${esc(parentTask.key)}: ${esc(parentTask.title)}">↳ ${parentTask.key}</span>` : ''}
      ${editing ? `<input class="inline-in" id="edit-cell" data-blur="commitTitle" data-key-enter="commitTitle" data-id="${t.id}" value="${esc(t.title)}" aria-label="Task title">` : `<span class="tt">${esc(t.title)}</span>`}
      ${taskSignals(t)}
      ${!isClosedStatus(t.status) && openDeps.length ? `<span class="meta-mini" data-tip="Blocked by ${esc(openDeps.map(d => d.key).join(', '))}" style="color:var(--amber)">${ic('lock', 11)}</span>` : ''}
      ${t.recur ? `<span class="meta-mini" data-tip="Repeats ${esc(t.recur.toLowerCase())}">${ic('repeat', 11)}</span>` : ''}
      ${kids.length ? `<span class="meta-mini" data-tip="Sub-issues">${ic('git-fork', 11)}${doneKids}/${activeKids.length}</span>` : ''}
      ${t.subtasks.length ? `<span class="meta-mini">${ic('list-checks', 11)}${sd}/${t.subtasks.length}</span>` : ''}
      ${cc ? `<span class="meta-mini">${ic('message-square', 11)}${cc}</span>` : ''}
      ${editing ? '' : `<button class="ibtn ibtn-xs" data-a="editCell" data-id="${t.id}" data-f="title" aria-label="Rename task" title="Rename task" style="margin-left:auto;opacity:.65">${ic('pencil', 12)}</button>`}
    </div>
    ${cols.map(c => `<div class="c-meta c-${c === 'labels' ? 'lbl' : c}">${CELL[c](t)}</div>`).join('')}
    <div class="c-more"><button class="ibtn ibtn-sm" data-a="ctxBtn" data-ctx="task" data-id="${t.id}" aria-label="More actions">${ic('ellipsis', 15)}</button></div>
  </div>
  ${open ? `<div class="subrows">${t.subtasks.map(s => `<div class="subrow ${s.done ? 'done' : ''}"><input type="checkbox" class="check" ${s.done ? 'checked' : ''} data-a="toggleSub" data-id="${t.id}" data-sid="${s.id}" aria-label="Complete subtask"><span>${esc(s.title)}</span></div>`).join('')}</div>` : ''}`;
}
export function listHtml(groups, key, opt = {}) {
  const cols = opt.cols || ['status', 'assignee', 'priority', 'due', 'labels'];
  const tpl = `18px 30px minmax(220px,1fr) ${cols.map(c => LCOLS[c][1]).join(' ')} 40px`;
  const v = S.views[key];
  const filtered = Boolean(v && (v.filters.length || v.q));
  const defaultDest = opt.project ? proj(opt.project) : key === 'tasks' || key === 'mytasks' ? visibleProjects().filter(canSee)[0] : null;
  const placeholderFor = g => {
    const dest = (g.set?.project ? proj(g.set.project) : null) || defaultDest;
    if (!dest) return 'Task name — press Enter to add, Esc to cancel';
    return `Task name — adds to ${dest.name}${g.set?.due ? `, due ${fmtDate(g.set.due)}` : ''}, Enter to add, Esc to cancel`;
  };
  if (!opt.keepEmpty && !groups.some(g => g.tasks.length))
    return (
      opt.emptyHtml ||
      (filtered
        ? empty(
            'search-x',
            'No results found',
            'No tasks match these filters.',
            `<button class="btn btn-secondary btn-sm" data-a="clearFilters" data-key="${key}">Clear filters</button>`,
          )
        : empty(
            'list-checks',
            'No tasks here',
            'Add a task to get things moving.',
            `<button class="btn btn-primary btn-sm" data-a="newTask" ${opt.project ? `data-project="${opt.project}"` : ''}>${ic('plus', 14)}New task</button>`,
          ))
    );
  const groupCollapsed = g => S.ui.collapsedGroups[key + ':' + g.key] ?? (g.collapsed || false);
  const visible = groups.flatMap(g => (groupCollapsed(g) ? [] : g.tasks));
  const nSel = visible.filter(t => S.ui.sel.has(t.id)).length;
  return `<div class="tlist" role="table" aria-label="Tasks">
    <div class="thead" style="--cols:${tpl}" role="row">
      <div></div>
      <div>${opt.complete ? '' : `<input type="checkbox" class="check" data-a="selAll" data-key="${key}" ${nSel && nSel === visible.length ? 'checked' : ''} ${nSel && nSel < visible.length ? 'data-indet="1"' : ''} aria-label="Select all">`}</div>
      <div data-a="sortBy" data-key="${key}" data-f="title" style="cursor:pointer">Task ${v?.sort.f === 'title' ? ic(v.sort.dir > 0 ? 'arrow-up' : 'arrow-down', 11) : ''}</div>
      ${cols
        .map(c => {
          const sortable = Object.hasOwn(VIEW_SORT_LABELS, c);
          return `<div ${sortable ? `data-a="sortBy" data-key="${key}" data-f="${c}" style="cursor:pointer"` : ''}>${LCOLS[c][0]} ${sortable && v?.sort.f === c ? ic(v.sort.dir > 0 ? 'arrow-up' : 'arrow-down', 11) : ''}</div>`;
        })
        .join('')}
      <div></div>
    </div>
    ${groups
      .map(g => {
        const gk = key + ':' + g.key;
        const coll = groupCollapsed(g);
        const noAdd = opt.noAdd || g.noAdd;
        const comp = S.ui.composer && S.ui.composer.ctx === key && S.ui.composer.group === g.key;
        return `${
          groups.length > 1 || g.key !== 'all'
            ? `<div class="grp" data-grp-drop="${g.key}" data-key="${key}">
          <button class="ibtn ibtn-xs" data-a="toggleGroup" data-gk="${gk}" aria-expanded="${!coll}" aria-label="Toggle group">${ic(coll ? 'chevron-right' : 'chevron-down', 13)}</button>
          ${g.html || ''}<span>${esc(g.name)}</span><span class="cnt">${g.tasks.length}</span>
          ${noAdd ? '' : `<button class="ibtn ibtn-xs" data-a="startComposer" data-ctx="${key}" data-group="${g.key}" data-gb="${esc(JSON.stringify(g.set || {}))}" aria-label="Add task to ${esc(g.name)}">${ic('plus', 13)}</button>`}
        </div>`
            : ''
        }
        ${coll ? '' : g.tasks.map(t => taskRow(t, cols, tpl, { group: g.key, drag: opt.drag, complete: opt.complete, key })).join('')}
        ${coll || noAdd ? '' : comp ? `<div class="addrow" style="background:var(--surface-2)">${ic('plus', 14)}<input class="inline-in" id="composer-in" data-key-enter="commitComposer" placeholder="${esc(placeholderFor(g))}" aria-label="New task name"></div>` : `<button class="addrow" data-a="startComposer" data-ctx="${key}" data-group="${g.key}" data-gb="${esc(JSON.stringify(g.set || {}))}">${ic('plus', 14)}Add task</button>`}`;
      })
      .join('')}
  </div>${bulkBar(key, nSel)}`;
}
function bulkBar(key, n) {
  if (!n) return '';
  return `<div class="bulkbar${S.ui.fx.bulk ? ' enter' : ''}" role="toolbar" aria-label="Bulk actions"><b style="font-weight:600">${n} selected</b><span class="sep"></span>
    <button class="btn btn-sm" data-a="pop" data-pop="bulk-status" data-key="${key}">${ic('circle-dot', 14)}Status</button>
    <button class="btn btn-sm" data-a="pop" data-pop="bulk-assignee" data-key="${key}">${ic('user', 14)}Assignee</button>
    <button class="btn btn-sm" data-a="pop" data-pop="bulk-priority" data-key="${key}">${ic('signal-high', 14)}Priority</button>
    <button class="btn btn-sm" data-a="bulkDelete" data-key="${key}">${ic('trash-2', 14)}Delete</button><span class="sep"></span>
    <button class="btn btn-sm" data-a="clearSel" aria-label="Clear selection">${ic('x', 14)}</button></div>`;
}

/* ---------- activity rendering ---------- */
export function actHtml(a, opt = {}) {
  const author = a.agent ? null : mem(a.by);
  const m = author ?? { name: a.agent || 'Workspace', c: '#64748b' };
  const authorIcon = author
    ? av(a.by, 'sm')
    : `<span class="av sm" style="--c:${esc(m.c)}" aria-label="${esc(m.name)}">${ic(a.agent ? 'bot' : 'activity', 12)}</span>`;
  const rawTask = a.task ? task(a.task) : null;
  const t = rawTask && (!proj(rawTask.project) || canSee(proj(rawTask.project))) ? rawTask : null;
  const rawProj = a.project ? proj(a.project) : t ? proj(t.project) : null;
  const p = rawProj && canSee(rawProj) ? rawProj : null;
  const obj = t
    ? `<span class="obj" data-a="openTask" data-id="${esc(t.id)}">${esc(t.title)}</span>`
    : p
      ? `<span class="obj" data-a="go" data-r="project" data-id="${esc(p.id)}">${esc(p.name)}</span>`
      : '';
  return `<div class="fitem">${authorIcon}<div class="grow">${!author && a.agent ? '' : `<b>${esc(m.id === D().me ? 'You' : m.name)}</b>`} ${a.agent ? agentBadge(a.agent) + ' ' : ''}<span class="muted">${esc(a.verb)}</span> ${obj} ${a.extra ? `<span class="muted">${esc(a.extra)}</span>` : ''}${opt.proj && p && t ? ` <span class="faint">in ${esc(p.name)}</span>` : ''}</div><time>${ago(a.at)}</time></div>`;
}
export function miniRow(t, opt = {}) {
  const p = proj(t.project);
  return `<div class="mini ${isClosedStatus(t.status) ? 'done' : ''}${fxc('done', t.id)}${fxc('added', t.id)}" data-a="openTask" data-id="${t.id}" data-ctx="task" role="button" tabindex="0">
    <input type="checkbox" class="check round" ${isClosedStatus(t.status) ? 'checked' : ''} data-a="toggleDone" data-id="${t.id}" aria-label="${isClosedStatus(t.status) ? 'Reopen' : 'Complete'} ${esc(t.title)}">
    <span data-tip="${ST[t.status].name}">${stIcon(t.status)}</span>
    <span class="tt">${esc(t.title)}</span>
    ${taskSignals(t)}
    ${opt.noProj ? '' : `<span class="pj hide-m"><span class="pdot" style="--c:${pColor(p)}"></span><span class="trunc">${esc(p.name)}</span></span>`}
    <span data-tip="${PR[t.priority].name} priority">${prIcon(t.priority)}</span>
    <span style="width:74px;text-align:right" class="hide-m">${dueHtml(t, false)}</span>
    ${opt.av === false || soloAssignee(t) ? '' : av(t.assignee, 'sm')}
  </div>`;
}
