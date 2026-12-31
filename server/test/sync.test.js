import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test as nodeTest } from 'node:test';
import { todayDate } from '../../src/core/dates.js';
import { createDefaultState } from '../../src/core/domain/base.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { createProject } from '../../src/core/domain/projects.js';
import { createTask, deleteTasks } from '../../src/core/domain/tasks.js';
import {
  S,
  TODAY,
  adoptSyncedState,
  appendFeedPage,
  captureTaskRemoval,
  getPendingSave,
  getRev,
  getSyncedBase,
  hydrate,
  loadCache,
  refreshToday,
  rebasePendingSave,
  save,
  saveViewState,
  setOnPersistError,
  setOnSave,
} from '../../src/core/store.js';
import { decodeSyncResponse, isWorkspaceDelta, isWorkspaceState } from '../../src/core/sync/wire.js';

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

/**
 * @param {object} target
 * @param {string} key
 * @param {unknown} value
 */
function setProp(target, key, value) {
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
}

/**
 * @param {object} target
 * @param {string} key
 * @param {PropertyDescriptor | undefined} desc
 */
function restoreProp(target, key, desc) {
  if (desc) {
    Object.defineProperty(target, key, desc);
  } else {
    Reflect.deleteProperty(target, key);
  }
}

/** @template {object} T @param {T} target */
function idbTarget(target) {
  return Object.assign(target, {
    /** @param {string} event @param {() => void} listener */
    addEventListener(event, listener) {
      setProp(target, `on${event}`, listener);
    },
  });
}

/** @returns {Promise<void>} */
function flushImmediate() {
  return new Promise(resolve => {
    setImmediate(resolve);
  });
}

// Supply Vite's build-time inputs and skip DOM rendering, keeping the real action,
// store, mutation and sync modules together in this test process.
/** @type {string[]} */
const messages = [];
/** @returns {string} */
function lastMessage() {
  const msg = messages.at(-1);
  assert.ok(typeof msg === 'string');
  return msg;
}
/** @type {{ querySelectorAll: () => never[]; querySelector: () => { appendChild: (el: { innerHTML?: string }) => void }; createElement: () => { setAttribute: () => void; querySelector: () => Record<string, never>; classList?: { add: () => void }; remove?: () => void; addEventListener?: () => void; contains?: () => boolean }; addEventListener?: EventTarget['addEventListener']; removeEventListener?: EventTarget['removeEventListener']; hidden?: boolean }} */
const fakeDocument = {
  querySelectorAll: () => [],
  querySelector: () => ({
    appendChild: el => {
      messages.push(el.innerHTML ?? '');
    },
  }),
  createElement: () => ({ setAttribute() {}, querySelector: () => ({}), classList: { add() {} }, remove() {}, addEventListener() {}, contains: () => false }),
};
const globalKeys = ['document', 'location', 'localStorage'];
const originalGlobals = globalKeys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
after(() => {
  for (const [index, key] of globalKeys.entries()) {
    restoreProp(globalThis, key, originalGlobals[index]);
  }
});
setProp(globalThis, 'document', fakeDocument);
setProp(globalThis, 'location', { hash: '' });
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
      return stub(`export function render() {} export { render as autosize, render as buildRouteHash, render as dismissDrawerInHistory,
        render as renderSync, render as focusKey, render as tryFocus, render as fxSet, render as go, render as syncHashToState, render as applyHashRoute, render as fxc, render as reduceMotion };`);
    }
    const loaded = next(url, ctx);
    if (url.endsWith('/core/sync/auth.js')) {
      const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);
      return stub(`import.meta.env = { VITE_SYNC_URL: '/api' };\n${source}`);
    }
    return loaded;
  },
});
const { A, IN } = await import('../../src/actions/actions.js');
const workspaceDataUrl = new URL('../../src/actions/workspace-data.js', import.meta.url).href;
await import(workspaceDataUrl);
const { renderShell } = await import('../../src/shell/layout.js');
const { createSyncSession, initSync, markAllInboxReadRemote, registerSyncUi, uploadBlobToServer } = await import('../../src/core/sync/engine.js');
const { loadMoreFeed } = await import('../../src/core/sync/feed.js');
const { createSyncAuth } = await import('../../src/core/sync/auth.js');
const { workspaceHeaders } = await import('../../src/features/workspace-api.js');
const { hasActiveFeedFilter } = await import('../../src/features/needs-inbox.js');
const { groupTasks } = await import('../../src/shell/view-engine.js');
const { closeCache, readCache, writeCache } = await import('../../src/core/idb.js');
const { mutate, toast } = await import('../../src/ui/toast.js');
const { closeModal, openModal } = await import('../../src/overlays/modals.js');
const { applyHashRoute, renderSync, syncHashToState } = await import('../../src/shell/render.js');
registerSyncUi({ openModal, render: renderSync, applyHashRoute, syncHashToState, toast });
hooks.deregister();

const exportWorkspace = A.exportWorkspace;
assert.ok(exportWorkspace);

nodeTest('sync retry preserves rejected edits, reports push and pull failures, and only confirms a completed round trip', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  adoptSyncedState(1, createDefaultState());
  const task0 = S.data.tasks[0];
  assert.ok(task0);
  task0.title = 'Local change';
  save();
  /** @type {string[]} */
  const requests = [];
  let status = 422;
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
    const url = requestUrl(path);
    requests.push(url);
    if (url.startsWith('/api/workspace')) {
      if (status === 422) {
        return Response.json({ error: 'Invalid edit' }, { status });
      }
      assert.ok(typeof opts?.body === 'string');
      assert.match(opts.body, /Second change/);
      return Response.json({ rev: 2 });
    }
    if (status === 503) {
      return new Response(null, { status });
    }
    const state = createDefaultState();
    const remoteTask0 = state.data.tasks[0];
    const remoteTask1 = state.data.tasks[1];
    assert.ok(remoteTask0 && remoteTask1);
    remoteTask0.title = 'Second change';
    remoteTask1.title = 'Remote change';
    return Response.json({ rev: 3, state });
  });
  await A.retryOnline();
  assert.deepEqual(requests, ['/api/workspace?lite=1']);
  assert.match(S.ui.syncError, /422/);
  assert.ok(getPendingSave());
  mutate(() => {
    task0.title = 'Second change';
  });
  const pending = getPendingSave();
  assert.ok(pending);
  assert.equal(pending.data.tasks[0]?.title, 'Second change');
  status = 503;
  await A.retryOnline();
  assert.equal(getPendingSave(), null);
  assert.match(S.ui.syncError, /503/);
  assert.doesNotMatch(messages.join(''), /synced/i);
  status = 200;
  await A.retryOnline();
  assert.deepEqual(requests, ['/api/workspace?lite=1', '/api/workspace?lite=1', '/api/state?lite=1', '/api/state?lite=1']);
  assert.equal(getRev(), 3);
  assert.equal(S.data.tasks[1]?.title, 'Remote change');
  assert.equal(S.ui.syncError, '');
  assert.match(lastMessage(), /synced/i);
});

