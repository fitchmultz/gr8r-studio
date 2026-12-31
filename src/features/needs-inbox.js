import { D, S, getRev, proj, task } from '../core/store.js';
import { canSeeProject, visibleProjectsOf } from '../core/domain/lookups.js';
import { readAllInboxPages } from '../core/inbox-pages.js';
import { activeSyncSignal } from '../core/sync/engine.js';
import { discardResponse, isCount, isFeedRow, isWireRecord, readJson } from '../core/sync/wire.js';
import { requestWorkspace, workspaceApi } from './workspace-api.js';
import { createNeedsInboxController, resolveActiveFilter } from './mission-control.js';

/**
 * @typedef {import('../../types/fork-domain.js').WorkspaceData} WorkspaceData
 * @typedef {import('../../types/fork-domain.js').WorkspaceNotif} WorkspaceNotif
 * @typedef {import('../core/inbox-pages.js').InboxPage<WorkspaceNotif>} WorkspaceInboxPage
 */

/**
 * @param {unknown} value
 * @returns {WorkspaceNotif}
 */
function parseNotif(value) {
  if (!isFeedRow(value)) {
    throw new Error('Invalid inbox page response.');
  }
  const { at, ...row } = value;
  return at === null || at === undefined ? row : { ...row, at };
}

/**
 * @param {unknown} value
 * @returns {WorkspaceInboxPage}
 */
function parseInboxPage(value) {
  if (!isWireRecord(value)) {
    throw new Error('Invalid inbox page response.');
  }
  const { rev, total, notifications, inboxRev } = value;
  if (!isCount(rev) || !isCount(total) || (inboxRev !== undefined && !isCount(inboxRev)) || !Array.isArray(notifications)) {
    throw new Error('Invalid inbox page response.');
  }
  return { rev, total, notifications: notifications.map(parseNotif), ...(inboxRev === undefined ? {} : { inboxRev }) };
}

/** @type {(() => void) | null} */
let renderFn = null;

/** @param {() => void} render */
export function registerNeedsInboxRenderer(render) {
  renderFn = render;
}

const controller = createNeedsInboxController({
  getData: D,
  getRev,
  getRoute: () => S.ui.route,
  isEnabled: () => workspaceApi.length > 0,
  fetchOlder: async signal => {
    const page = await readAllInboxPages(async offset => {
      const r = await requestWorkspace(`/inbox?type=blocker,mention&unread=true&offset=${offset}`, signal ? { signal } : {});
      if (!r.ok) {
        await discardResponse(r);
        throw new Error('Cannot load older inbox items.');
      }
      const body = await readJson(r, 'Invalid inbox page response.');
      signal?.throwIfAborted();
      return parseInboxPage(body);
    });
    return page.notifications;
  },
  patchRead: async (id, signal) => {
    const r = await requestWorkspace(`/inbox/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ read: true }),
      ...(signal ? { signal } : {}),
    });
    await discardResponse(r);
    if (!r.ok) {
      throw new Error('Could not dismiss this inbox item.');
    }
  },
  onUpdate: () => renderFn?.(),
});

/** @returns {boolean} */
export const partialInbox = () => controller.partialInbox();
/** @returns {WorkspaceData} */
export const needsInboxData = () => controller.needsInboxData();
/** @returns {string} */
export const inboxCoverage = () => controller.inboxCoverage();
/** @param {AbortSignal} [signal] @returns {AbortSignal | undefined} */
function lifecycleSignal(signal) {
  const active = activeSyncSignal();
  return signal && active ? AbortSignal.any([signal, active]) : (signal ?? active);
}

/** @param {AbortSignal} [signal] @returns {Promise<void>} */
export const loadNeedsInbox = signal => controller.load(lifecycleSignal(signal));
/**
 * @param {string} id
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export const dismissOlder = (id, signal) => controller.dismissOlder(id, lifecycleSignal(signal));

/** @param {'activity' | 'notifs'} kind @returns {boolean} */
export function hasActiveFeedFilter(kind) {
  const ui = S.ui;
  if (kind === 'notifs') {
    if (ui.route === 'inbox') {
      return (ui.inboxCat.length > 0 && ui.inboxCat !== 'all') || ui.inboxUnread;
    }
    return ui.route === 'notifications' && ui.notifFilter === 'unread';
  }
  if (ui.route !== 'activity') {
    return false;
  }
  const actFilter = typeof ui['actFilter'] === 'string' ? ui['actFilter'] : '';
  if (actFilter.length > 0 && actFilter !== 'all') {
    return true;
  }
  const data = D();
  const projects = visibleProjectsOf(data);
  const projectIds = projects.map(p => p.id);
  const agents = [
    ...new Set(
      data.activity
        .filter(a => {
          const directProject = proj(a.project);
          if (directProject && !canSeeProject(data, directProject)) {
            return false;
          }
          const linkedTask = typeof a.task === 'string' && a.task.length > 0 ? task(a.task) : undefined;
          const taskProject = linkedTask ? proj(linkedTask.project) : undefined;
          return !taskProject || canSeeProject(data, taskProject);
        })
        .map(a => a.agent)
        .filter(/** @returns {a is string} */ a => typeof a === 'string' && a.length > 0),
    ),
  ];
  return resolveActiveFilter(ui, 'actAgent', agents).length > 0 || resolveActiveFilter(ui, 'actProject', projectIds).length > 0;
}
