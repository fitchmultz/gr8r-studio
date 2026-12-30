import { hasText } from '../core/domain/base.js';
import { ui } from './actions-state.js';
import { D, adjustUnreadCount, save, unreadNotifCount } from '../core/store.js';
import { isSyncEnabled, markAllInboxReadRemote } from '../core/sync/engine.js';
import { loadMoreFeed } from '../core/sync/feed.js';
import { dismissOlder } from '../features/needs-inbox.js';
import { toast } from '../ui/toast.js';
import { focusKey, go, render } from '../shell/render.js';
import { errorMessage } from './actions-utils.js';
import { openTask } from './actions-tasks.js';
/** @import { ActionTarget } from './actions-state.js' */

/** @param {ActionTarget} el */
const dismissNeeds = async el => {
  const id = el.dataset['id'];
  if (!hasText(id)) {
    return;
  }
  const n = D().notifs.find(x => x.id === id);
  if (n) {
    if (n.read ?? false) {
      return;
    }
    toggleRead(el);
    toast('Notification dismissed', {
      action: 'Undo',
      onAction: () => {
        const cur = D().notifs.find(x => x.id === id);
        if (cur && (cur.read ?? false)) {
          toggleRead({ dataset: { id } });
        }
      },
    });
    return;
  }
  try {
    await dismissOlder(id);
    toast('Notification dismissed');
  } catch (e) {
    toast(errorMessage(e, 'Could not dismiss the notification.'), { kind: 'err' });
  }
};

/* inbox & notifications */
/** @param {ActionTarget} el */
const selNotif = el => {
  const n = D().notifs.find(x => x.id === el.dataset['id']);
  if (!n) {
    return;
  }
  if (!(n.read ?? false)) {
    adjustUnreadCount(-1);
  }
  n.read = true;
  ui.inboxSel = n.id;
  save();
  render();
};
/** @param {ActionTarget} el */
const toggleRead = el => {
  const n = D().notifs.find(x => x.id === el.dataset['id']);
  if (!n) {
    return;
  }
  adjustUnreadCount((n.read ?? false) ? 1 : -1);
  n.read = !(n.read ?? false);
  save();
  render();
};
const markAllRead = async () => {
  if (!(unreadNotifCount() !== 0)) {
    return;
  }
  if (isSyncEnabled()) {
    if (!(await markAllInboxReadRemote())) {
      toast('Could not mark all notifications as read. Try again.', { kind: 'err' });
      return;
    }
  } else {
    for (const n of D().notifs) {
      n.read = true;
    }
    if ('unreadInboxCount' in D()) {
      D().unreadInboxCount = 0;
    }
    save();
    render();
  }
  toast('Marked all notifications as read.');
};
const loadMoreNotifs = () => {
  return loadMoreFeed('notifs');
};
const loadMoreActivity = () => {
  return loadMoreFeed('activity');
};
const toggleUnreadOnly = () => {
  ui.inboxUnread = !ui.inboxUnread;
  render();
};
/** @param {HTMLElement} el */
const openNotif = el => {
  const n = D().notifs.find(x => x.id === el.dataset['id']);
  if (!n) {
    return;
  }
  if (!(n.read ?? false)) {
    adjustUnreadCount(-1);
  }
  n.read = true;
  save();
  if (hasText(n.task)) {
    ui.drawerOpener = focusKey(el);
    openTask({ dataset: { id: n.task } });
  } else if (hasText(n.project)) {
    go('project', { id: n.project, tab: 'overview' });
  }
};

export const notificationsActions = { dismissNeeds, selNotif, toggleRead, markAllRead, loadMoreNotifs, loadMoreActivity, toggleUnreadOnly, openNotif };