nodeTest('sync retry shares a pending initial upload and keeps its snapshot after a network failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  adoptSyncedState(0, null);
  save();
  const pending = getPendingSave();
  /** @type {PromiseWithResolvers<Response>} */
  const upload = Promise.withResolvers();
  const request = t.mock.method(globalThis, 'fetch', () => upload.promise);
  S.ui.syncError = 'Connection lost';
  const before = messages.length;
  const button = () => {
    const match = renderShell().match(/<button[^>]*data-a="retryOnline"[^>]*>/);
    assert.ok(match);
    return match[0];
  };
  const attempts = [A.retryOnline()];
  assert.match(button(), /disabled/);
  assert.match(button(), /aria-busy="true"/);
  attempts.push(A.retryOnline());
  assert.equal(request.mock.callCount(), 1);
  assert.equal(request.mock.calls[0]?.arguments[0], '/api/sync');
  upload.reject(new Error('Connection lost'));
  await Promise.all(attempts);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(messages.length, before + 1);
  assert.equal(S.ui.retryingSync, false);
  assert.doesNotMatch(button(), /disabled|aria-busy/);
  assert.match(S.ui.syncError, /Connection lost/);
  assert.equal(getPendingSave(), pending);
});

/** @param {import('node:test').TestContext} t */
function setupSyncTest(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const prevAddDesc = Object.getOwnPropertyDescriptor(globalThis, 'addEventListener');
  const noop = () => {};
  setProp(globalThis, 'addEventListener', noop);
  fakeDocument.addEventListener = noop;
  t.after(() => {
    setOnSave(null);
    restoreProp(globalThis, 'addEventListener', prevAddDesc);
    delete fakeDocument.addEventListener;
  });
}

/**
 * @param {import('node:test').TestContext} t
 * @param {string} [syncError]
 */
function startOverlappingSync(t, syncError = '') {
  setupSyncTest(t);
  const state = createDefaultState();
  adoptSyncedState(8, state);
  S.ui.syncError = syncError;
  /** @type {PromiseWithResolvers<Response>} */
  const stale = Promise.withResolvers();
  /** @type {PromiseWithResolvers<Response>} */
  const upload = Promise.withResolvers();
  /** @type {string[]} */
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
    const url = requestUrl(path);
    if (url === '/api/events') {
      return new Response(null, { status: 204 });
    }
    requests.push(url);
    if (requests.length === 1) {
      return stale.promise;
    }
    if (opts?.method === 'PATCH') {
      return upload.promise;
    }
    if (url === '/api/state?lite=1') {
      return Response.json({ rev: 9, state: { ...state, data: S.data } });
    }
    return Response.json({ rev: 9, noop: true });
  });
  const stop = initSync();
  t.after(stop);
  const task0 = S.data.tasks[0];
  assert.ok(task0);
  task0.title = 'Edited during pull';
  save();
  t.mock.timers.tick(300);
  assert.equal(requests[1], '/api/workspace?lite=1');
  return { requests, stale, upload, state };
}

nodeTest('successful background upload refreshes after an older pull finishes and clears the sync error', async t => {
  const { requests, stale, upload, state } = startOverlappingSync(t, 'Upload failed');
  upload.resolve(Response.json({ rev: 9 }));
  await flushImmediate();
  assert.equal(getPendingSave(), null);
  assert.equal(requests.length, 2);
  stale.resolve(Response.json({ rev: 8, state }));
  await flushImmediate();
  assert.equal(requests.length, 3);
  assert.equal(requests[2], requests[0] === '/api/state?lite=1' ? '/api/state?lite=1' : '/api/changes?since=9');
  assert.equal(S.ui.syncError, '');
  assert.equal(S.data.tasks[0]?.title, 'Edited during pull');
});

nodeTest('healthy background save does not trigger an extra pull request', async t => {
  setupSyncTest(t);
  const state = createDefaultState();
  adoptSyncedState(8, state);
  S.ui.syncError = '';
  /** @type {PromiseWithResolvers<Response>} */
  const upload = Promise.withResolvers();
  /** @type {string[]} */
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
    const url = requestUrl(path);
    if (url === '/api/events') {
      return new Response(null, { status: 204 });
    }
    requests.push(url);
    if (opts?.method === 'PATCH') {
      return upload.promise;
    }
    if (url.startsWith('/api/changes')) {
      return Response.json({ rev: getRev(), noop: true });
    }
    return Response.json({ rev: getRev(), state });
  });
  const stop = initSync();
  t.after(stop);
  await flushImmediate();
  requests.length = 0;
  const task0 = S.data.tasks[0];
  assert.ok(task0);
  task0.title = 'Healthy background save';
  save();
  t.mock.timers.tick(300);
  assert.deepEqual(requests, ['/api/workspace?lite=1']);
  upload.resolve(Response.json({ rev: 9 }));
  await flushImmediate();
  assert.deepEqual(requests, ['/api/workspace?lite=1']);
  assert.equal(getPendingSave(), null);
  assert.equal(getRev(), 9);
  assert.equal(S.ui.syncError, '');
});

nodeTest('successful background save after a sync error triggers a follow-up pull and clears the error', async t => {
  setupSyncTest(t);
  const state = createDefaultState();
  adoptSyncedState(8, state);
  S.ui.syncError = '';
  /** @type {PromiseWithResolvers<Response>} */
  const upload = Promise.withResolvers();
  /** @type {string[]} */
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
    const url = requestUrl(path);
    if (url === '/api/events') {
      return new Response(null, { status: 204 });
    }
    requests.push(url);
    if (opts?.method === 'PATCH') {
      return upload.promise;
    }
    if (url === '/api/changes?since=9') {
      return Response.json({ rev: 9, noop: true });
    }
    if (url.startsWith('/api/changes')) {
      return Response.json({ rev: getRev(), noop: true });
    }
    return Response.json({ rev: getRev(), state });
  });
  const stop = initSync();
  t.after(stop);
  await flushImmediate();
  requests.length = 0;
  S.ui.syncError = 'Upload failed';
  const task0 = S.data.tasks[0];
  assert.ok(task0);
  task0.title = 'Edited after failure';
  save();
  t.mock.timers.tick(300);
  upload.resolve(Response.json({ rev: 9 }));
  await flushImmediate();
  assert.deepEqual(requests, ['/api/workspace?lite=1', '/api/changes?since=9']);
  assert.equal(S.ui.syncError, '');
  assert.equal(getPendingSave(), null);
  assert.equal(getRev(), 9);
});

nodeTest('sync retry waits for a stale background pull and active upload before checking the new revision', async t => {
  const { requests, stale, upload, state } = startOverlappingSync(t);
  const before = messages.length;
  const attempt = A.retryOnline();
  stale.resolve(Response.json({ rev: 8, state }));
  await flushImmediate();
  upload.resolve(Response.json({ rev: 9 }));
  await attempt;
  assert.equal(requests.length, 3);
  assert.equal(requests[2], requests[0] === '/api/state?lite=1' ? '/api/state?lite=1' : '/api/changes?since=9');
  assert.equal(getPendingSave(), null);
  assert.equal(S.data.tasks[0]?.title, 'Edited during pull');
  assert.equal(messages.length, before + 1);
  assert.match(lastMessage(), /Workspace synced/);
});

