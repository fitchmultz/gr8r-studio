import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createDefaultState } from '../../src/core/domain.js';
import { S, adoptSyncedState, getPendingSave, getRev, save, setOnSave } from '../../src/core/store.js';

// Supply Vite's build-time inputs and skip DOM rendering, keeping the real action,
// store, mutation and sync modules together in this test process.
const messages = [];
globalThis.document = {
  querySelectorAll: () => [],
  querySelector: () => ({ appendChild: el => messages.push(el.innerHTML) }),
  createElement: () => ({ setAttribute() {}, querySelector: () => ({}) }),
};
globalThis.location = { hash: '' };
globalThis.localStorage = { getItem: () => 'test-token' };
const hooks = registerHooks({
  load(url, ctx, next) {
    const stub = source => ({ format: 'module', shortCircuit: true, source });
    if (url === 'virtual:icons') return stub('export const ICONS = {};');
    if (url.endsWith('/shell/render.js')) {
      return stub(`export function render() {} export { render as autosize, render as buildRouteHash, render as dismissDrawerInHistory,
        render as focusKey, render as fxSet, render as go, render as syncHashToState, render as applyHashRoute, render as fxc, render as reduceMotion };`);
    }
    const loaded = next(url, ctx);
    if (url.endsWith('/core/sync.js') || url.endsWith('/features/workspace-api.js'))
      return stub(`import.meta.env = { VITE_SYNC_URL: '/api' };\n${loaded.source}`);
    return loaded;
  },
});
const { A } = await import('../../src/actions/actions.js');
const { renderShell } = await import('../../src/shell/layout.js');
const { initSync } = await import('../../src/core/sync.js');
const { workspaceHeaders } = await import('../../src/features/workspace-api.js');
const { readCache, writeCache } = await import('../../src/core/idb.js');
const { mutate } = await import('../../src/ui/toast.js');
hooks.deregister();

test('sync retry preserves rejected edits, reports push and pull failures, and only confirms a completed round trip', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  adoptSyncedState(1, createDefaultState());
  S.data.tasks[0].title = 'Local change';
  save();
  const requests = [];
  let status = 422;
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    requests.push(path);
    if (path.startsWith('/api/workspace')) {
      if (status === 422) return Response.json({ error: 'Invalid edit' }, { status });
      assert.match(opts.body, /Second change/);
      return Response.json({ rev: 2 });
    }
    if (status === 503) return new Response(null, { status });
    const state = createDefaultState();
    state.data.tasks[0].title = 'Second change';
    state.data.tasks[1].title = 'Remote change';
    return Response.json({ rev: 3, state });
  });
  await A.retryOnline();
  assert.deepEqual(requests, ['/api/workspace?lite=1']);
  assert.match(S.ui.syncError, /422/);
  assert.ok(getPendingSave());
  mutate(() => (S.data.tasks[0].title = 'Second change'));
  assert.equal(getPendingSave().data.tasks[0].title, 'Second change');
  status = 503;
  await A.retryOnline();
  assert.equal(getPendingSave(), null);
  assert.match(S.ui.syncError, /503/);
  assert.doesNotMatch(messages.join(''), /synced/i);
  status = 200;
  await A.retryOnline();
  assert.deepEqual(requests, ['/api/workspace?lite=1', '/api/workspace?lite=1', '/api/state?lite=1', '/api/state?lite=1']);
  assert.equal(getRev(), 3);
  assert.equal(S.data.tasks[1].title, 'Remote change');
  assert.ok(!S.ui.syncError);
  assert.match(messages.at(-1), /synced/i);
});

test('sync retry shares a pending initial upload and keeps its snapshot after a network failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  adoptSyncedState(0, null);
  save();
  const pending = getPendingSave();
  const upload = Promise.withResolvers();
  const request = t.mock.method(globalThis, 'fetch', () => upload.promise);
  S.ui.syncError = 'Connection lost';
  const before = messages.length;
  const button = () => renderShell().match(/<button[^>]*data-a="retryOnline"[^>]*>/)?.[0];
  const attempts = [A.retryOnline()];
  assert.match(button(), /disabled/);
  assert.match(button(), /aria-busy="true"/);
  attempts.push(A.retryOnline());
  assert.equal(request.mock.callCount(), 1);
  assert.equal(request.mock.calls[0].arguments[0], '/api/sync');
  upload.reject(new Error('Connection lost'));
  await Promise.all(attempts);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(messages.length, before + 1);
  assert.equal(S.ui.retryingSync, false);
  assert.doesNotMatch(button(), /disabled|aria-busy/);
  assert.match(S.ui.syncError, /Connection lost/);
  assert.equal(getPendingSave(), pending);
});

function setupSyncTest(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  globalThis.addEventListener = document.addEventListener = () => {};
  t.after(() => {
    setOnSave(null);
    delete globalThis.addEventListener;
    delete document.addEventListener;
  });
}

