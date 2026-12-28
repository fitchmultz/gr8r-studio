import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createDefaultState } from '../../src/core/domain.js';
import { S, adoptSyncedState, getPendingSave, getRev, save, setOnPersistError, setOnSave } from '../../src/core/store.js';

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
/** @type {{ querySelectorAll: () => never[]; querySelector: () => { appendChild: (el: { innerHTML?: string }) => void }; createElement: () => { setAttribute: () => void; querySelector: () => Record<string, never> }; addEventListener?: EventTarget['addEventListener']; removeEventListener?: EventTarget['removeEventListener']; hidden?: boolean }} */
const fakeDocument = {
  querySelectorAll: () => [],
  querySelector: () => ({
    appendChild: el => {
      messages.push(el.innerHTML ?? '');
    },
  }),
  createElement: () => ({ setAttribute() {}, querySelector: () => ({}) }),
};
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
        render as focusKey, render as fxSet, render as go, render as syncHashToState, render as applyHashRoute, render as fxc, render as reduceMotion };`);
    }
    const loaded = next(url, ctx);
    if (url.endsWith('/core/sync.js') || url.endsWith('/features/workspace-api.js')) {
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
const { initSync } = await import('../../src/core/sync.js');
const { workspaceHeaders } = await import('../../src/features/workspace-api.js');
const { readCache, writeCache } = await import('../../src/core/idb.js');
const { mutate } = await import('../../src/ui/toast.js');
hooks.deregister();

/**
 * @param {string} name
 * @param {unknown} [el]
 * @param {unknown} [ev]
 */
function callAction(name, el, ev) {
  const fn = A[name];
  assert.ok(typeof fn === 'function', `Expected action A.${name}`);
  return fn(el, ev);
}

await test('sync retry preserves rejected edits, reports push and pull failures, and only confirms a completed round trip', async t => {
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
  await callAction('retryOnline');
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
  await callAction('retryOnline');
  assert.equal(getPendingSave(), null);
  assert.match(S.ui.syncError, /503/);
  assert.doesNotMatch(messages.join(''), /synced/i);
  status = 200;
  await callAction('retryOnline');
  assert.deepEqual(requests, ['/api/workspace?lite=1', '/api/workspace?lite=1', '/api/state?lite=1', '/api/state?lite=1']);
  assert.equal(getRev(), 3);
  assert.equal(S.data.tasks[1]?.title, 'Remote change');
  assert.equal(S.ui.syncError, '');
  assert.match(lastMessage(), /synced/i);
});

await test('sync retry shares a pending initial upload and keeps its snapshot after a network failure', async t => {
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
  const attempts = [callAction('retryOnline')];
  assert.match(button(), /disabled/);
  assert.match(button(), /aria-busy="true"/);
  attempts.push(callAction('retryOnline'));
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

await test('successful background upload refreshes after an older pull finishes and clears the sync error', async t => {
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

await test('healthy background save does not trigger an extra pull request', async t => {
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

await test('successful background save after a sync error triggers a follow-up pull and clears the error', async t => {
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

await test('sync retry waits for a stale background pull and active upload before checking the new revision', async t => {
  const { requests, stale, upload, state } = startOverlappingSync(t);
  const before = messages.length;
  const attempt = callAction('retryOnline');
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

await test('new task guards an empty project choice and preserves an explicit completed parent project', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = createDefaultState();
  const project0 = state.data.projects[0];
  assert.ok(project0);
  project0.status = 'complete';
  adoptSyncedState(4, state);
  callAction('newTask');
  assert.equal(S.ui.modals.length, 0);
  assert.match(lastMessage(), /Create project/i);
  const activeProject = S.data.projects[0];
  const activeTask = S.data.tasks[0];
  assert.ok(activeProject && activeTask);
  callAction('newTask', { dataset: { project: activeProject.id, parent: activeTask.id } });
  assert.ok(S.ui.form);
  assert.equal(S.ui.form.project, activeProject.id);
  assert.equal(S.ui.form.parent, activeTask.id);
  assert.equal(S.ui.modals.pop()?.type, 'task');
  activeProject.archived = true;
  callAction('newTask', { dataset: { project: activeProject.id } });
  assert.equal(S.ui.modals.pop()?.type, 'task');
  assert.equal(S.ui.form.project, activeProject.id);
  S.data.projects = [];
  callAction('newTask');
  assert.equal(S.ui.modals.length, 0);
});

await test('initSync returns an idempotent teardown clearing intervals, listeners, retry timers, and SSE abort', async t => {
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

await test('workspaceHeaders tolerates throwing localStorage and falls back to /config', async t => {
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

await test('idb retries after transient open failure or block and closes abandoned late connections', async t => {
  const prevIdbDesc = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  t.after(() => {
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
  setProp(globalThis, 'indexedDB', {
    open() {
      calls++;
      /** @type {FakeOpenRequest} */
      const req = { onupgradeneeded: null, onblocked: null, onerror: null, onsuccess: null, error: null, result: null };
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
        req.result = {
          objectStoreNames: { contains: () => true },
          onversionchange: null,
          close() {},
          transaction() {
            /** @type {FakeTx} */
            const tx = {
              oncomplete: null,
              onabort: null,
              error: null,
              objectStore: () => ({
                get: k => {
                  /** @type {FakeGetRequest} */
                  const g = { result: storeMap.get(k), onsuccess: null, onerror: null };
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
            };
            return tx;
          },
        };
        queueMicrotask(() => {
          req.onsuccess?.();
        });
      }
      return req;
    },
  });
  assert.equal(await writeCache({ rev: 1 }), false);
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
  assert.equal(await writeCache({ rev: 2 }), true);
  assert.deepEqual(await readCache(), { rev: 2 });
  assert.equal(calls, 3);
  save();
  await flushImmediate();
  assert.equal(S.ui.persistError, '');
  assert.equal(rendered.length, 2);
  assert.doesNotMatch(rendered[1] ?? '', /Changes not saved locally/);
  assert.doesNotMatch(renderShell(), /Changes not saved locally/);
});

await test('initSync teardown aborts in-flight pulls and ignores late-resolving responses', async t => {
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

await test('exportWorkspace and importWorkspace allow legacy server snapshots without teams', async t => {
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
  await callAction('exportWorkspace');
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