nodeTest('new task guards an empty project choice and preserves an explicit completed parent project', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = createDefaultState();
  const project0 = state.data.projects[0];
  assert.ok(project0);
  project0.status = 'complete';
  adoptSyncedState(4, state);
  A.newTask();
  assert.equal(S.ui.modals.length, 0);
  assert.match(lastMessage(), /Create project/i);
  const activeProject = S.data.projects[0];
  const activeTask = S.data.tasks[0];
  assert.ok(activeProject && activeTask);
  A.newTask({ dataset: { project: activeProject.id, parent: activeTask.id } });
  assert.ok(S.ui.form);
  assert.equal(S.ui.form.project, activeProject.id);
  assert.equal(S.ui.form.parent, activeTask.id);
  assert.equal(S.ui.modals.pop()?.type, 'task');
  activeProject.archived = true;
  A.newTask({ dataset: { project: activeProject.id } });
  assert.equal(S.ui.modals.pop()?.type, 'task');
  assert.equal(S.ui.form.project, activeProject.id);
  S.data.projects = [];
  A.newTask();
  assert.equal(S.ui.modals.length, 0);
});

nodeTest('initSync returns an idempotent teardown clearing intervals, listeners, retry timers, and SSE abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const winTarget = new EventTarget();
  const docTarget = new EventTarget();
  const origAddDesc = Object.getOwnPropertyDescriptor(globalThis, 'addEventListener');
  const origRemoveDesc = Object.getOwnPropertyDescriptor(globalThis, 'removeEventListener');
  const origDocAddDesc = Object.getOwnPropertyDescriptor(fakeDocument, 'addEventListener');
  const origDocRemoveDesc = Object.getOwnPropertyDescriptor(fakeDocument, 'removeEventListener');
  const origHiddenDesc = Object.getOwnPropertyDescriptor(fakeDocument, 'hidden');
  setProp(globalThis, 'addEventListener', winTarget.addEventListener.bind(winTarget));
  setProp(globalThis, 'removeEventListener', winTarget.removeEventListener.bind(winTarget));
  fakeDocument.addEventListener = docTarget.addEventListener.bind(docTarget);
  fakeDocument.removeEventListener = docTarget.removeEventListener.bind(docTarget);
  fakeDocument.hidden = false;
  t.after(() => {
    setOnSave(null);
    restoreProp(globalThis, 'addEventListener', origAddDesc);
    restoreProp(globalThis, 'removeEventListener', origRemoveDesc);
    restoreProp(fakeDocument, 'addEventListener', origDocAddDesc);
    restoreProp(fakeDocument, 'removeEventListener', origDocRemoveDesc);
    restoreProp(fakeDocument, 'hidden', origHiddenDesc);
  });
  let fetches = 0;
  /** @type {boolean[]} */
  const abortedStreams = [];
  /** @type {Array<PromiseWithResolvers<void>>} */
  const streamStarted = [];
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
    fetches++;
    if (requestUrl(path) === '/api/events') {
      const signal = opts?.signal;
      assert.ok(signal);
      const idx = abortedStreams.length;
      abortedStreams.push(false);
      signal.addEventListener(
        'abort',
        () => {
          abortedStreams[idx] = true;
        },
        { once: true },
      );
      streamStarted[idx]?.resolve();
      return new Response(
        new ReadableStream({
          start(controller) {
            signal.addEventListener(
              'abort',
              () => {
                controller.close();
              },
              { once: true },
            );
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }
    return Response.json({ rev: 1, state: createDefaultState() });
  });
  /** @type {PromiseWithResolvers<void>} */
  const firstEvent = Promise.withResolvers();
  streamStarted.push(firstEvent);
  const stop = initSync();
  t.after(stop);
  await firstEvent.promise;
  await flushImmediate();
  const afterInit = fetches;
  stop();
  stop();
  assert.deepEqual(abortedStreams, [true]);
  t.mock.timers.tick(60000);
  winTarget.dispatchEvent(new Event('online'));
  docTarget.dispatchEvent(new Event('visibilitychange'));
  await flushImmediate();
  assert.equal(fetches, afterInit);

  /** @type {PromiseWithResolvers<void>} */
  const secondEvent = Promise.withResolvers();
  streamStarted.push(secondEvent);
  const stopSecond = initSync();
  t.after(stopSecond);
  await secondEvent.promise;
  await flushImmediate();
  const beforeAbort = fetches;
  stopSecond();
  assert.deepEqual(abortedStreams, [true, true]);
  t.mock.timers.tick(60000);
  await flushImmediate();
  assert.equal(fetches, beforeAbort);
});

nodeTest('workspaceHeaders tolerates throwing localStorage and falls back to /config', async t => {
  const prevStorage = globalThis.localStorage;
  /** @type {Storage} */
  const throwingStorage = {
    length: 0,
    clear() {},
    getItem() {
      throw new Error('storage disabled');
    },
    key: () => null,
    removeItem() {},
    setItem() {},
  };
  globalThis.localStorage = throwingStorage;
  t.after(() => {
    globalThis.localStorage = prevStorage;
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ token: 'bootstrapped-token' }));
  assert.deepEqual(await workspaceHeaders(), { authorization: 'Bearer bootstrapped-token' });
});

