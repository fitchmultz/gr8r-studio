import { D, S, getRev } from '../core/store.js';
import { readAllInboxPages } from '../core/inbox-pages.js';
import { workspaceApi, workspaceHeaders } from './workspace-api.js';
import { createNeedsInboxController } from './mission-control.js';

/**
 * @typedef {import('../../types/fork-domain.js').WorkspaceData} WorkspaceData
 * @typedef {import('../../types/fork-domain.js').WorkspaceNotif} WorkspaceNotif
 * @typedef {import('../core/inbox-pages.js').InboxPage<WorkspaceNotif>} WorkspaceInboxPage
 */

/**
 * @param {unknown} value
 * @returns {value is WorkspaceNotif}
 */
function isNotif(value) {
  return typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string';
}

/**
 * @param {unknown} value
 * @returns {WorkspaceInboxPage}
 */
function parseInboxPage(value) {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('rev' in value) ||
    typeof value.rev !== 'number' ||
    !('total' in value) ||
    typeof value.total !== 'number' ||
    !('notifications' in value) ||
    !Array.isArray(value.notifications)
  ) {
    throw new Error('Invalid inbox page response.');
  }
  /** @type {WorkspaceNotif[]} */
  const notifications = value.notifications.filter(isNotif);
  if ('inboxRev' in value && typeof value.inboxRev === 'number') {
    return { rev: value.rev, inboxRev: value.inboxRev, total: value.total, notifications };
  }
  return { rev: value.rev, total: value.total, notifications };
}

/** @type {(() => void) | null} */
let renderFn = null;
/** @type {Promise<void>} */
const renderReady = (async () => {
  try {
    const mod = await import('../shell/render.js');
    renderFn = mod.render;
  } catch {
    /* ignore when shell render is unavailable */
  }
})();

/** @returns {Promise<void>} */
async function triggerRender() {
  if (!renderFn) {
    await renderReady;
  }
  renderFn?.();
}

const controller = createNeedsInboxController({
  getData: D,
  getRev,
  getRoute: () => S.ui.route,
  isEnabled: () => workspaceApi.length > 0,
  fetchOlder: async () => {
    const headers = await workspaceHeaders();
    const page = await readAllInboxPages(async offset => {
      const r = await fetch(`${workspaceApi}/inbox?type=blocker,mention&unread=true&offset=${offset}`, { headers });
      if (!r.ok) {
        throw new Error('Cannot load older inbox items.');
      }
      return parseInboxPage(await r.json());
    });
    return page.notifications;
  },
  patchRead: async id => {
    const r = await fetch(`${workspaceApi}/inbox/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { ...(await workspaceHeaders()), 'content-type': 'application/json' },
      body: JSON.stringify({ read: true }),
    });
    if (!r.ok) {
      throw new Error('Could not dismiss this inbox item.');
    }
  },
  onUpdate: triggerRender,
});

/** @returns {boolean} */
export const partialInbox = () => controller.partialInbox();
/** @returns {WorkspaceData} */
export const needsInboxData = () => controller.needsInboxData();
/** @returns {string} */
export const inboxCoverage = () => controller.inboxCoverage();
/** @returns {Promise<void>} */
export const loadNeedsInbox = () => controller.load();
/**
 * @param {string} id
 * @returns {Promise<void>}
 */
export const dismissOlder = id => controller.dismissOlder(id);

/** @param {'activity' | 'notifs'} kind @returns {boolean} */
export function hasActiveFeedFilter(kind) {
  const ui = S.ui;
  if (kind === 'notifs') {
    if (ui.route === 'inbox') {
      return (ui.inboxCat.length > 0 && ui.inboxCat !== 'all') || ui.inboxUnread;
    }
    return ui.route === 'notifications' && ui.notifFilter === 'unread';
  }
  const actFilter = typeof ui.actFilter === 'string' ? ui.actFilter : '';
  return ui.route === 'activity' && ((actFilter.length > 0 && actFilter !== 'all') || Boolean(ui.actAgent) || Boolean(ui.actProject));
}