function startOverlappingSync(t, syncError = '') {
  setupSyncTest(t);
  const state = createDefaultState();
  adoptSyncedState(8, state);
  S.ui.syncError = syncError;
  const stale = Promise.withResolvers();
  const upload = Promise.withResolvers();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    if (path === '/api/events') return new Response(null, { status: 204 });
    requests.push(path);
    if (requests.length === 1) return stale.promise;
    if (opts.method === 'PATCH') return upload.promise;
    if (path === '/api/state?lite=1') return Response.json({ rev: 9, state: { ...state, data: S.data } });
    return Response.json({ rev: 9, noop: true });
  });
  const stop = initSync();
  t.after(stop);
  S.data.tasks[0].title = 'Edited during pull';
  save();
  t.mock.timers.tick(300);
  assert.equal(requests[1], '/api/workspace?lite=1');
  return { requests, stale, upload, state };
}

test('successful background upload refreshes after an older pull finishes and clears the sync error', async t => {
  const { requests, stale, upload, state } = startOverlappingSync(t, 'Upload failed');
  upload.resolve(Response.json({ rev: 9 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(getPendingSave(), null);
  assert.equal(requests.length, 2);
  stale.resolve(Response.json({ rev: 8, state }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 3);
  assert.equal(requests[2], requests[0] === '/api/state?lite=1' ? '/api/state?lite=1' : '/api/changes?since=9');
  assert.equal(S.ui.syncError, '');
  assert.equal(S.data.tasks[0].title, 'Edited during pull');
});

test('healthy background save does not trigger an extra pull request', async t => {
  setupSyncTest(t);
  const state = createDefaultState();
  adoptSyncedState(8, state);
  S.ui.syncError = '';
  const upload = Promise.withResolvers();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    if (path === '/api/events') return new Response(null, { status: 204 });
    requests.push(path);
    if (opts.method === 'PATCH') return upload.promise;
    if (path.startsWith('/api/changes')) return Response.json({ rev: getRev(), noop: true });
    return Response.json({ rev: getRev(), state });
  });
  const stop = initSync();
  t.after(stop);
  await new Promise(resolve => setImmediate(resolve));
  requests.length = 0;
  S.data.tasks[0].title = 'Healthy background save';
  save();
  t.mock.timers.tick(300);
  assert.deepEqual(requests, ['/api/workspace?lite=1']);
  upload.resolve(Response.json({ rev: 9 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ['/api/workspace?lite=1']);
  assert.equal(getPendingSave(), null);
  assert.equal(getRev(), 9);
  assert.equal(S.ui.syncError, '');
});

test('successful background save after a sync error triggers a follow-up pull and clears the error', async t => {
  setupSyncTest(t);
  const state = createDefaultState();
  adoptSyncedState(8, state);
  S.ui.syncError = '';
  const upload = Promise.withResolvers();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    if (path === '/api/events') return new Response(null, { status: 204 });
    requests.push(path);
    if (opts.method === 'PATCH') return upload.promise;
    if (path === '/api/changes?since=9') return Response.json({ rev: 9, noop: true });
    if (path.startsWith('/api/changes')) return Response.json({ rev: getRev(), noop: true });
    return Response.json({ rev: getRev(), state });
  });
  const stop = initSync();
  t.after(stop);
  await new Promise(resolve => setImmediate(resolve));
  requests.length = 0;
  S.ui.syncError = 'Upload failed';
  S.data.tasks[0].title = 'Edited after failure';
  save();
  t.mock.timers.tick(300);
  upload.resolve(Response.json({ rev: 9 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ['/api/workspace?lite=1', '/api/changes?since=9']);
  assert.equal(S.ui.syncError, '');
  assert.equal(getPendingSave(), null);
  assert.equal(getRev(), 9);
});

test('sync retry waits for a stale background pull and active upload before checking the new revision', async t => {
  const { requests, stale, upload, state } = startOverlappingSync(t);
  const before = messages.length;
  const attempt = A.retryOnline();
  stale.resolve(Response.json({ rev: 8, state }));
  await new Promise(resolve => setImmediate(resolve));
  upload.resolve(Response.json({ rev: 9 }));
  await attempt;
  assert.equal(requests.length, 3);
  assert.equal(requests[2], requests[0] === '/api/state?lite=1' ? '/api/state?lite=1' : '/api/changes?since=9');
  assert.equal(getPendingSave(), null);
  assert.equal(S.data.tasks[0].title, 'Edited during pull');
  assert.equal(messages.length, before + 1);
  assert.match(messages.at(-1), /Workspace synced/);
});

test('new task guards an empty project choice and preserves an explicit completed parent project', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = createDefaultState();
  state.data.projects[0].status = 'complete';
  adoptSyncedState(4, state);
  A.newTask();
  assert.equal(S.ui.modals.length, 0);
  assert.match(messages.at(-1), /Create project/i);
  A.newTask({ dataset: { project: S.data.projects[0].id, parent: S.data.tasks[0].id } });
  assert.equal(S.ui.form.project, S.data.projects[0].id);
  assert.equal(S.ui.form.parent, S.data.tasks[0].id);
  assert.equal(S.ui.modals.pop().type, 'task');
  S.data.projects[0].archived = true;
  A.newTask({ dataset: { project: S.data.projects[0].id } });
  assert.equal(S.ui.modals.pop()?.type, 'task');
  assert.equal(S.ui.form.project, S.data.projects[0].id);
  S.data.projects = [];
  A.newTask();
  assert.equal(S.ui.modals.length, 0);
});

test('initSync returns an idempotent teardown clearing intervals, listeners, retry timers, and SSE abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const winTarget = new EventTarget();
  const docTarget = new EventTarget();
  const origAdd = globalThis.addEventListener;
  const origRemove = globalThis.removeEventListener;
  const origDocAdd = document.addEventListener;
  const origDocRemove = document.removeEventListener;
  const origHidden = document.hidden;
  globalThis.addEventListener = winTarget.addEventListener.bind(winTarget);
  globalThis.removeEventListener = winTarget.removeEventListener.bind(winTarget);
  document.addEventListener = docTarget.addEventListener.bind(docTarget);
  document.removeEventListener = docTarget.removeEventListener.bind(docTarget);
  document.hidden = false;
  t.after(() => {
    setOnSave(null);
    globalThis.addEventListener = origAdd;
    globalThis.removeEventListener = origRemove;
    document.addEventListener = origDocAdd;
    document.removeEventListener = origDocRemove;
    document.hidden = origHidden;
  });
  let fetches = 0;
  let aborted = false;
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    fetches++;
    if (path === '/api/events') {
      opts.signal.addEventListener('abort', () => {
        aborted = true;
      });
      return new Response(null, { status: 204 });
    }
    return Response.json({ rev: 1, state: createDefaultState() });
  });
  const stop = initSync();
  await new Promise(resolve => setImmediate(resolve));
  const afterInit = fetches;
  stop();
  stop();
  assert.equal(aborted, false);
  t.mock.timers.tick(60000);
  winTarget.dispatchEvent(new Event('online'));
  docTarget.dispatchEvent(new Event('visibilitychange'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetches, afterInit);

  const stopSecond = initSync();
  await new Promise(resolve => setImmediate(resolve));
  const beforeAbort = fetches;
  stopSecond();
  t.mock.timers.tick(60000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetches, beforeAbort);
});

test('workspaceHeaders tolerates throwing localStorage and falls back to /config', async t => {
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem() {
      throw new Error('storage disabled');
    },
  };
  t.after(() => {
    globalThis.localStorage = prevStorage;
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ token: 'bootstrapped-token' }));
  assert.deepEqual(await workspaceHeaders(), { authorization: 'Bearer bootstrapped-token' });
});

