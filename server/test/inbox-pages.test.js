import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test as nodeTest } from 'node:test';
import { createDefaultState } from '../../src/core/domain/base.js';
import { adoptSyncedState } from '../../src/core/store.js';
import { createNeedsInboxController } from '../../src/features/mission-control.js';

/** @returns {string} */
function requestUrl(/** @type {string | URL | Request} */ input) {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

// Supply Vite's build-time inputs and skip DOM rendering so Mission Control's
// inbox loader runs against the real store and needs-inbox modules.
const globalKeys = ['document', 'location', 'localStorage'];
const originalGlobals = globalKeys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
after(() => {
  globalKeys.forEach((key, i) => {
    const previous = originalGlobals[i];
    if (previous) {
      Object.defineProperty(globalThis, key, previous);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  });
});
Object.defineProperty(globalThis, 'document', {
  configurable: true,
  writable: true,
  value: {
    querySelectorAll: () => [],
    querySelector: () => ({ appendChild() {} }),
    createElement: () => ({ setAttribute() {}, querySelector: () => ({}) }),
  },
});
Object.defineProperty(globalThis, 'location', {
  configurable: true,
  writable: true,
  value: { hash: '' },
});
/** @type {Storage} */
const fakeStorage = {
  length: 0,
  clear() {},
  getItem: () => 'test-token',
  key: () => null,
  removeItem() {},
  setItem() {},
};
globalThis.localStorage = fakeStorage;
const hooks = registerHooks({
  load(url, ctx, next) {
    /** @param {string} source */
    const stub = source => ({ format: 'module', shortCircuit: true, source });
    if (url === 'virtual:icons') {
      return stub('export const ICONS = {};');
    }
    if (url.endsWith('/shell/render.js')) {
      return stub('export function render() {}');
    }
    const loaded = next(url, ctx);
    if (url.endsWith('/core/sync/auth.js')) {
      const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);
      return stub(`import.meta.env = { VITE_SYNC_URL: '/api' };\n${source}`);
    }
    return loaded;
  },
});
const { inboxCoverage, loadNeedsInbox, needsInboxData } = await import('../../src/features/needs-inbox.js');
hooks.deregister();

nodeTest('Mission Control pages through older unread blockers', async t => {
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
  /** @type {unknown} */
  const inbox = needsInboxData();
  assert.ok(inbox !== null && typeof inbox === 'object' && 'notifs' in inbox && Array.isArray(inbox.notifs));
  const ids = inbox.notifs.map(
    /** @param {unknown} n */ n => {
      assert.ok(n !== null && typeof n === 'object' && 'id' in n && typeof n.id === 'string');
      return n.id;
    },
  );
  assert.deepEqual(
    ids,
    notifications.map(n => n.id),
  );
  assert.equal(needsInboxData().notifs.at(-1)?.at, undefined);
});

nodeTest('dismissing an older inbox item invalidates a page already loading', async () => {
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

nodeTest('Mission Control rejects invalid inbox revision and total before adopting rows', async t => {
  assert.equal(globalThis.localStorage, fakeStorage);
  const state = createDefaultState();
  state.data.notifs = [];
  state.data.unreadInboxCount = 1;
  for (const [rev, total] of /** @type {const} */ ([
    [-1, 1],
    [7, 1.5],
  ])) {
    adoptSyncedState(rev + 8, state);
    t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ rev, total, notifications: [{ id: 'invalid' }] })));
    await loadNeedsInbox();
    assert.equal(
      needsInboxData().notifs.some(notif => notif.id === 'invalid'),
      false,
    );
    assert.equal(inboxCoverage(), 'Showing recent inbox items');
    t.mock.restoreAll();
  }
});