nodeTest('idb retries after transient open failure or block and closes abandoned late connections', async t => {
  const prevIdbDesc = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  t.after(() => {
    closeCache();
    restoreProp(globalThis, 'indexedDB', prevIdbDesc);
    setOnPersistError(null);
    S.ui.persistError = '';
  });
  await flushImmediate();
  S.ui.persistError = '';
  /** @type {string[]} */
  const rendered = [];
  setOnPersistError(() => {
    rendered.push(renderShell());
  });
  assert.doesNotMatch(renderShell(), /Changes not saved locally/);
  /** @typedef {{ close: () => void; objectStoreNames?: { contains: () => boolean }; onversionchange?: (() => void) | null; transaction?: () => FakeTx }} FakeDb */
  /** @typedef {{ oncomplete: (() => void) | null; onabort: (() => void) | null; error: Error | null; objectStore: () => { get: (k: string) => FakeGetRequest; put: (v: unknown, k: string) => void } }} FakeTx */
  /** @typedef {{ result: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null }} FakeGetRequest */
  /** @typedef {{ onupgradeneeded: (() => void) | null; onblocked: (() => void) | null; onerror: (() => void) | null; onsuccess: (() => void) | null; error: Error | null; result: FakeDb | null }} FakeOpenRequest */
  let calls = 0;
  let lateClosed = false;
  /** @type {FakeOpenRequest | undefined} */
  let lateReq;
  /** @type {FakeDb | undefined} */
  let lastDb;
  setProp(globalThis, 'indexedDB', {
    open() {
      calls++;
      /** @type {FakeOpenRequest} */
      const req = idbTarget({ onupgradeneeded: null, onblocked: null, onerror: null, onsuccess: null, error: null, result: null });
      if (calls === 1) {
        queueMicrotask(() => {
          req.error = new Error('transient');
          req.onerror?.();
        });
      } else if (calls === 2) {
        lateReq = req;
        queueMicrotask(() => {
          req.onblocked?.();
        });
      } else {
        /** @type {Map<string, unknown>} */
        const storeMap = new Map();
        lastDb = idbTarget({
          objectStoreNames: { contains: () => true },
          onversionchange: null,
          close() {},
          transaction() {
            /** @type {FakeTx} */
            const tx = idbTarget({
              oncomplete: null,
              onabort: null,
              error: null,
              objectStore: () => ({
                get: k => {
                  /** @type {FakeGetRequest} */
                  const g = idbTarget({ result: storeMap.get(k), onsuccess: null, onerror: null });
                  queueMicrotask(() => {
                    g.onsuccess?.();
                  });
                  return g;
                },
                put: (v, k) => {
                  storeMap.set(k, v);
                  queueMicrotask(() => {
                    tx.oncomplete?.();
                  });
                },
              }),
            });
            return tx;
          },
        });
        req.result = lastDb;
        queueMicrotask(() => {
          req.onsuccess?.();
        });
      }
      return req;
    },
  });
  assert.equal(await writeCache({ ...createDefaultState(), rev: 1 }), false);
  save();
  await flushImmediate();
  assert.match(S.ui.persistError ?? '', /unavailable/i);
  assert.equal(rendered.length, 1);
  assert.match(rendered[0] ?? '', /class="offline-bar"[^>]*role="alert"[\s\S]*Changes not saved locally\.[\s\S]*unavailable/i);
  assert.match(renderShell(), /Changes not saved locally\.[\s\S]*Reloading may lose unsaved edits\./);
  assert.equal(await readCache().then(() => 'ok'), 'ok');
  assert.ok(lateReq);
  lateReq.result = {
    close() {
      lateClosed = true;
    },
  };
  lateReq.onsuccess?.();
  assert.equal(lateClosed, true);
  const snapshot = { ...createDefaultState(), rev: 2 };
  assert.equal(await writeCache(snapshot), true);
  assert.deepEqual(await readCache(), snapshot);
  assert.equal(calls, 3);
  save();
  await flushImmediate();
  assert.equal(S.ui.persistError, '');
  assert.equal(rendered.length, 2);
  assert.doesNotMatch(rendered[1] ?? '', /Changes not saved locally/);
  assert.doesNotMatch(renderShell(), /Changes not saved locally/);
  lastDb?.onversionchange?.();
});

nodeTest('initSync teardown aborts in-flight pulls and ignores late-resolving responses', async t => {
  const baseline = createDefaultState();
  adoptSyncedState(1, baseline);
  S.ui.syncError = '';
  /** @type {PromiseWithResolvers<Response>} */
  const latePull = Promise.withResolvers();
  /** @type {{ signal: AbortSignal | null }} */
  const cap = { signal: null };
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
    const url = requestUrl(path);
    if (url === '/api/events') {
      return new Response(null, { status: 204 });
    }
    if (url.startsWith('/api/state') || url.startsWith('/api/changes')) {
      cap.signal = opts?.signal ?? null;
      return latePull.promise;
    }
    return Response.json({ rev: 1, noop: true });
  });
  const stop = initSync();
  t.after(stop);
  await flushImmediate();
  assert.ok(cap.signal);
  stop();
  assert.equal(cap.signal.aborted, true);
  const lateState = createDefaultState();
  const lateTask = lateState.data.tasks[0];
  assert.ok(lateTask);
  lateTask.title = 'Should never be adopted';
  latePull.resolve(Response.json({ rev: 99, state: lateState }));
  await flushImmediate();
  await flushImmediate();
  assert.equal(getRev(), 1);
  assert.equal(S.ui.syncError, '');
  assert.notEqual(S.data.tasks[0]?.title, 'Should never be adopted');

  // Late-resolving 401 after teardown must never raise an auth warning toast.
  messages.length = 0;
  /** @type {PromiseWithResolvers<Response>} */
  const late401 = Promise.withResolvers();
  /** @type {{ signal: AbortSignal | null }} */
  const cap401 = { signal: null };
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
    const url = requestUrl(path);
    if (url === '/api/events') {
      return new Response(null, { status: 204 });
    }
    if (url.startsWith('/api/state') || url.startsWith('/api/changes')) {
      cap401.signal = opts?.signal ?? null;
      return late401.promise;
    }
    return Response.json({ rev: 1, noop: true });
  });
  const stop2 = initSync();
  t.after(stop2);
  await flushImmediate();
  assert.ok(cap401.signal);
  stop2();
  assert.equal(cap401.signal.aborted, true);
  late401.resolve(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }));
  await flushImmediate();
  await flushImmediate();
  assert.equal(messages.length, 0);
  assert.equal(S.ui.syncError, '');
});

nodeTest('exportWorkspace and importWorkspace allow legacy server snapshots without teams', async t => {
  const legacyState = createDefaultState();
  assert.ok(Reflect.deleteProperty(legacyState.data, 'teams'));
  const validImport = createDefaultState();
  messages.length = 0;
  S.ui.modals = [];
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path) => {
    if (requestUrl(path) === '/api/state') {
      return Response.json({ rev: 4, state: legacyState });
    }
    return Response.json({ ok: true });
  });
  /** @type {Blob[]} */
  const blobs = [];
  const origCreateObjUrl = URL.createObjectURL.bind(URL);
  const origRevokeObjUrl = URL.revokeObjectURL.bind(URL);
  const origCreateEl = fakeDocument.createElement;
  const origInputCtor = Object.getOwnPropertyDescriptor(globalThis, 'HTMLInputElement');
  t.after(() => {
    URL.createObjectURL = origCreateObjUrl;
    URL.revokeObjectURL = origRevokeObjUrl;
    fakeDocument.createElement = origCreateEl;
    restoreProp(globalThis, 'HTMLInputElement', origInputCtor);
  });
  URL.createObjectURL = blob => {
    assert.ok(blob instanceof Blob);
    blobs.push(blob);
    return 'blob:test-export';
  };
  URL.revokeObjectURL = () => {};
  let clicked = false;
  fakeDocument.createElement = () => ({
    setAttribute() {},
    querySelector: () => ({}),
    click() {
      clicked = true;
    },
  });
  await exportWorkspace();
  assert.equal(clicked, true);
  assert.equal(blobs.length, 1);
  assert.equal(messages.length, 0);
  const exported = await blobs[0]?.text();
  assert.ok(typeof exported === 'string');
  /** @type {unknown} */
  const parsedExport = JSON.parse(exported);
  assert.ok(
    typeof parsedExport === 'object' && parsedExport !== null && 'data' in parsedExport && typeof parsedExport.data === 'object' && parsedExport.data !== null,
  );
  assert.equal(Object.hasOwn(parsedExport.data, 'teams'), false);

  class FakeInput {
    /** @type {Array<{ text: () => Promise<string> }>} */
    files = [{ text: async () => JSON.stringify(validImport) }];
    value = 'export.json';
  }
  setProp(globalThis, 'HTMLInputElement', FakeInput);
  const importHandler = IN.importWorkspace;
  assert.ok(typeof importHandler === 'function');
  await importHandler(new FakeInput());
  assert.equal(messages.length, 0);
  assert.equal(S.ui.modals.at(-1)?.type, 'confirm');
});

