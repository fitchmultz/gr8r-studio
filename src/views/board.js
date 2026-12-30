/* ---------- BOARD ---------- */
import { esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { PR, STATUSES, isClosedStatus } from '../core/constants.js';
import { openDepsOfTask } from '../core/domain/lookups.js';
import { D, S, canSee, childrenOf, commentsOf, pColor, proj, task, visibleProjects } from '../core/store.js';
import { av, dueHtml, lbl, prIcon, progBar, stIcon } from '../ui/helpers.js';
import { boardColumn } from '../features/mission-control.js';
import { soloAssignee, taskSignals } from '../ui/execution.js';
import { fxc } from '../shell/render.js';

export function manualColumn(key, status) {
  return status !== 'done' && S.views[key]?.sort.f === 'manual';
}
export function kcard(t, opt = {}) {
  const cc = commentsOf(t.id).length;
  const ac = t.attachments.length;
  const parentTask = t.parent ? task(t.parent) : null;
  const kids = childrenOf(t.id);
  const activeKids = kids.filter(c => c.status !== 'canceled');
  const doneKids = activeKids.filter(c => c.status === 'done').length;
  const openDeps = openDepsOfTask(D(), t);
  const sd = t.subtasks.filter(s => s.done).length;
  const p = proj(t.project);
  return `<div class="kcard ${isClosedStatus(t.status) ? 'done' : ''}${fxc('done', t.id)}${fxc('added', t.id)}${fxc('moved', t.id)}" draggable="true" data-drag-card="${t.id}" data-a="openTask" data-id="${t.id}" data-ctx="task" role="button" tabindex="0" aria-label="${esc(t.title)}">
    ${t.labels.length ? `<div class="labels">${t.labels.map(lbl).join('')}</div>` : ''}
    <div class="top">${isClosedStatus(t.status) ? `<span class="done-ic" style="margin:2px 7px 0 0;display:inline-flex" aria-label="${t.status === 'canceled' ? 'Canceled' : 'Done'}">${stIcon(t.status, 14)}</span>` : ''}<div class="title">${esc(t.title)}</div></div>
    ${t.subtasks.length ? `<div class="subp">${ic('list-checks', 12)}<span class="num">${sd}/${t.subtasks.length}</span>${progBar(Math.round((sd / t.subtasks.length) * 100), sd === t.subtasks.length ? 'green' : '')}</div>` : ''}
    <div class="meta">
      ${opt.showProj ? `<span class="m" data-tip="${esc(p.name)}"><span class="pdot" style="--c:${pColor(p)}"></span></span>` : ''}
      <span class="key">${t.key}</span>
      ${parentTask ? `<span class="m mono" data-tip="Sub-issue of ${esc(parentTask.key)}: ${esc(parentTask.title)}" style="font-size:11px">↳ ${parentTask.key}</span>` : ''}
      ${kids.length ? `<span class="m num" data-tip="${doneKids}/${activeKids.length} sub-issues done">${ic('git-fork', 12)}${doneKids}/${activeKids.length}</span>` : ''}
      ${taskSignals(t)}
      ${!isClosedStatus(t.status) && openDeps.length ? `<span class="m" data-tip="Blocked by ${esc(openDeps.map(d => d.key).join(', '))}" style="color:var(--amber)">${ic('lock', 12)}</span>` : ''}
      <button class="m" data-a="pop" data-pop="priority" data-id="${t.id}" data-tip="${PR[t.priority].name}" aria-label="Priority: ${PR[t.priority].name}">${prIcon(t.priority, 13)}</button>
      ${t.due ? `<button class="m" data-a="pop" data-pop="date" data-field="due" data-id="${t.id}" aria-label="Due date">${dueHtml(t)}</button>` : ''}
      ${t.recur ? `<span class="m" data-tip="Repeats ${esc(t.recur.toLowerCase())}">${ic('repeat', 12)}</span>` : ''}
      ${cc ? `<span class="m" aria-label="${cc} comments">${ic('message-square', 12)}${cc}</span>` : ''}
      ${ac ? `<span class="m" aria-label="${ac} attachments">${ic('paperclip', 12)}${ac}</span>` : ''}
      ${soloAssignee(t) ? '' : `<button class="m" data-a="pop" data-pop="assignee" data-id="${t.id}" style="margin-left:auto" aria-label="Assignee">${av(t.assignee, 'sm')}</button>`}
    </div>
    <div class="hacts"><button class="ibtn ibtn-xs" data-a="toggleDone" data-id="${t.id}" data-tip="${isClosedStatus(t.status) ? 'Reopen' : 'Mark complete'}" aria-label="${isClosedStatus(t.status) ? 'Reopen' : 'Mark complete'}">${ic(isClosedStatus(t.status) ? 'rotate-ccw' : 'check', 13)}</button><button class="ibtn ibtn-xs" data-a="editTask" data-id="${t.id}" data-tip="Quick edit" aria-label="Quick edit">${ic('pencil', 12)}</button><button class="ibtn ibtn-xs" data-a="ctxBtn" data-ctx="task" data-id="${t.id}" aria-label="More">${ic('ellipsis', 13)}</button></div>
  </div>`;
}
export function boardHtml(ts, key, opt = {}) {
  const dest = opt.project ? proj(opt.project) : key === 'tasks' || key === 'mytasks' ? visibleProjects().filter(canSee)[0] : null;
  return `<div class="board" data-keep="board:${key}">${STATUSES.map(s => {
    const col = boardColumn(ts, s.id, S.views[key]?.sort.f);
    const ck = key + ':' + s.id;
    const isCollapsed = S.ui.collapsedCols[ck] ?? (s.id === 'canceled' && col.length === 0);
    if (isCollapsed)
      return `<div class="bcol collapsed" data-a="toggleCol" data-ck="${ck}" data-drop-col="${s.id}" data-key="${key}" role="button" aria-label="Expand ${s.name}" title="Expand">${stIcon(s.id)}<span class="vname">${s.name}<span class="faint">${col.length}</span></span></div>`;
    const comp = S.ui.composer && S.ui.composer.ctx === key && S.ui.composer.group === s.id;
    return `<section class="bcol" data-drop-col="${s.id}" data-key="${key}" aria-label="${s.name}">
      <div class="bcol-h">${stIcon(s.id)}<span>${s.name}</span><span class="cnt">${col.length}</span>
        <span class="acts"><button class="ibtn ibtn-xs" data-a="startComposer" data-ctx="${key}" data-group="${s.id}" data-gb='${JSON.stringify({ status: s.id, ...(opt.project ? { project: opt.project } : {}) })}' data-tip="Add task" aria-label="Add task to ${s.name}">${ic('plus', 14)}</button><button class="ibtn ibtn-xs" data-a="ctxBtn" data-ctx="column" data-id="${s.id}" data-key="${key}" aria-label="Column options">${ic('ellipsis', 14)}</button></span></div>
      <div class="bcol-b" data-col-body="${s.id}">
        ${col.map(t => kcard(t, { showProj: !opt.project })).join('')}
        ${
          comp
            ? `<div class="composer"><textarea id="composer-in" data-key-enter="commitComposer" placeholder="Task name${dest ? ` — adds to ${esc(dest.name)}` : ''}" rows="2" aria-label="New task name"></textarea><div class="row"><span class="faint" style="font-size:11px">Enter to add · Esc to cancel</span><span class="sp"></span><button class="btn btn-sm btn-ghost" data-a="cancelComposer">Cancel</button><button class="btn btn-sm btn-primary" data-a="commitComposer">Add</button></div></div>`
            : `<button class="addcard" data-a="startComposer" data-ctx="${key}" data-group="${s.id}" data-gb='${JSON.stringify({ status: s.id, ...(opt.project ? { project: opt.project } : {}) })}'>${ic('plus', 14)}Add task</button>`
        }
      </div>
    </section>`;
  }).join('')}</div>`;
}
