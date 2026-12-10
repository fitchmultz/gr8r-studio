/* =====================================================================
   OVERLAYS: drawer, modals, popovers, context menus, command palette
   ===================================================================== */
import { MOD, TODAY, ago, diffD, esc, parse, relDate } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { specHtml, executionHtml } from '../components/spec-reader.js';
import { markdownToHtml } from '../core/markdown.js';
import { needsPill, prLink, soloAssignee } from '../ui/execution.js';
import { isClosedStatus } from '../core/constants.js';
import { D, S, childrenOf, commentsOf, isOver, mem, pColor, proj, task } from '../core/store.js';
import { FT, agentBadge, av, filePrev, fileType, progBar, stIcon } from '../ui/helpers.js';
import { fxc } from '../shell/render.js';
import { cellLabels, cellDue, cellPrio, cellProject, cellStatus } from '../components/task-list.js';
import { modalHtml } from './modals.js';
import { popHtml } from './popovers.js';
import { paletteHtml } from './palette.js';
import { subtaskHtml } from '../features/subtasks.js';

export function renderLayer() {
  const u = S.ui;
  let h = '';
  if (u.drawer && task(u.drawer))
    h += (u.drawerFull ? `<div class="drawer-scrim full${u.fx.drawer ? ' enter' : ''}" data-a="closeDrawer"></div>` : '') + drawerHtml(task(u.drawer));
  u.modals.forEach((m, i) => {
    const en = u.fx.modal === i + 1;
    h += `<div class="scrim${en ? ' enter' : ''}" data-a="closeModal" style="z-index:${60 + i * 2}"></div><div class="modal-wrap" data-a="closeModalBg" style="z-index:${61 + i * 2}">${en ? modalHtml(m).replace('class="modal ', 'class="modal enter ') : modalHtml(m)}</div>`;
  });
  if (u.palette) h += `<div class="scrim" data-a="closePalette" style="z-index:89"></div>${paletteHtml()}`;
  if (u.pop) h += popHtml(u.pop);
  return h;
}