/** @param {Record<string, string>} [initial] */
function installStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  const previous = globalThis.localStorage;
  /** @type {Storage} */
  const storage = {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key) {
      return data.get(key) ?? null;
    },
    key(index) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key) {
      data.delete(key);
    },
    setItem(key, value) {
      data.set(key, value);
    },
  };
  globalThis.localStorage = storage;
  return {
    data,
    restore() {
      globalThis.localStorage = previous;
    },
  };
}

nodeTest('appearance preferences stay on device while shared preferences sync', async t => {
  const storage = installStorage();
  t.after(() => {
    storage.restore();
    S.ui.persistError = '';
  });
  adoptSyncedState(1, createDefaultState());
  S.prefs.theme = 'dark';
  S.prefs.name = 'Local Name';
  saveViewState();
  /** @type {unknown} */
  const savedUI = JSON.parse(storage.data.get('gr8r.ui') ?? '{}');
  assert.ok(typeof savedUI === 'object' && savedUI !== null && 'prefs' in savedUI && typeof savedUI.prefs === 'object' && savedUI.prefs !== null);
  assert.equal('theme' in savedUI.prefs ? savedUI.prefs.theme : undefined, 'dark');
  assert.equal(Object.hasOwn(savedUI.prefs, 'name'), false);
  const server = createDefaultState();
  server.prefs.theme = 'light';
  server.prefs.name = 'Server Name';
  adoptSyncedState(2, server);
  assert.equal(S.prefs.theme, 'dark');
  assert.equal(S.prefs.name, 'Server Name');
  S.prefs.theme = 'light';
  save();
  assert.equal(diffWorkspacePatch(getSyncedBase(), getPendingSave()).prefs, undefined);
  S.prefs.name = 'Changed Name';
  save();
  const sharedPatch = diffWorkspacePatch(getSyncedBase(), getPendingSave());
  const prefsPatch = sharedPatch.prefs;
  assert.ok(prefsPatch);
  assert.ok(prefsPatch.set);
  assert.equal(prefsPatch.set['name'], 'Changed Name');
  assert.equal(prefsPatch.set['theme'], undefined);

  await writeCache({ rev: 3, pending: false, data: server.data, prefs: { ...server.prefs, theme: 'light' }, views: {}, collapsed: false, base: server });
  storage.data.set('gr8r.ui', JSON.stringify({ prefs: { theme: 'dark' }, views: {}, collapsed: false }));
  await loadCache();
  assert.equal(S.prefs.theme, 'dark');
  assert.equal(S.prefs.name, 'Server Name');
});

nodeTest('unreadable IndexedDB cache is surfaced and never overwritten', async t => {
  const prevIdbDesc = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  /** @type {{ onversionchange?: (() => void) | null; objectStoreNames: { contains: () => boolean }; close: () => void; transaction: () => unknown } | undefined} */
  let openedDb;
  t.after(() => {
    closeCache();
    restoreProp(globalThis, 'indexedDB', prevIdbDesc);
    setOnPersistError(null);
    setOnSave(null);
    S.ui.persistError = '';
  });
  await flushImmediate();
  const savedState = createDefaultState();
  const savedTask = savedState.data.tasks[0];
  assert.ok(savedTask);
  savedTask.title = 'Saved cache task';
  const saved = { rev: 7, pending: false, data: savedState.data, prefs: savedState.prefs, views: {}, collapsed: false, base: savedState };
  let openFails = true;
  /** @type {Map<string, unknown>} */
  const storeMap = new Map([['snapshot', saved]]);
  setProp(globalThis, 'indexedDB', {
    open() {
      /** @type {{ onupgradeneeded: (() => void) | null; onblocked: (() => void) | null; onerror: (() => void) | null; onsuccess: (() => void) | null; error: Error | null; result: unknown }} */
      const req = idbTarget({ onupgradeneeded: null, onblocked: null, onerror: null, onsuccess: null, error: null, result: null });
      queueMicrotask(() => {
        if (openFails) {
          req.error = new Error('blocked');
          req.onerror?.();
          return;
        }
        openedDb = idbTarget({
          objectStoreNames: { contains: () => true },
          close() {},
          transaction() {
            /** @type {{ oncomplete: (() => void) | null; onabort: (() => void) | null; error: Error | null; objectStore: () => { get: (key: string) => { result: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null }; put: (value: unknown, key: string) => void } }} */
            const tx = idbTarget({
              oncomplete: null,
              onabort: null,
              error: null,
              objectStore: () => ({
                get: key => {
                  /** @type {{ result: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null }} */
                  const getReq = idbTarget({ result: storeMap.get(key), onsuccess: null, onerror: null });
                  queueMicrotask(() => getReq.onsuccess?.());
                  return getReq;
                },
                put: (value, key) => {
                  storeMap.set(key, value);
                  queueMicrotask(() => tx.oncomplete?.());
                },
              }),
            });
            return tx;
          },
        });
        req.result = openedDb;
        req.onsuccess?.();
      });
      return req;
    },
  });
  S.ui.persistError = '';
  await loadCache();
  assert.match(S.ui.persistError ?? '', /could not be read|not overwritten/i);
  assert.notEqual(S.data.tasks[0]?.title, 'Saved cache task');
  const firstTask = S.data.tasks[0];
  assert.ok(firstTask);
  firstTask.title = 'Seed edit';
  save();
  await flushImmediate();
  assert.equal(storeMap.get('snapshot'), saved);
  openFails = false;
  const corrupt = { ...saved, data: { ...saved.data, tasks: {} } };
  storeMap.set('snapshot', corrupt);
  await loadCache();
  assert.match(S.ui.persistError ?? '', /could not be read/i);
  save();
  await flushImmediate();
  assert.equal(storeMap.get('snapshot'), corrupt);
  storeMap.set('snapshot', saved);
  await loadCache();
  assert.equal(S.ui.persistError, '');
  assert.equal(S.data.tasks[0]?.title, 'Saved cache task');
});

