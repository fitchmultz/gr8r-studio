import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDefaultState } from '../../src/core/domain/base.js';
import { S, adoptSyncedState } from '../../src/core/store.js';
import { isWireRecord } from '../../src/core/sync/wire.js';
import { A, IN, loadMoreFeed, patchProp, requestUrl, setupBrowserEnv } from './sync-harness.js';

/** @param {Blob | undefined} blob @returns {Promise<Record<string, unknown>>} */
async function exportedData(blob) {
  assert.ok(blob);
  /** @type {unknown} */
  const parsed = JSON.parse(await blob.text());
  assert.ok(isWireRecord(parsed));
  const data = parsed['data'];
  assert.ok(isWireRecord(data));
  return data;
}

await test('loadMoreFeed keeps the global cursor and reports filtered or failed pages', async t => {
  const env = setupBrowserEnv(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = createDefaultState();
  state.data.notifs = [
    { id: 'n1', at: 30, read: false, type: 'mention', text: 'one', snippet: '' },
    { id: 'n2', at: 20, read: false, type: 'mention', text: 'two', snippet: '' },
  ];
  state.data.notifTotal = 4;
  state.data.unreadInboxCount = 2;
  adoptSyncedState(5, state);
  S.ui.route = 'inbox';
  S.ui.inboxCat = 'mention';
  S.ui.inboxUnread = true;
  /** @type {string[]} */
  const urls = [];
  const unavailable = Response.json({ error: 'unavailable' }, { status: 503 });
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path) => {
    const url = requestUrl(path);
    urls.push(url);
    if (url === '/api/inbox?offset=2&limit=200') {
      return Response.json({
        rev: 5,
        total: 4,
        unreadCount: 2,
        notifications: [
          { id: 'n3', at: 10, read: false, type: 'mention', text: 'old', snippet: '' },
          { id: 'n4', at: 5, read: false, type: 'mention', text: 'older', snippet: '' },
        ],
      });
    }
    return unavailable;
  });
  assert.equal(await loadMoreFeed('notifs'), true);
  assert.deepEqual(urls, ['/api/inbox?offset=2&limit=200']);
  assert.equal(S.data.notifs.length, 4);
  assert.equal(S.data.notifTotal, 4);
  assert.match(env.messages.join(''), /active filters/);

  S.ui.route = 'activity';
  const beforeErr = env.messages.length;
  assert.equal(await loadMoreFeed('activity'), false);
  assert.equal(unavailable.bodyUsed, true);
  assert.match(env.messages.slice(beforeErr).join(''), /Could not load older items/);
});

