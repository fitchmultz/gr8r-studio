import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDefaultState } from '../../src/core/domain/base.js';
import { adoptSyncedState } from '../../src/core/store.js';
import { createNeedsInboxController } from '../../src/features/mission-control.js';
import { requestUrl, setupBrowserEnv } from './sync-harness.js';

const { inboxCoverage, loadNeedsInbox, needsInboxData } = await import('../../src/features/needs-inbox.js');

await test('Mission Control pages through older unread blockers', async t => {
  setupBrowserEnv(t);
  const state = createDefaultState();
  state.data.notifs = [];
  state.data.unreadInboxCount = 201;
  adoptSyncedState(5, state);
  const notifications = Array.from({ length: 201 }, (_, i) => ({
    id: `n${i}`,
    type: 'blocker',
    read: false,
    ...(i === 200 ? { at: null } : { at: 1000 - i }),
  }));
  /** @type {number[]} */
  const offsets = [];
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path) => {
    const url = requestUrl(path);
    if (url === '/api/config') {
      return Response.json({ token: 'test-token' });
    }
    const params = new URL(url, 'http://localhost').searchParams;
    assert.equal(params.get('type'), 'blocker,mention');
    assert.equal(params.get('unread'), 'true');
    const offset = Number(params.get('offset'));
    offsets.push(offset);
    if (offsets.length === 1) {
      return Response.json({ total: notifications.length, rev: 4, inboxRev: 2, notifications: [{ id: 'outdated' }] });
    }
    return Response.json({ total: notifications.length, rev: 5, inboxRev: 5, notifications: notifications.slice(offset, offset + 200) });
  });
  await loadNeedsInbox();
  assert.deepEqual(offsets, [0, 1, 0, 200]);
  assert.deepEqual(
    needsInboxData().notifs.map(n => n.id),
    notifications.map(n => n.id),
  );
  assert.equal(needsInboxData().notifs.at(-1)?.at, undefined);
});

await test('dismissing an older inbox item invalidates a page already loading', async () => {
  const { data } = createDefaultState();
  data.notifs = [];
  data.unreadInboxCount = 2;
  /** @type {PromiseWithResolvers<import('../../types/fork-domain.js').WorkspaceNotif[]>} */
  const page = Promise.withResolvers();
  let rev = 1;
  const controller = createNeedsInboxController({
    getData: () => data,
    getRev: () => rev,
    getRoute: () => 'home',
    isEnabled: () => true,
    fetchOlder: () => (rev === 1 ? Promise.resolve([{ id: 'dismissed' }, { id: 'retained' }]) : page.promise),
    patchRead: () => Promise.resolve(),
  });
  await controller.load();
  rev = 2;
  const loading = controller.load();
  await controller.dismissOlder('dismissed');
  page.resolve([{ id: 'dismissed' }, { id: 'stale' }]);
  await loading;
  assert.deepEqual(
    controller.needsInboxData().notifs.map(notif => notif.id),
    ['retained'],
  );
});

await test('Mission Control rejects invalid inbox revision and total before adopting rows', async t => {
  setupBrowserEnv(t);
  const state = createDefaultState();
  state.data.notifs = [];
  state.data.unreadInboxCount = 1;
  for (const [rev, total] of /** @type {const} */ ([
    [-1, 1],
    [7, 1.5],
  ])) {
    adoptSyncedState(rev + 8, state);
    const fetchMock = t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ rev, total, notifications: [{ id: 'invalid' }] })));
    await loadNeedsInbox();
    assert.equal(
      needsInboxData().notifs.some(notif => notif.id === 'invalid'),
      false,
    );
    assert.equal(inboxCoverage(), 'Showing recent inbox items');
    fetchMock.mock.restore();
  }
});