nodeTest('local view filters drop deleted ids and survive cold and synced hydration', t => {
  const storage = installStorage();
  t.after(() => storage.restore());
  const server = createDefaultState();
  const member = server.data.members[0];
  const project = server.data.projects[0];
  assert.ok(member && project);
  server.data.labels = [{ id: 'keep-label', name: 'Keep', c: '#4B5BD6' }];
  server.data.savedViews = [
    {
      id: 'saved',
      name: 'Saved',
      filters: [
        { f: 'labels', op: 'is', v: ['keep-label', 'gone-label'] },
        { f: 'assignee', op: 'is', v: [member.id, 'none', 'gone-member'] },
        { f: 'project', op: 'is', v: [project.id, 'gone-project'] },
      ],
    },
  ];
  S.views = {
    tasks: {
      filters: [
        { f: 'labels', op: 'is', v: ['keep-label', 'gone-label'] },
        { f: 'assignee', op: 'is', v: [member.id, 'none', 'gone-member'] },
        { f: 'project', op: 'is', v: [project.id, 'gone-project'] },
      ],
      sort: { f: 'manual', dir: 1 },
      group: 'status',
      mode: 'list',
      q: '',
    },
  };
  saveViewState();
  adoptSyncedState(2, server);
  assert.deepEqual(S.views['tasks']?.['filters'], [
    { f: 'labels', op: 'is', v: ['keep-label'] },
    { f: 'assignee', op: 'is', v: [member.id, 'none'] },
    { f: 'project', op: 'is', v: [project.id] },
  ]);
  const savedView = S.data.savedViews[0];
  assert.ok(savedView);
  assert.deepEqual(savedView.filters, S.views['tasks']['filters']);
  S.views['tasks']['filters'] = [{ f: 'project', op: 'is', v: ['future-project'] }];
  saveViewState();
  hydrate(null);
  assert.deepEqual(S.views['tasks']['filters'], [{ f: 'project', op: 'is', v: ['future-project'] }]);
});

nodeTest('undoing task removal restores discoveredFrom links', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = createDefaultState();
  const source = state.data.tasks[0];
  const discovered = state.data.tasks[1];
  assert.ok(source && discovered);
  discovered.discoveredFrom = source.id;
  adoptSyncedState(1, state);
  const finish = captureTaskRemoval([source.id]);
  deleteTasks(S.data, [source.id]);
  assert.equal(S.data.tasks.find(row => row.id === discovered.id)?.discoveredFrom, null);
  finish()();
  assert.equal(S.data.tasks.find(row => row.id === discovered.id)?.discoveredFrom, source.id);
});

nodeTest('rebasing onto a lite state keeps pending edits to loaded older notifications', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = createDefaultState();
  state.data.notifs = [{ id: 'recent', at: 100, read: false, type: 'mention', text: 'recent', snippet: '' }];
  state.data.notifTotal = 3;
  state.data.unreadInboxCount = 3;
  state.data.activityTotal = 0;
  adoptSyncedState(5, state);
  assert.equal(
    appendFeedPage(
      'notifs',
      [
        { id: 'old1', at: 50, read: false, type: 'mention', text: 'old 1', snippet: '' },
        { id: 'old2', at: 40, read: false, type: 'mention', text: 'old 2', snippet: '' },
      ],
      { notifTotal: 3, unreadInboxCount: 3 },
      5,
    ),
    true,
  );
  const old1 = S.data.notifs.find(row => row.id === 'old1');
  const old2 = S.data.notifs.find(row => row.id === 'old2');
  assert.ok(old1 && old2);
  old1.read = true;
  save();
  const first = getPendingSave();
  assert.ok(first);
  old2.read = true;
  save();
  const serverLite = createDefaultState();
  serverLite.data.notifs = [{ id: 'recent', at: 100, read: false, type: 'mention', text: 'recent', snippet: '' }];
  serverLite.data.notifTotal = 3;
  serverLite.data.unreadInboxCount = 2;
  serverLite.data.activityTotal = 0;
  rebasePendingSave(6, serverLite, first);
  assert.equal(getPendingSave()?.data.notifs.find(row => row.id === 'old2')?.read, true);
  assert.equal(getSyncedBase()?.data.notifs.find(row => row.id === 'old2')?.read, false);
  const patch = diffWorkspacePatch(getSyncedBase(), getPendingSave());
  assert.ok(patch.notifs?.updated?.['old2']);
  assert.equal(patch.notifs.created, undefined);
  assert.equal(patch.notifs.deleted, undefined);
});

nodeTest('workspaceHeaders clears a saved token when config requires sign-in', async t => {
  const storage = installStorage({ 'gr8r.token': 'stale-token' });
  t.after(() => storage.restore());
  t.mock.method(globalThis, 'fetch', async () => Response.json({ authRequired: true, token: null }));
  await assert.rejects(() => workspaceHeaders(), /Sign in to sync/);
  assert.equal(storage.data.has('gr8r.token'), false);
});

nodeTest('blob uploads refresh a rejected token before failing', async t => {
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

nodeTest('markAllInboxReadRemote confirms on server 2xx and retries refresh separately', async t => {
  t.after(() => {
    S.ui.syncError = '';
  });
  const state = createDefaultState();
  adoptSyncedState(4, state);
  let accepted = false;
  let refreshFails = false;
  /** @type {Response[]} */
  const responses = [];
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path) => {
    const url = requestUrl(path);
    if (url === '/api/inbox/read-all') {
      const response = accepted ? Response.json({ marked: 1, unreadCount: 0 }) : Response.json({ error: 'nope' }, { status: 503 });
      responses.push(response);
      return response;
    }
    if (url.startsWith('/api/state') || url.startsWith('/api/changes')) {
      if (refreshFails) {
        return new Response(null, { status: 503 });
      }
      return Response.json({ rev: 5, state: { ...state, data: { ...state.data, unreadInboxCount: 0 } } });
    }
    return Response.json({ rev: 4, noop: true });
  });
  assert.equal(await markAllInboxReadRemote(), false);
  assert.equal(responses[0]?.bodyUsed, true);
  accepted = true;
  assert.equal(await markAllInboxReadRemote(), true);
  assert.equal(responses[1]?.bodyUsed, true);
  refreshFails = true;
  assert.equal(await markAllInboxReadRemote(), true);
  assert.match(S.ui.syncError, /503/);
});

nodeTest('event connection discards rejected response bodies', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  /** @type {PromiseWithResolvers<void>} */
  const cancelled = Promise.withResolvers();
  const response = new Response(new ReadableStream({ cancel: () => cancelled.resolve() }), { status: 503 });
  t.mock.method(globalThis, 'fetch', (/** @type {string | URL | Request} */ path) =>
    Promise.resolve(requestUrl(path) === '/api/events' ? response : Response.json({ rev: 1, state: createDefaultState() })),
  );
  const session = createSyncSession();
  t.after(session.stop);
  session.start();
  await flushImmediate();
  assert.equal(response.bodyUsed, true);
  await cancelled.promise;
});

