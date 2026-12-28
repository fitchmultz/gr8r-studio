/* ---------- NOTIFICATIONS ---------- */
import { ago, dayBucket, esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { D, S, hasMoreFeed, proj, remainingFeedCount, task, unreadNotifCount } from '../core/store.js';
import { empty, fmtComment } from '../ui/helpers.js';
import { notifIcon, notifText } from './inbox.js';

export function pageNotifications() {
  const f = S.ui.notifFilter;
  const base = D()
    .notifs.slice()
    .sort((a, b) => b.at - a.at);
  let ns = base;
  const unread = unreadNotifCount();
  const hasMore = hasMoreFeed('notifs');
  if (f === 'unread') ns = ns.filter(n => !n.read);
  const buckets = {};
  ns.forEach(n => (buckets[dayBucket(n.at)] ||= []).push(n));
  const hasRead = base.some(n => n.read);
  let emptyHtml = '';
  if (!ns.length) {
    if (!base.length && !hasMore) {
      emptyHtml = empty('bell-off', 'No notifications yet', 'Updates on tasks and projects you follow will show up here.');
    } else if (f === 'unread') {
      const showAll = hasRead ? `<button class="btn btn-secondary btn-sm" data-a="set" data-k="notifFilter" data-v="all">Show all</button>` : '';
      if (unread === 0) {
        emptyHtml = empty('bell-off', "You're all caught up.", 'No unread notifications.', showAll);
      } else if (hasMore) {
        emptyHtml = empty(
          'bell-off',
          'No unread notifications loaded',
          'Older notifications may still be unread. Use Load older notifications to check.',
          showAll,
        );
      } else {
        emptyHtml = empty('bell-off', 'No unread notifications here', 'Try Show all to see the rest of your notifications.', showAll);
      }
    } else {
      emptyHtml = empty('bell-off', 'No recent notifications', 'Use Load older notifications to see earlier updates.');
    }
  }
  return `<div class="page" style="max-width:820px">
    <div class="ph"><div><h1 class="row" style="gap:10px">Notifications ${unread ? `<span class="badge accent">${unread} unread</span>` : ''}</h1><p>Updates on tasks and projects you follow.</p></div>
      <div class="acts"><div class="seg" role="group" aria-label="Notification filter">${[
        ['all', 'All'],
        ['unread', 'Unread'],
      ]
        .map(([k, n]) => `<button class="${f === k ? 'on' : ''}" aria-pressed="${f === k}" data-a="set" data-k="notifFilter" data-v="${k}">${n}</button>`)
        .join('')}</div>
      <button class="btn btn-secondary" data-a="markAllRead" ${unread ? '' : 'disabled'}>${ic('check-check', 14)}Mark all as read</button>
      <button class="ibtn" data-a="go" data-r="settings" data-sec="inbox" data-tip="Notification preferences" aria-label="Notification preferences">${ic('settings-2', 16)}</button></div></div>
    ${
      ns.length
        ? Object.entries(buckets)
            .map(
              ([b, list]) =>
                `<div class="day-h">${b}</div><div class="panel" style="overflow:hidden">${list
                  .map(n => {
                    const t = n.task ? task(n.task) : null;
                    const p = n.project ? proj(n.project) : t ? proj(t.project) : null;
                    return `<div class="nrow ${n.read ? '' : 'unread'}" data-a="openNotif" data-id="${n.id}" role="button" tabindex="0">
        ${notifIcon(n)}<div class="grow" style="font-size:13px"><div>${notifText(n)}</div><div class="muted trunc" style="font-size:12.5px;margin-top:2px">${fmtComment(n.snippet)}</div><div class="faint" style="font-size:11.5px;margin-top:4px">${p ? esc(p.name) + ' · ' : ''}${ago(n.at)}</div></div>
        ${n.read ? '' : '<span style="width:7px;height:7px;border-radius:50%;background:var(--accent);margin-top:8px" aria-label="Unread"></span>'}
        <button class="ibtn ibtn-sm" data-a="toggleRead" data-id="${n.id}" data-tip="${n.read ? 'Mark as unread' : 'Mark as read'}" aria-label="Toggle read">${ic(n.read ? 'mail' : 'check', 14)}</button></div>`;
                  })
                  .join('')}</div>`,
            )
            .join('')
        : `<div class="panel">${emptyHtml}</div>`
    }
    ${hasMore ? `<div style="margin-top:14px;text-align:center"><button class="btn btn-secondary btn-sm" data-a="loadMoreNotifs">Load older notifications (${remainingFeedCount('notifs')} remaining)</button></div>` : ''}
  </div>`;
}