await test('loadMoreFeed retries when a deletion shifts the server page offset during the request', async t => {
  setupBrowserEnv(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = createDefaultState();
  state.data.notifs = [
    { id: 'newer', at: 30 },
    { id: 'recent', at: 20 },
  ];
  state.data.notifTotal = 4;
  adoptSyncedState(5, state);
  const older = [
    { id: 'older', at: 10 },
    { id: 'oldest', at: 5 },
  ];
  /** @type {number[]} */
  const offsets = [];
  t.mock.method(globalThis, 'fetch', (/** @type {string | URL | Request} */ input) => {
    const url = new URL(requestUrl(input), 'http://localhost');
    assert.equal(url.pathname, '/api/inbox');
    const offset = Number(url.searchParams.get('offset'));
    offsets.push(offset);
    if (offsets.length === 1) {
      const updated = structuredClone(state);
      updated.data.notifs = updated.data.notifs.slice(1);
      updated.data.notifTotal = 3;
      adoptSyncedState(6, updated);
    }
    const notifications = [{ id: 'recent', at: 20 }, ...older].slice(offset);
    return Promise.resolve(Response.json({ rev: 6, total: 3, unreadCount: 3, notifications }));
  });
  assert.equal(await loadMoreFeed('notifs'), true);
  assert.deepEqual(offsets, [2, 1]);
  assert.deepEqual(
    S.data.notifs.map(row => row.id),
    ['recent', 'older', 'oldest'],
  );
});

await test('exportWorkspace handles legacy snapshots without teams and fresh servers without state', async t => {
  /** @type {Blob[]} */
  const blobs = [];
  let clicks = 0;
  const env = setupBrowserEnv(t, {
    onCreateElement: () => ({
      setAttribute() {},
      querySelector: () => ({}),
      click() {
        clicks++;
      },
    }),
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(URL, 'createObjectURL', (/** @type {Blob | MediaSource} */ blob) => {
    assert.ok(blob instanceof Blob);
    blobs.push(blob);
    return `blob:test-export-${blobs.length}`;
  });
  t.mock.method(URL, 'revokeObjectURL', () => {});
  const exportWorkspace = A.exportWorkspace;
  assert.ok(exportWorkspace);
  const legacyState = createDefaultState();
  assert.ok(Reflect.deleteProperty(legacyState.data, 'teams'));
  /** @type {{ rev: number; state: unknown }} */
  let serverReply = { rev: 4, state: legacyState };
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path) => {
    const url = requestUrl(path);
    if (url === '/api/config') {
      return Response.json({ token: 'test-token' });
    }
    return url === '/api/state' ? Response.json(serverReply) : Response.json({ ok: true });
  });

  await exportWorkspace();
  assert.equal(clicks, 1);
  assert.equal(env.messages.length, 0);
  assert.equal(Object.hasOwn(await exportedData(blobs[0]), 'teams'), false);

  serverReply = { rev: 0, state: null };
  adoptSyncedState(0, createDefaultState());
  await exportWorkspace();
  assert.equal(blobs.length, 2);
  const fallbackData = await exportedData(blobs[1]);
  assert.ok(Array.isArray(fallbackData['tasks']) && fallbackData['tasks'].length > 0);
});

await test('synced import explains replacement and stores droppedFiles notice for post-reload toast', async t => {
  /** @type {PromiseWithResolvers<void>} */
  const reloaded = Promise.withResolvers();
  setupBrowserEnv(t, {
    storage: { 'gr8r.token': 'test-token' },
    location: {
      hash: '',
      reload: reloaded.resolve,
    },
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {Map<string, string>} */
  const sessionData = new Map();
  class FakeInput {
    /** @type {Array<{ text: () => Promise<string> }>} */
    files = [{ text: async () => JSON.stringify(createDefaultState()) }];
    value = 'export.json';
  }
  patchProp(t, globalThis, 'sessionStorage', {
    getItem: (/** @type {string} */ key) => sessionData.get(key) ?? null,
    setItem: (/** @type {string} */ key, /** @type {unknown} */ value) => sessionData.set(key, String(value)),
    removeItem: (/** @type {string} */ key) => sessionData.delete(key),
  });
  patchProp(t, globalThis, 'HTMLInputElement', FakeInput);
  adoptSyncedState(4, createDefaultState());
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
    const url = requestUrl(path);
    if (url === '/api/config') {
      return Response.json({ token: 'test-token' });
    }
    if (url === '/api/state') {
      return Response.json({ rev: 4, state: createDefaultState() });
    }
    if (url === '/api/sync' && opts?.method === 'POST') {
      return Response.json({ rev: 5, droppedFiles: ['spec.pdf', 'logo.png'] });
    }
    return Response.json({ ok: true });
  });
  const importHandler = IN.importWorkspace;
  assert.ok(typeof importHandler === 'function');
  await importHandler(new FakeInput());
  const modal = S.ui.modals.at(-1);
  assert.ok(modal);
  assert.equal(modal.type, 'confirm');
  assert.ok(typeof modal.body === 'string');
  assert.match(modal.body, /entire shared workspace/);
  assert.match(modal.body, /Attachment files are not included/);
  assert.equal(modal.typeName, undefined);
  A.confirmOk();
  await reloaded.promise;
  const noticeRaw = sessionData.get('gr8r.importNotice');
  assert.ok(typeof noticeRaw === 'string');
  assert.deepEqual(JSON.parse(noticeRaw), ['spec.pdf', 'logo.png']);
});