nodeTest('online and visibility changes replace a half-open event stream', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const winTarget = new EventTarget();
  const docTarget = new EventTarget();
  const origAddDesc = Object.getOwnPropertyDescriptor(globalThis, 'addEventListener');
  const origRemoveDesc = Object.getOwnPropertyDescriptor(globalThis, 'removeEventListener');
  const origDocAddDesc = Object.getOwnPropertyDescriptor(fakeDocument, 'addEventListener');
  const origDocRemoveDesc = Object.getOwnPropertyDescriptor(fakeDocument, 'removeEventListener');
  const origHiddenDesc = Object.getOwnPropertyDescriptor(fakeDocument, 'hidden');
  setProp(globalThis, 'addEventListener', winTarget.addEventListener.bind(winTarget));
  setProp(globalThis, 'removeEventListener', winTarget.removeEventListener.bind(winTarget));
  fakeDocument.addEventListener = docTarget.addEventListener.bind(docTarget);
  fakeDocument.removeEventListener = docTarget.removeEventListener.bind(docTarget);
  fakeDocument.hidden = false;
  t.after(() => {
    setOnSave(null);
    restoreProp(globalThis, 'addEventListener', origAddDesc);
    restoreProp(globalThis, 'removeEventListener', origRemoveDesc);
    restoreProp(fakeDocument, 'addEventListener', origDocAddDesc);
    restoreProp(fakeDocument, 'removeEventListener', origDocRemoveDesc);
    restoreProp(fakeDocument, 'hidden', origHiddenDesc);
  });
  /** @type {AbortSignal[]} */
  const signals = [];
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
    const url = requestUrl(path);
    if (url === '/api/events') {
      const signal = opts?.signal;
      assert.ok(signal);
      signals.push(signal);
      return new Response(
        new ReadableStream({
          start(controller) {
            signal.addEventListener(
              'abort',
              () => {
                try {
                  controller.close();
                } catch {
                  /* already closed */
                }
              },
              { once: true },
            );
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }
    if (url.startsWith('/api/state')) {
      return Response.json({ rev: 1, state: createDefaultState() });
    }
    return Response.json({ rev: 1, noop: true });
  });
  const stop = initSync();
  t.after(stop);
  await flushImmediate();
  await flushImmediate();
  assert.equal(signals.length, 1);
  winTarget.dispatchEvent(new Event('online'));
  await flushImmediate();
  await flushImmediate();
  assert.equal(signals.length, 2);
  assert.equal(signals[0]?.aborted, true);
  docTarget.dispatchEvent(new Event('visibilitychange'));
  await flushImmediate();
  await flushImmediate();
  assert.equal(signals.length, 3);
  assert.equal(signals[1]?.aborted, true);
  stop();
  assert.equal(signals[2]?.aborted, true);
});

nodeTest('acknowledged PATCH is not re-uploaded when fallback state refresh fails', async t => {
  const state = createDefaultState();
  adoptSyncedState(1, state);
  S.ui.syncError = '';
  const task = S.data.tasks[0];
  assert.ok(task);
  task.title = 'Ack edit';
  save();
  let stateStatus = 503;
  /** @type {Array<string | undefined>} */
  const patchBodies = [];
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
    const url = requestUrl(path);
    if (url.startsWith('/api/workspace')) {
      assert.equal(opts?.method, 'PATCH');
      patchBodies.push(typeof opts.body === 'string' ? opts.body : undefined);
      return Response.json({ rev: 2, deltas: [{ metaChanged: { 'data.prefs': {} } }] });
    }
    if (url.startsWith('/api/state')) {
      if (stateStatus === 503) {
        return new Response(null, { status: 503 });
      }
      const fresh = createDefaultState();
      const remoteTask = fresh.data.tasks[0];
      assert.ok(remoteTask);
      remoteTask.title = 'Server refreshed';
      return Response.json({ rev: 3, state: fresh });
    }
    return Response.json({ rev: 1, noop: true });
  });
  await A.retryOnline();
  await flushImmediate();
  await flushImmediate();
  assert.equal(patchBodies.length, 1);
  assert.equal(getPendingSave(), null);
  assert.equal(getRev(), 2);
  assert.doesNotMatch(S.ui.syncError, /waiting to upload/i);
  assert.match(S.ui.syncError, /503/);
  stateStatus = 200;
  await A.retryOnline();
  assert.equal(patchBodies.length, 1);
  assert.equal(getRev(), 3);
  assert.equal(S.ui.syncError, '');
  assert.equal(S.data.tasks[0]?.title, 'Server refreshed');
});

nodeTest('loadMoreFeed keeps the global cursor and reports filtered or failed pages', async t => {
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
  const before = messages.length;
  assert.equal(await loadMoreFeed('notifs'), true);
  assert.deepEqual(urls, ['/api/inbox?offset=2&limit=200']);
  assert.equal(S.data.notifs.length, 4);
  assert.equal(S.data.notifTotal, 4);
  assert.match(messages.slice(before).join(''), /active filters/);
  S.ui.route = 'activity';
  const beforeErr = messages.length;
  assert.equal(await loadMoreFeed('activity'), false);
  assert.equal(unavailable.bodyUsed, true);
  assert.match(messages.slice(beforeErr).join(''), /Could not load older items/);
  S.ui.route = 'home';
});

nodeTest('loadMoreFeed retries when a deletion shifts the server page offset during the request', async t => {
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

nodeTest('exportWorkspace falls back to client state when a fresh server has no state', async t => {
  const origCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
  const origRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
  const origCreateEl = fakeDocument.createElement;
  t.after(() => {
    restoreProp(URL, 'createObjectURL', origCreate);
    restoreProp(URL, 'revokeObjectURL', origRevoke);
    fakeDocument.createElement = origCreateEl;
  });
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path) => {
    const url = requestUrl(path);
    if (url === '/api/config') {
      return Response.json({ token: 'test-token' });
    }
    if (url === '/api/state') {
      return Response.json({ rev: 0, state: null });
    }
    return Response.json({ ok: true });
  });
  /** @type {Blob[]} */
  const blobs = [];
  URL.createObjectURL = blob => {
    assert.ok(blob instanceof Blob);
    blobs.push(blob);
    return 'blob:null-state';
  };
  URL.revokeObjectURL = () => {};
  fakeDocument.createElement = () => ({ setAttribute() {}, querySelector: () => ({}), click() {} });
  adoptSyncedState(0, createDefaultState());
  await exportWorkspace();
  assert.equal(blobs.length, 1);
  const blob = blobs[0];
  assert.ok(blob);
  /** @type {unknown} */
  const exported = JSON.parse(await blob.text());
  assert.ok(
    typeof exported === 'object' &&
      exported !== null &&
      'data' in exported &&
      typeof exported.data === 'object' &&
      exported.data !== null &&
      'tasks' in exported.data &&
      Array.isArray(exported.data.tasks) &&
      exported.data.tasks.length > 0,
  );
});

nodeTest('synced import explains replacement and stores droppedFiles notice for post-reload toast', async t => {
  const storage = installStorage({ 'gr8r.token': 'test-token' });
  const prevLocationDesc = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevSessionDesc = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  /** @type {Map<string, unknown>} */
  const sessionData = new Map();
  setProp(globalThis, 'sessionStorage', {
    getItem: (/** @type {string} */ key) => sessionData.get(key) ?? null,
    setItem: (/** @type {string} */ key, /** @type {unknown} */ value) => {
      sessionData.set(key, String(value));
    },
    removeItem: (/** @type {string} */ key) => {
      sessionData.delete(key);
    },
  });
  let reloaded = 0;
  setProp(globalThis, 'location', {
    hash: '',
    reload: () => {
      reloaded += 1;
    },
  });
  const prevInput = Object.getOwnPropertyDescriptor(globalThis, 'HTMLInputElement');
  t.after(() => {
    storage.restore();
    restoreProp(globalThis, 'location', prevLocationDesc);
    restoreProp(globalThis, 'sessionStorage', prevSessionDesc);
    restoreProp(globalThis, 'HTMLInputElement', prevInput);
    S.ui.modals = [];
    S.ui.confirmText = '';
  });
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
  class FakeInput {
    /** @type {Array<{ text: () => Promise<string> }>} */
    files = [{ text: async () => JSON.stringify(createDefaultState()) }];
    value = 'export.json';
  }
  setProp(globalThis, 'HTMLInputElement', FakeInput);
  S.ui.modals = [];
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
  for (let i = 0; i < 8; i++) {
    await flushImmediate();
    if (reloaded > 0) {
      break;
    }
  }
  assert.equal(reloaded, 1);
  const noticeRaw = sessionData.get('gr8r.importNotice');
  assert.ok(typeof noticeRaw === 'string');
  assert.deepEqual(JSON.parse(noticeRaw), ['spec.pdf', 'logo.png']);
});