test('idb retries after transient open failure or block and closes abandoned late connections', async t => {
  const prevIdb = globalThis.indexedDB;
  t.after(() => {
    globalThis.indexedDB = prevIdb;
    S.ui.persistError = '';
  });
  let calls = 0;
  let lateClosed = false;
  let lateReq;
  globalThis.indexedDB = {
    open() {
      calls++;
      const req = { onupgradeneeded: null, onblocked: null, onerror: null, onsuccess: null, error: null, result: null };
      if (calls === 1) {
        queueMicrotask(() => {
          req.error = new Error('transient');
          req.onerror?.();
        });
      } else if (calls === 2) {
        lateReq = req;
        queueMicrotask(() => req.onblocked?.());
      } else {
        const storeMap = new Map();
        req.result = {
          objectStoreNames: { contains: () => true },
          onversionchange: null,
          close() {},
          transaction() {
            const tx = {
              oncomplete: null,
              onabort: null,
              error: null,
              objectStore: () => ({
                get: k => {
                  const g = { result: storeMap.get(k), onsuccess: null, onerror: null };
                  queueMicrotask(() => g.onsuccess?.());
                  return g;
                },
                put: (v, k) => {
                  storeMap.set(k, v);
                  queueMicrotask(() => tx.oncomplete?.());
                },
              }),
            };
            return tx;
          },
        };
        queueMicrotask(() => req.onsuccess?.());
      }
      return req;
    },
  };
  assert.equal(await writeCache({ rev: 1 }), false);
  save();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(S.ui.persistError, /unavailable/i);
  assert.equal(await readCache().then(() => 'ok'), 'ok');
  lateReq.result = {
    close() {
      lateClosed = true;
    },
  };
  lateReq.onsuccess?.();
  assert.equal(lateClosed, true);
  assert.equal(await writeCache({ rev: 2 }), true);
  assert.deepEqual(await readCache(), { rev: 2 });
  assert.equal(calls, 3);
});
