import { S, appendFeedPage, getRev, getSyncedBase } from '../store.js';
import { hasActiveFeedFilter } from '../../features/needs-inbox.js';
import { getSyncSession } from './engine.js';
import { discardResponse, isCount, isWireRecord, readJson, sanitizeFeedRows } from './wire.js';

/** @import { FeedKind } from './engine.js' */
/** @typedef {NonNullable<ReturnType<typeof getSyncSession>>} Session */
const presentationKeys = ['byName', 'taskKey', 'taskTitle', 'projectKey', 'projectName'];

/** @param {Session} session @param {string} message @param {'info' | 'err'} kind */
async function announce(session, message, kind) {
  const ui = await session.uiReady;
  if (session.signal.aborted) {
    return;
  }
  const signIn = kind === 'err' && session.auth.needsSignIn();
  ui?.toast(message, { kind, ...(kind === 'info' ? { ms: 3200 } : {}), ...(signIn ? { action: 'Sign in', onAction: session.auth.openTokenModal } : {}) });
}

/** @param {FeedKind} kind @returns {number} */
const feedOffset = kind => (getSyncedBase()?.data[kind] ?? S.data[kind]).length;

/** @param {Session} session @param {FeedKind} kind @param {number} offset @returns {Promise<Response | null>} */
async function requestFeedPage(session, kind, offset) {
  const route = kind === 'notifs' ? 'inbox' : 'activity';
  const response = await session.request(`/${route}?offset=${offset}&limit=200`);
  if (response?.ok === true) {
    return response;
  }
  await discardResponse(response);
  if (!response) {
    await announce(
      session,
      session.auth.needsSignIn() ? 'Sign in to sync to load older items.' : 'Could not load older items. Check your connection and try again.',
      'err',
    );
  } else if (response.status !== 401) {
    await announce(session, `Could not load older items (HTTP ${response.status}).`, 'err');
  }
  return null;
}

/** @param {FeedKind} kind @param {unknown} raw */
function parseFeedPage(kind, raw) {
  if (!isWireRecord(raw) || !isCount(raw['rev']) || !isCount(raw['total'])) {
    throw new Error('Invalid feed response.');
  }
  const { rev, total, unreadCount } = raw;
  if (kind === 'notifs') {
    if (!isCount(unreadCount)) {
      throw new Error('Invalid feed response.');
    }
    return {
      rev,
      rows: sanitizeFeedRows(raw['notifications'], [...presentationKeys, 'taskStatus']),
      counts: { notifTotal: total, unreadInboxCount: unreadCount },
    };
  }
  return { rev, rows: sanitizeFeedRows(raw['activity'], presentationKeys), counts: { activityTotal: total } };
}

/** @param {Session} session @param {FeedKind} kind @param {number} added */
async function announceLoadedFeed(session, kind, added) {
  if (hasActiveFeedFilter(kind)) {
    const message = added > 0 ? `Loaded ${added} older item${added === 1 ? '' : 's'}; active filters may hide some.` : 'No new older items matched this page.';
    await announce(session, message, 'info');
  } else if (added === 0) {
    await announce(session, 'No older items remain on this page.', 'info');
  }
}

/** @param {Session} session @param {FeedKind} kind @returns {Promise<'loaded' | 'retry' | 'unavailable'>} */
async function loadPage(session, kind) {
  const offset = feedOffset(kind);
  const response = await requestFeedPage(session, kind, offset);
  if (!response || session.signal.aborted) {
    await discardResponse(response);
    return 'unavailable';
  }
  const page = parseFeedPage(kind, await readJson(response, 'Invalid feed response.'));
  session.signal.throwIfAborted();
  const before = S.data[kind].length;
  // Even a current response can start at the wrong offset after a concurrent pull.
  if (offset !== feedOffset(kind) || !appendFeedPage(kind, page.rows, page.counts, page.rev)) {
    if (page.rev > getRev()) {
      await session.pull();
    }
    return 'retry';
  }
  session.renderUi();
  await announceLoadedFeed(session, kind, S.data[kind].length - before);
  return 'loaded';
}

/** @param {FeedKind} kind @returns {Promise<boolean>} */
export async function loadMoreFeed(kind) {
  const session = getSyncSession();
  if (!session || session.loadingFeeds.has(kind)) {
    return false;
  }
  session.loadingFeeds.add(kind);
  try {
    for (let attempt = 0; attempt < 3 && !session.signal.aborted; attempt++) {
      const outcome = await loadPage(session, kind);
      if (outcome !== 'retry') {
        return outcome === 'loaded';
      }
    }
    await announce(session, 'Could not load older items. Try again.', 'err');
    return false;
  } catch (error) {
    const invalid = error instanceof Error && error.message === 'Invalid feed response.';
    await announce(
      session,
      invalid ? 'Could not load older items. The server returned an invalid response.' : 'Could not load older items. Check your connection and try again.',
      'err',
    );
    return false;
  } finally {
    session.loadingFeeds.delete(kind);
  }
}