nodeTest('refreshToday keeps the shared Date reference and updates it in the configured zone', t => {
  const today = TODAY;
  const original = today.getTime();
  const prefs = S.prefs;
  t.after(() => {
    today.setTime(original);
    S.prefs = prefs;
  });
  const now = Date.UTC(2026, 11, 30, 3);
  t.mock.timers.enable({ apis: ['Date'], now });
  S.prefs = { ...prefs, tz: 'America/Los_Angeles' };
  refreshToday();
  assert.equal(TODAY, today);
  assert.equal(TODAY.getTime(), todayDate(now, S.prefs.tz).getTime());
  assert.notEqual(TODAY.getTime(), todayDate(now, 'UTC').getTime());
});

nodeTest('workspace wire decoders reject malformed collections, keys, positions, and revisions', async () => {
  const state = createDefaultState();
  assert.equal(isWorkspaceState(state), true);
  assert.equal(isWorkspaceState({ ...state, data: { ...state.data, tasks: undefined } }), false);
  assert.equal(isWorkspaceState({ ...state, data: { ...state.data, projects: [{ id: 'constructor' }] } }), false);
  assert.equal(isWorkspaceState({ ...state, data: { ...state.data, notifTotal: -1 } }), false);
  assert.equal(isWorkspaceDelta({ positions: { tasks: [['t1', 0]] }, liteFeeds: { counts: { notifTotal: 0 } } }), true);
  assert.equal(isWorkspaceDelta({ upserts: { unknownTable: [{ id: 't1' }] } }), false);
  assert.equal(
    isWorkspaceDelta({
      positions: {
        tasks: [
          ['t1', 0],
          ['t2', 0],
        ],
      },
    }),
    false,
  );
  assert.equal(isWorkspaceDelta({ metaDeleted: ['state.data'] }), false);
  assert.equal(isWorkspaceDelta({ liteFeeds: { counts: { notifTotal: Infinity } } }), false);
  await assert.rejects(decodeSyncResponse(Response.json({ rev: -1, state })), /Invalid workspace response/);
  await assert.rejects(decodeSyncResponse(new Response('<html>')), error => error instanceof Error && error.cause instanceof SyntaxError);
});

nodeTest('sync teardown aborts pending uploads and feed loads, and cancels and unlocks the event stream', async t => {
  setupSyncTest(t);
  adoptSyncedState(4, createDefaultState());
  const task = S.data.tasks[0];
  assert.ok(task);
  task.title = 'Keep this edit pending after teardown';
  save();
  const pending = getPendingSave();
  /** @type {PromiseWithResolvers<Response>} */
  const upload = Promise.withResolvers();
  /** @type {PromiseWithResolvers<Response>} */
  const feed = Promise.withResolvers();
  let cancelled = false;
  /** @type {ReadableStream<Uint8Array>} */
  const stream = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  /** @type {Map<string, AbortSignal>} */
  const signals = new Map();
  t.mock.method(globalThis, 'fetch', (/** @type {string | URL | Request} */ input, /** @type {RequestInit | undefined} */ init) => {
    const url = requestUrl(input);
    const signal = init?.signal;
    assert.ok(signal);
    signals.set(url, signal);
    if (url === '/api/events') {
      return Promise.resolve(new Response(stream));
    }
    if (url === '/api/workspace?lite=1') {
      return upload.promise;
    }
    if (url.startsWith('/api/activity?')) {
      return feed.promise;
    }
    throw new Error(`Unexpected sync request: ${url}`);
  });
  const stop = initSync();
  t.after(stop);
  const load = loadMoreFeed('activity');
  await flushImmediate();
  assert.equal(signals.size, 3);
  assert.equal(stream.locked, true);
  stop();
  assert.ok([...signals.values()].every(signal => signal.aborted));
  upload.resolve(Response.json({ rev: 5 }));
  feed.resolve(Response.json({ rev: 4, total: 1, activity: [{ id: 'late' }] }));
  assert.equal(await load, false);
  await flushImmediate();
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
  assert.equal(getPendingSave(), pending);
  assert.equal(getRev(), 4);
  assert.equal(
    S.data.activity.some(row => row.id === 'late'),
    false,
  );
});

nodeTest('auth consumers share config bootstrap without cancelling each other', async t => {
  const storage = installStorage({});
  t.after(() => storage.restore());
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

nodeTest('aborted token verification reports stopped sync and releases a late response', async t => {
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
  assert.equal(modal?.id, 'sync-auth');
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

nodeTest('groupTasks by due keeps closed tasks in Completed and hasActiveFeedFilter ignores stale activity filters', () => {
  const state = createDefaultState();
  const project = createProject(state.data, { name: 'Alpha', key: 'AL' });
  const doneTask = createTask(state.data, { project: project.id, title: 'Finished', status: 'done', due: '2020-01-01' });
  const openTask = createTask(state.data, { project: project.id, title: 'Open overdue', status: 'todo', due: '2020-01-01' });
  adoptSyncedState(1, state);
  const grouped = groupTasks([doneTask, openTask], 'due');
  const overdueGroup = grouped.find(g => g.key === 'overdue');
  const closedGroup = grouped.find(g => g.key === 'closed');
  assert.deepEqual(
    overdueGroup?.tasks.map(t => t.id),
    [openTask.id],
  );
  assert.deepEqual(
    closedGroup?.tasks.map(t => t.id),
    [doneTask.id],
  );

  const prevRoute = S.ui.route;
  const prevFilter = S.ui['actFilter'];
  const prevAgent = S.ui['actAgent'];
  const prevProject = S.ui['actProject'];
  try {
    S.ui.route = 'activity';
    S.ui['actFilter'] = 'all';
    S.ui['actAgent'] = 'missing-agent';
    S.ui['actProject'] = 'missing-project';
    assert.equal(hasActiveFeedFilter('activity'), false);
    S.ui['actProject'] = project.id;
    assert.equal(hasActiveFeedFilter('activity'), true);
  } finally {
    S.ui.route = prevRoute;
    if (prevFilter === undefined) {
      delete S.ui['actFilter'];
    } else {
      S.ui['actFilter'] = prevFilter;
    }
    if (prevAgent === undefined) {
      delete S.ui['actAgent'];
    } else {
      S.ui['actAgent'] = prevAgent;
    }
    if (prevProject === undefined) {
      delete S.ui['actProject'];
    } else {
      S.ui['actProject'] = prevProject;
    }
  }
});
