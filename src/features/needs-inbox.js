import { D, S, getRev } from '../core/store.js';
import { readAllInboxPages } from '../core/inbox-pages.js';
import { workspaceApi, workspaceHeaders } from './workspace-api.js';
import { render } from '../shell/render.js';
import { createNeedsInboxController } from './mission-control.js';

const controller = createNeedsInboxController({
  getData: D,
  getRev,
  getRoute: () => S.ui.route,
  isEnabled: () => Boolean(workspaceApi),
  fetchOlder: async () => {
    const headers = await workspaceHeaders();
    const page = await readAllInboxPages(async offset => {
      const r = await fetch(`${workspaceApi}/inbox?type=blocker,mention&unread=true&offset=${offset}`, { headers });
      if (!r.ok) throw new Error('Cannot load older inbox items.');
      return r.json();
    });
    return page.notifications;
  },
  patchRead: async id => {
    const r = await fetch(workspaceApi + '/inbox/' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: { ...(await workspaceHeaders()), 'content-type': 'application/json' },
      body: JSON.stringify({ read: true }),
    });
    if (!r.ok) throw new Error('Could not dismiss this inbox item.');
  },
  onUpdate: render,
});

export const partialInbox = () => controller.partialInbox();
export const needsInboxData = () => controller.needsInboxData();
export const inboxCoverage = () => controller.inboxCoverage();
export const loadNeedsInbox = () => controller.load();
export const dismissOlder = id => controller.dismissOlder(id);