/* ---------------- TASK DRAWER ---------------- */
export function drawerHtml(t) {
  const p = proj(t.project);
  const u = S.ui;
  const order = u.threadOrder === 'oldest' ? 1 : -1;
  const sortTime = (a, b) => (a.at - b.at) * order;
  const cs = commentsOf(t.id).sort(sortTime);
  const parentTask = t.parent ? task(t.parent) : null;
  const kids = childrenOf(t.id);
  const activeKids = kids.filter(c => c.status !== 'canceled');
  const doneKids = activeKids.filter(c => c.status === 'done').length;
  const sd = t.subtasks.filter(s => s.done).length;
  const acts = D()
    .activity.filter(a => a.task === t.id)
    .sort(sortTime);
  const createdLine = `<div class="act-line"><span class="ico">${ic('plus', 13)}</span><span class="grow">Task created</span><time class="faint">${ago(t.created)}</time></div>`;
  const tab = u.drawerTab;
  const ups = (u.uploads || []).filter(x => x.task === t.id);
  const ment =
    u.mention && u.mention.tid === t.id
      ? D()
          .members.filter(
            m => m.name.toLowerCase().startsWith(u.mention.q.toLowerCase()) || m.name.split(' ')[1]?.toLowerCase().startsWith(u.mention.q.toLowerCase()),
          )
          .slice(0, 5)
      : [];
  const sub = u.subOpen && u.subOpen.tid === t.id ? t.subtasks.find(s => s.id === u.subOpen.sid) : null;
  return `<aside class="drawer ${u.drawerFull ? 'full' : ''} ${u.fx.drawer ? 'enter' : ''} ${u.fx.tabs ? 'fx-tabs' : ''}" role="dialog" aria-modal="${u.drawerFull}" aria-labelledby="d-h" tabindex="-1">
    <h2 class="sr" id="d-h">${sub ? 'Subtask: ' + esc(sub.title) : 'Task: ' + esc(t.title)}</h2>
    <div class="drawer-h">
      <button class="pillbtn" data-a="go" data-r="project" data-id="${esc(p.id)}" data-tab="board" style="font-size:12.5px"><span class="pdot" style="--c:${pColor(p)}"></span>${esc(p.name)}</button>${parentTask ? `<span class="faint">/</span><button class="pillbtn mono" data-a="openTask" data-id="${esc(parentTask.id)}" title="${esc(parentTask.title)}" style="font-size:11.5px;padding:0 6px">${esc(parentTask.key)}</button>` : ''}<span class="faint">/</span><span class="mono faint" style="font-size:11.5px;padding:0 6px">${esc(t.key)}</span>
      <span class="sp"></span>
      <button class="btn btn-sm ${isClosedStatus(t.status) ? 'btn-secondary' : 'btn-ghost'}" data-a="toggleDone" data-id="${esc(t.id)}" style="${t.status === 'done' ? 'color:var(--green)' : t.status === 'canceled' ? 'color:var(--text-3)' : ''}">${ic(t.status === 'done' ? 'circle-check' : t.status === 'canceled' ? 'circle-slash' : 'circle', 14)}<span class="hide-m">${t.status === 'done' ? 'Completed' : t.status === 'canceled' ? 'Canceled' : 'Mark complete'}</span></button>
      <button class="ibtn ibtn-sm" data-a="toggleFavTask" data-id="${esc(t.id)}" data-tip="${t.fav ? 'Unfavorite' : 'Favorite'}" aria-pressed="${t.fav}" aria-label="Favorite" style="${t.fav ? 'color:var(--amber)' : ''}">${ic('star', 15)}</button>
      <button class="ibtn ibtn-sm" data-a="copyLink" data-id="${esc(t.id)}" data-tip="Copy link" aria-label="Copy link">${ic('link', 15)}</button>
      <button class="ibtn ibtn-sm hide-m" data-a="toggleDrawerFull" data-tip="${u.drawerFull ? 'Narrow reader' : 'Expand reader'}" aria-label="Toggle wide reader">${ic(u.drawerFull ? 'minimize-2' : 'maximize-2', 15)}</button>
      <button class="ibtn ibtn-sm" data-a="ctxBtn" data-ctx="task" data-id="${esc(t.id)}" aria-label="More">${ic('ellipsis', 15)}</button>
      <button class="ibtn ibtn-sm" data-a="closeDrawer" data-tip="Close  Esc" aria-label="Close">${ic('x', 16)}</button>
    </div>
    <div class="drawer-b" data-keep="drawer:${esc(t.id)}${sub ? ':' + esc(sub.id) : ''}">${
      sub
        ? subtaskHtml(t, sub)
        : `
      ${t.status === 'done' ? `<div class="alert ok" style="margin-bottom:12px">${ic('circle-check', 15)}<span>Completed ${t.completedAt ? ago(t.completedAt) : ''}. <button class="link" data-a="toggleDone" data-id="${esc(t.id)}">Reopen task</button></span></div>` : t.status === 'canceled' ? `<div class="alert" style="margin-bottom:12px">${ic('circle-slash', 15)}<span>Canceled ${t.canceledAt ? ago(t.canceledAt) : ''}. <button class="link" data-a="toggleDone" data-id="${esc(t.id)}">Reopen task</button></span></div>` : isOver(t) ? `<div class="alert danger" style="margin-bottom:12px">${ic('clock-alert', 15)}<span>Overdue by ${-diffD(parse(t.due), TODAY)} day${-diffD(parse(t.due), TODAY) > 1 ? 's' : ''}. <button class="link" data-a="pop" data-pop="date" data-field="due" data-id="${esc(t.id)}">Reschedule</button></span></div>` : ''}
      <textarea class="ttl-edit" id="d-title" rows="1" data-autosize data-blur="commitDrawerTitle" data-key-enter="blur" data-id="${esc(t.id)}" aria-label="Task title">${esc(t.title)}</textarea>
      <div class="reader-meta"><div>${cellStatus(t)}${(t.prs || []).map(pr => prLink(pr)).join('')}${cellPrio(t)}${cellProject(t)}${cellLabels(t)}</div><div>
        <button class="pillbtn" data-a="pop" data-pop="parent" data-id="${esc(t.id)}">${ic('corner-left-up', 13)}${esc(parentTask?.key || 'Parent')}</button>${cellDue(t)}
        <button class="pillbtn" data-a="pop" data-pop="estimate" data-id="${esc(t.id)}">${ic('timer', 13)}${esc(t.estimate || 'Estimate')}</button>
        <button class="pillbtn" data-a="pop" data-pop="deps" data-id="${esc(t.id)}">${ic('git-branch', 13)}Dependencies</button></div></div>
      ${specHtml(t)}
      ${executionHtml(t)}

      <div class="dsec"><div class="dsec-h"><h3>Sub-issues</h3><span class="cnt num">${kids.length ? `${doneKids}/${activeKids.length}` : '0'}</span>${activeKids.length ? `<span style="width:90px;display:flex">${progBar(Math.round((doneKids / activeKids.length) * 100), doneKids === activeKids.length ? 'green' : '')}</span>` : ''}</div>
        ${kids.map(c => `<div class="subt ${isClosedStatus(c.status) ? 'done' : ''}${fxc('added', c.id)}${fxc('done', c.id)}">${stIcon(c.status, 13)}<span class="mono faint" style="font-size:11px">${esc(c.key)}</span><button class="s" data-a="openTask" data-id="${esc(c.id)}">${esc(c.title)}</button>${c.due ? `<span class="due ${!isClosedStatus(c.status) && diffD(parse(c.due), TODAY) < 0 ? 'over' : ''}">${ic('calendar', 12)}${relDate(c.due)}</span>` : ''}${c.assignee && !soloAssignee(c) ? av(c.assignee, 'sm') : ''}<button class="ibtn ibtn-xs x" data-a="openTask" data-id="${esc(c.id)}" aria-label="Open sub-issue ${esc(c.key)}" tabindex="-1">${ic('chevron-right', 14)}</button></div>`).join('')}
        <div class="subt" style="color:var(--text-3)">${ic('plus', 15)}<input class="inline-in" id="d-subissue" data-key-enter="addSubIssue" data-id="${esc(t.id)}" placeholder="Add sub-issue" aria-label="Add sub-issue" style="font-size:13.5px"></div>
      </div>

      <div class="dsec"><div class="dsec-h"><h3>Subtasks</h3><span class="cnt num">${sd}/${t.subtasks.length}</span>${t.subtasks.length ? `<span style="width:90px;display:flex">${progBar(Math.round((sd / t.subtasks.length) * 100), sd === t.subtasks.length ? 'green' : '')}</span>` : ''}</div>
        ${t.subtasks.map(s => `<div class="subt ${s.done ? 'done' : ''}${fxc('added', s.id)}${fxc('done', s.id)}"><input type="checkbox" class="check" ${s.done ? 'checked' : ''} data-a="toggleSub" data-id="${esc(t.id)}" data-sid="${esc(s.id)}" aria-label="${s.done ? 'Reopen' : 'Complete'} subtask ${esc(s.title)}"><button class="s" data-a="openSub" data-id="${esc(t.id)}" data-sid="${esc(s.id)}">${esc(s.title)}</button>${s.due ? `<span class="due ${!s.done && diffD(parse(s.due), TODAY) < 0 ? 'over' : ''}">${ic('calendar', 12)}${relDate(s.due)}</span>` : ''}${s.assignee && !soloAssignee(s) ? av(s.assignee, 'sm') : ''}<button class="ibtn ibtn-xs x" data-a="openSub" data-id="${esc(t.id)}" data-sid="${esc(s.id)}" aria-label="Open subtask details" tabindex="-1">${ic('chevron-right', 14)}</button></div>`).join('')}
        <div class="subt" style="color:var(--text-3)">${ic('plus', 15)}<input class="inline-in" id="d-sub" data-key-enter="addSub" data-id="${esc(t.id)}" placeholder="Add subtask" aria-label="Add subtask" style="font-size:13.5px"></div>
      </div>

      <div class="dsec"><div class="dsec-h"><h3>Attachments</h3><span class="cnt">${t.attachments.length}</span><div class="acts"><label class="btn btn-sm btn-ghost" style="cursor:pointer">${ic('upload', 13)}Upload<input type="file" multiple hidden data-in="uploadFiles" data-task="${esc(t.id)}" data-project="${esc(t.project)}"></label></div></div>
        ${ups.map(x => `<div class="upl" style="margin-bottom:6px"><span class="ftype" style="--c:${FT[fileType(x.name)].c}">${ic(FT[fileType(x.name)].i, 14)}</span><div class="grow"><div class="row"><span class="trunc">${esc(x.name)}</span><span class="sp"></span><span class="faint num" id="upct-${x.id}" style="font-size:11px">${x.pct}%</span></div><div class="prog" style="margin-top:5px"><i id="upbar-${x.id}" style="width:${x.pct}%"></i></div></div></div>`).join('')}
        ${t.attachments.length ? `<div class="att">${t.attachments.map(f => `<div class="attc" data-a="filePreview" data-tid="${esc(t.id)}" data-aid="${esc(f.id)}" role="button" tabindex="0">${filePrev(f)}<div class="fi"><div class="trunc" style="font-weight:500">${esc(f.name)}</div><div class="faint">${FT[f.type]?.n || 'File'} · ${esc(f.size)}</div></div><button class="ibtn ibtn-xs x" data-a="rmAttach" data-id="${esc(t.id)}" data-aid="${esc(f.id)}" aria-label="Remove attachment">${ic('x', 12)}</button></div>`).join('')}</div>` : !ups.length ? `<label class="dropzone" style="padding:12px" data-dropzone-task="${esc(t.id)}">${ic('paperclip', 15)}<span>Drop files or click to attach</span><input type="file" multiple hidden data-in="uploadFiles" data-task="${esc(t.id)}" data-project="${esc(t.project)}"></label>` : ''}
      </div>

      <div class="dsec">
        <div class="tabs thread-tabs">${[
          ['comments', `Comments`, cs.length],
          ['activity', 'Activity', acts.length],
        ]
          .map(
            ([k, n, c]) =>
              `<button class="tab ${tab === k ? 'on' : ''}" data-a="set" data-k="drawerTab" data-v="${k}">${n}<span class="cnt">${c}</span></button>`,
          )
          .join(
            '',
          )}<span class="sp"></span><button class="pillbtn" data-a="set" data-k="threadOrder" data-v="${order === 1 ? 'newest' : 'oldest'}" title="Change timeline order">${ic('arrow-up-down', 12)}${order === 1 ? 'Oldest first' : 'Newest first'}</button></div>
        ${
          tab === 'comments'
            ? `
          <div class="row" style="align-items:flex-start;gap:10px;margin-top:8px">${av(D().me, 'md', false)}<div class="grow" style="position:relative">
            <div class="cbox"><textarea id="d-cmt" data-in="draft" data-id="${esc(t.id)}" data-key-mod-enter="postComment" placeholder="Write a Markdown comment…" aria-label="Comment" rows="2" data-autosize>${esc(u.drafts[t.id] || '')}</textarea>
            <div class="row"><button class="ibtn ibtn-xs" data-a="insertAt" data-id="${esc(t.id)}" data-tip="Mention someone" aria-label="Mention">${ic('at-sign', 14)}</button><label class="ibtn ibtn-xs" data-tip="Attach file" style="cursor:pointer">${ic('paperclip', 14)}<input type="file" multiple hidden data-in="uploadFiles" data-task="${esc(t.id)}" data-project="${esc(t.project)}"></label><span class="sp"></span><span class="faint hide-m" style="font-size:11px">${MOD}+Enter</span><button class="btn btn-primary btn-sm" data-a="postComment" data-id="${esc(t.id)}">Comment</button></div></div>
            ${ment.length ? `<div class="pop" style="position:absolute;top:auto;bottom:calc(100% + 4px);left:0">${ment.map(m => `<button class="mi" data-a="pickMention" data-id="${esc(t.id)}" data-name="${esc(m.name)}">${av(m.id, 'sm', false)}${esc(m.name)}<span class="r">${esc(m.title)}</span></button>`).join('')}</div>` : ''}
          </div></div>
          ${cs.length ? cs.map(commentHtml).join('') : `<p class="faint" style="font-size:13px;margin:10px 0">No comments yet. Start the conversation.</p>`}`
            : `
          <div style="padding-top:4px">${order === 1 ? createdLine : ''}${acts.map(a => `<div class="act-line"><span class="ico">${av(a.by, 'sm', false)}</span><span class="grow"><b>${esc(mem(a.by)?.id === D().me ? 'You' : mem(a.by)?.name || 'Workspace')}</b> ${a.agent ? agentBadge(a.agent) + ' ' : ''}${esc(a.verb.replace(/ of$/, ''))}${a.extra ? ' ' + esc(a.extra) : ''}</span><time class="faint" style="font-size:11.5px">${ago(a.at)}</time></div>`).join('')}
          ${order === -1 ? createdLine : ''}</div>`
        }
      </div>`
    }
    </div>
  </aside>`;
}
export function commentHtml(c) {
  const m = mem(c.by);
  const mine = c.by === D().me;
  return `<div class="cmt">${av(c.by, 'md', false)}<div class="body"><div class="who"><b>${esc(m?.name || 'Workspace')}</b>${c.agent ? agentBadge(c.agent) : ''}${c.needsOwner ? needsPill : ''}<time>${ago(c.at)}${c.editedAt ? ' · edited' : ''}</time>${mine ? `<span class="sp"></span><button class="ibtn ibtn-xs" data-a="delComment" data-id="${esc(c.id)}" aria-label="Delete comment" data-tip="Delete">${ic('trash-2', 12)}</button>` : ''}</div><div class="md-prose">${markdownToHtml(c.text)}</div>
    <div class="reacts">${Object.entries(c.re || {})
      .filter(([, v]) => v.length)
      .map(
        ([e, v]) =>
          `<button class="react ${v.includes(D().me) ? 'mine' : ''}" data-a="react" data-id="${esc(c.id)}" data-e="${esc(e)}" aria-label="${esc(e)} ${v.length}" title="${esc(v.map(i => mem(i)?.name || i).join(', '))}">${esc(e)}<span class="num">${v.length}</span></button>`,
      )
      .join(
        '',
      )}<button class="react" data-a="pop" data-pop="emoji" data-id="${esc(c.id)}" aria-label="Add reaction" style="color:var(--text-3)">${ic('smile-plus', 13)}</button></div></div></div>`;
}
