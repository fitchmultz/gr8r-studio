import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDefaultState } from '../../src/core/domain/base.js';
import { S } from '../../src/core/store.js';
import { decodeSyncResponse, isWorkspaceDelta, isWorkspaceState } from '../../src/core/sync/wire.js';
import { closeModal, createSyncAuth, openModal, requestUrl, setupBrowserEnv, toast, uploadBlobToServer, workspaceHeaders } from './sync-harness.js';

await test('workspaceHeaders falls back to /config on throwing storage and clears stale tokens when sign-in is required', async t => {
  await t.test('throwing localStorage falls back to /config', async st => {
    setupBrowserEnv(st, {
      customStorage: {
        length: 0,
        clear() {},
        getItem() {
          throw new Error('storage disabled');
        },
        key: () => null,
        removeItem() {},
        setItem() {},
      },
    });
    st.mock.method(globalThis, 'fetch', async () => Response.json({ token: 'bootstrapped-token' }));
    assert.deepEqual(await workspaceHeaders(), { authorization: 'Bearer bootstrapped-token' });
  });

  await t.test('authRequired clears saved token and rejects', async st => {
    const env = setupBrowserEnv(st, { storage: { 'gr8r.token': 'stale-token' } });
    st.mock.method(globalThis, 'fetch', async () => Response.json({ authRequired: true, token: null }));
    await assert.rejects(() => workspaceHeaders(), /Sign in to sync/);
    assert.equal(env.storageData.has('gr8r.token'), false);
  });
});

await test('blob uploads refresh a rejected token before failing', async t => {
  setupBrowserEnv(t);
  /** @type {Array<[string, unknown]>} */
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
    const url = requestUrl(path);
    const authorization = opts?.headers && 'authorization' in opts.headers ? opts.headers['authorization'] : undefined;
    calls.push([url, authorization]);
    if (url === '/api/blobs') {
      if (authorization === 'Bearer refreshed-token') {
        return Response.json({ blobId: 'b1', sizeBytes: 2, mime: 'text/plain', url: '/api/blobs/b1' });
      }
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }
    if (url === '/api/config') {
      return Response.json({ token: 'refreshed-token' });
    }
    throw new Error(`Unexpected ${url}`);
  });
  const result = await uploadBlobToServer(new Blob(['hi'], { type: 'text/plain' }));
  assert.ok(result !== null && typeof result === 'object' && 'blobId' in result);
  assert.equal(result.blobId, 'b1');
  assert.deepEqual(
    calls.map(call => call[0]),
    ['/api/blobs', '/api/config', '/api/blobs'],
  );
  assert.equal(calls[2]?.[1], 'Bearer refreshed-token');
});

await test('auth consumers share config bootstrap without cancelling each other', async t => {
  setupBrowserEnv(t, { storage: {} });
  const auth = createSyncAuth('/api');
  /** @type {PromiseWithResolvers<Response>} */
  const config = Promise.withResolvers();
  const calls = t.mock.method(globalThis, 'fetch', (/** @type {string | URL | Request} */ input, /** @type {RequestInit | undefined} */ init) => {
    if (requestUrl(input) === '/api/config') {
      return config.promise;
    }
    assert.deepEqual(init?.headers, { authorization: 'Bearer shared-token' });
    return Promise.resolve(Response.json({ rev: 1 }));
  });
  const caller = new AbortController();
  const first = auth.headers(caller.signal);
  const second = auth.request('/state', {});
  caller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(calls.mock.calls[0]?.arguments[1]?.signal?.aborted, false);
  config.resolve(Response.json({ token: 'shared-token' }));
  assert.equal((await second)?.ok, true);
  assert.deepEqual(await auth.headers(), { authorization: 'Bearer shared-token' });
  assert.equal(calls.mock.callCount(), 2);
});

await test('aborted token verification reports stopped sync and releases a late response', async t => {
  setupBrowserEnv(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const auth = createSyncAuth('/api');
  const lifetime = new AbortController();
  const unbind = auth.bindUi({
    signal: lifetime.signal,
    ui: () => Promise.resolve({ openModal, toast }),
    modalOpen: () => false,
    modalIdle: () => true,
    onConnected: () => assert.fail('Cancelled verification connected sync'),
  });
  t.after(() => {
    lifetime.abort();
    unbind();
    closeModal();
  });
  /** @type {PromiseWithResolvers<Response>} */
  const request = Promise.withResolvers();
  const verify = t.mock.method(globalThis, 'fetch', () => request.promise);
  await auth.openTokenModal();
  const modal = S.ui.modals.at(-1);
  assert.ok(modal);
  assert.equal(modal.id, 'sync-auth');
  assert.ok(modal.run);
  const submitting = modal.run('token');
  assert.ok(submitting instanceof Promise);
  assert.equal(verify.mock.callCount(), 1);
  lifetime.abort();
  const response = Response.json({ ok: true });
  request.resolve(response);
  assert.equal(await submitting, 'Sync is no longer running.');
  assert.equal(response.bodyUsed, true);
});

await test('workspace wire decoders reject malformed collections, keys, positions, and revisions', async () => {
  const state = createDefaultState();
  assert.equal(isWorkspaceState(state), true);
  /** @type {unknown[]} */
  const badStates = [
    { ...state, data: { ...state.data, tasks: undefined } },
    { ...state, data: { ...state.data, projects: [{ id: 'constructor' }] } },
    { ...state, data: { ...state.data, notifTotal: -1 } },
  ];
  for (const bad of badStates) {
    assert.equal(isWorkspaceState(bad), false);
  }
  assert.equal(isWorkspaceDelta({ positions: { tasks: [['t1', 0]] }, liteFeeds: { counts: { notifTotal: 0 } } }), true);
  /** @type {unknown[]} */
  const badDeltas = [
    { upserts: { unknownTable: [{ id: 't1' }] } },
    {
      positions: {
        tasks: [
          ['t1', 0],
          ['t2', 0],
        ],
      },
    },
    { metaDeleted: ['state.data'] },
    { liteFeeds: { counts: { notifTotal: Infinity } } },
  ];
  for (const bad of badDeltas) {
    assert.equal(isWorkspaceDelta(bad), false);
  }
  await assert.rejects(decodeSyncResponse(Response.json({ rev: -1, state })), /Invalid workspace response/);
  await assert.rejects(decodeSyncResponse(new Response('<html>')), error => error instanceof Error && error.cause instanceof SyntaxError);
});
