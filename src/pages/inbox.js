/* ---------- INBOX ---------- */
import { MOD, ago, esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { D, S, commentsOf, hasMoreFeed, mem, pColor, proj, remainingFeedCount, task, unreadNotifCount } from '../core/store.js';
import { agentBadge, av, empty, fmtComment } from '../ui/helpers.js';
import { prLink } from '../ui/execution.js';
import { cellAssignee, cellDue, cellPrio, cellStatus } from '../components/task-list.js';
import { commentHtml } from '../overlays/drawer.js';

export function pageInbox() {
  const cats = [
    ['all', 'All'],
    ['blocker', 'Needs You'],
    ['mention', 'Mentions'],
    ['assign', 'Assignments'],
    ['comment', 'Comments'],
    ['update', 'Updates'],
  ];
  const cat = S.ui.inboxCat;
  const base = D()
    .notifs.slice()
    .sort((a, b) => b.at - a.at);
  const count = k => (k === 'all' ? unreadNotifCount() : base.filter(n => n.type === k && !n.read).length);
  const sel = D().notifs.find(n => n.id === S.ui.inboxSel) || null;
  const hasMore = hasMoreFeed('notifs');
  let ns = base.filter(n => cat === 'all' || n.type === cat);
  if (S.ui.inboxUnread) ns = ns.filter(n => !n.read || (sel && n.id === sel.id));
  const catName = cats.find(([k]) => k === cat)?.[1] || 'this category';
  const unreadTotal = unreadNotifCount();
  let emptyTitle = "You're all caught up.";
  let emptyCopy = 'New mentions, assignments, and comments will show up here.';
  if (!base.length && !hasMore) {
    emptyTitle = 'No notifications yet';
  } else if (S.ui.inboxUnread && unreadTotal === 0) {
    emptyCopy = cat !== 'all' ? `No unread notifications in ${catName}.` : 'No unread notifications.';
  } else if (hasMore) {
    emptyTitle = S.ui.inboxUnread ? 'No unread notifications loaded' : 'No notifications in this view';
    emptyCopy = S.ui.inboxUnread
      ? 'Older notifications may still be unread. Use Load older to check.'
      : 'Older notifications may match this view. Use Load older to check.';
  } else if (S.ui.inboxUnread) {
    emptyTitle = cat !== 'all' ? `No unread notifications in ${catName}` : 'No unread notifications in this view';
    emptyCopy = 'Try another category or clear the Unread filter.';
  } else if (cat !== 'all') {
    emptyTitle = `No notifications in ${catName}`;
    emptyCopy = 'Try another category.';
  }
  return `<div class="page flush">
    <div style="display:grid;grid-template-columns:minmax(0,420px) minmax(0,1fr);flex:1;min-height:0" class="inbox-grid">
      <style>@media(max-width:900px){.inbox-grid{grid-template-columns:minmax(0,1fr)!important}.inbox-prev{display:${sel ? 'flex' : 'none'}!important;position:fixed;inset:0;z-index:48;background:var(--surface)}}</style>
      <div style="border-right:1px solid var(--border);display:flex;flex-direction:column;min-height:0">
        <div style="padding:18px var(--gutter) 0" class="row"><h1 style="font-size:var(--fs-xl);margin:0;font-weight:600;letter-spacing:-.015em">Inbox</h1><span class="sp"></span>
          <label class="row" style="font-size:12px;color:var(--text-2);gap:6px;cursor:pointer"><input type="checkbox" class="toggle" data-a="toggleUnreadOnly" ${S.ui.inboxUnread ? 'checked' : ''}>Unread</label>
          <button class="ibtn ibtn-sm" data-a="markAllRead" data-tip="Mark all as read" aria-label="Mark all as read">${ic('check-check', 15)}</button></div>
        <div class="tabs inbox-tabs" role="tablist" aria-label="Inbox categories">${cats.map(([k, n]) => `<button role="tab" aria-selected="${cat === k}" class="tab ${cat === k ? 'on' : ''}" data-a="set" data-k="inboxCat" data-v="${k}">${n}${count(k) ? `<span class="cnt">${count(k)}</span>` : ''}</button>`).join('')}</div>
        <div class="inbox-list" data-keep="inbox-list">
          ${ns.length ? ns.map(n => inboxItem(n, sel && sel.id === n.id)).join('') : empty('inbox', emptyTitle, emptyCopy, '', 'sm')}
          ${hasMore ? `<div style="padding:12px var(--gutter);text-align:center"><button class="btn btn-secondary btn-sm" data-a="loadMoreNotifs">Load older (${remainingFeedCount('notifs')} more)</button></div>` : ''}
        </div>
      </div>
      <div class="inbox-prev" style="display:flex;flex-direction:column;min-height:0;overflow-y:auto">${sel ? inboxPreview(sel) : `<div class="fullstate"><div class="box"><div class="empty-state" style="padding:0"><div class="glyph">${ic('mail-open', 20)}</div><h2 class="es-h">Select a notification</h2><p>Read the conversation and reply without leaving your inbox.</p></div></div></div>`}</div>
    </div>
  </div>`;
}
export function notifText(n) {
  const t = n.task ? task(n.task) : null;
  const p = n.project ? proj(n.project) : t ? proj(t.project) : null;
  const who = n.by ? `<b style="font-weight:600">${esc(mem(n.by)?.name)}</b>` : '';
  const bot = n.agent ? ` ${agentBadge(n.agent)}` : '';
  if (!n.by && p && !t) return `<b style="font-weight:600">${esc(n.text)}</b>`;
  if (!n.by && t) return `<b style="font-weight:600">${esc(t.title)}</b> <span class="muted">${esc(n.text)}</span>`;
  return `${who}${bot} <span class="muted">${esc(n.text)}</span> ${t ? `<b style="font-weight:500">${esc(t.title)}</b>` : ''}`;
}
export function notifIcon(n) {
  if (n.type === 'blocker') return `<span class="av md" style="--c:var(--red)">${ic('octagon-alert', 13)}</span>`;
  if (n.by) return av(n.by, 'md', false);
  const i = n.type === 'update' && n.project ? 'triangle-alert' : 'clock';
  return `<span class="av md" style="--c:${n.project ? 'var(--red)' : 'var(--amber)'}">${ic(i, 13)}</span>`;
}
export function inboxItem(n, on) {
  const t = n.task ? task(n.task) : null;
  const p = n.project ? proj(n.project) : t ? proj(t.project) : null;
  const typeIc = { blocker: 'octagon-alert', mention: 'at-sign', assign: 'user-plus', comment: 'message-square', update: 'refresh-cw' }[n.type] || 'bell';
  return `<div class="row" style="align-items:flex-start;gap:10px;padding:12px var(--gutter);border-bottom:1px solid var(--divider);cursor:pointer;position:relative;${on ? 'background:var(--surface-2);' : ''}" data-a="selNotif" data-id="${n.id}" role="button" tabindex="0">
    ${!n.read ? '<span style="position:absolute;left:6px;top:22px;width:6px;height:6px;border-radius:50%;background:var(--accent)" aria-label="Unread"></span>' : ''}
    ${notifIcon(n)}
    <div class="grow" style="font-size:13px;line-height:1.45">
      <div>${notifText(n)}</div>
      <div class="trunc muted" style="font-size:12.5px;margin-top:2px">${fmtComment(n.snippet)}</div>
      <div class="row" style="gap:6px;margin-top:5px;font-size:11.5px;color:var(--text-3)">${ic(typeIc, 11)}${p ? `<span class="pdot" style="--c:${pColor(p)};width:6px;height:6px"></span>${esc(p.name)}` : ''}<span>·</span><span>${ago(n.at)}</span></div>
    </div>
    <button class="ibtn ibtn-xs" data-a="toggleRead" data-id="${n.id}" data-tip="${n.read ? 'Mark as unread' : 'Mark as read'}" aria-label="${n.read ? 'Mark as unread' : 'Mark as read'}">${ic(n.read ? 'mail' : 'mail-open', 13)}</button>
  </div>`;
}
export function inboxPreview(n) {
  const t = n.task ? task(n.task) : null;
  const p = n.project ? proj(n.project) : t ? proj(t.project) : null;
  const readBtn = `<button class="ibtn ibtn-sm" data-a="toggleRead" data-id="${esc(n.id)}" data-tip="${n.read ? 'Mark as unread' : 'Mark as read'}" aria-label="${n.read ? 'Mark as unread' : 'Mark as read'}">${ic(n.read ? 'mail' : 'mail-open', 15)}</button>`;
  if (!t)
    return `<div style="padding:24px 28px"><div class="row" style="margin:-4px 0 12px -8px"><button class="btn btn-sm btn-ghost" data-a="set" data-k="inboxSel" data-v="">${ic('arrow-left', 14)}Back</button><span class="sp"></span>${readBtn}</div><div class="alert danger">${ic('triangle-alert', 16)}<div><b>${esc(n.text)}</b><div class="muted" style="margin-top:2px">${esc(n.snippet)}</div></div></div>${p ? `<div style="margin-top:14px"><button class="btn btn-secondary" data-a="go" data-r="project" data-id="${p.id}" data-tab="overview">Open project</button></div>` : ''}</div>`;
  const allComments = commentsOf(t.id);
  const cs = allComments.slice(-4);
  const earlier = allComments.slice(0, Math.max(0, allComments.length - 4));
  return `<div class="row" style="height:46px;padding:0 16px;border-bottom:1px solid var(--border);gap:8px;flex-shrink:0">
      <button class="ibtn ibtn-sm" data-a="set" data-k="inboxSel" data-v="" aria-label="Back">${ic('arrow-left', 15)}</button>
      ${p ? `<span class="pdot" style="--c:${pColor(p)}"></span><span class="muted" style="font-size:12.5px">${esc(p.name)}</span>` : ''}<span class="faint mono">${t.key}</span><span class="sp"></span>
      ${readBtn}
      <button class="btn btn-sm btn-secondary" data-a="openTask" data-id="${t.id}">${ic('panel-right-open', 14)}Open task</button></div>
    <div style="padding:24px 28px;max-width:720px;width:100%">
      <h2 style="font-size:var(--fs-xl);margin:0 0 10px;font-weight:600;letter-spacing:-.015em">${esc(t.title)}</h2>
      <div class="row" style="flex-wrap:wrap;gap:4px;margin-bottom:18px">${cellStatus(t)}${(t.prs || []).map(pr => prLink(pr)).join('')}${cellAssignee(t)}${cellPrio(t)}${cellDue(t)}</div>
      <div class="eyebrow" style="margin-bottom:4px">Conversation${allComments.length ? ` · ${allComments.length}` : ''}</div>
      ${earlier.length ? `<details style="margin:6px 0 10px"><summary class="faint" style="font-size:12px;cursor:pointer">Show ${earlier.length} earlier repl${earlier.length === 1 ? 'y' : 'ies'}</summary>${earlier.map(commentHtml).join('')}</details>` : ''}
      ${cs.length ? cs.map(commentHtml).join('') : `<p class="muted">${esc(n.snippet)}</p>`}
      <div class="grow" style="position:relative"><div class="cbox" style="margin-top:10px"><textarea id="inbox-reply" data-in="draft" data-id="${t.id}" data-key-mod-enter="postComment" placeholder="Reply… use @ to mention" aria-label="Reply">\n${esc(S.ui.drafts[t.id] || '')}</textarea>
      <div class="row"><span class="faint" style="font-size:11.5px">${MOD}+Enter to send</span><span class="sp"></span><button class="btn btn-primary btn-sm" data-a="postComment" data-id="${t.id}">Reply</button></div></div></div>
    </div>`;
}
