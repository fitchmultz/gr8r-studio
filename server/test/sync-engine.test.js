import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDefaultState } from '../../src/core/domain/base.js';
import { S, adoptSyncedState, getPendingSave, getRev, save } from '../../src/core/store.js';
import {
  A,
  createSyncSession,
  flushImmediate,
  initSync,
  loadMoreFeed,
  markAllInboxReadRemote,
  mutate,
  renderShell,
  requestUrl,
  setupBrowserEnv,
} from './sync-harness.js';

/** @param {AbortSignal} signal @returns {Response} */
function openEventStream(signal) {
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

/**
 * Start a synced session at rev 8 with controlled initial pull and PATCH responses.
 * @param {import('node:test').TestContext} t
 * @param {{ syncError?: string; holdInitialPull?: boolean }} [opts]
 */
function startSyncedSession(t, { syncError = '', holdInitialPull = false } = {}) {
  const env = setupBrowserEnv(t, { hostListeners: true });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const state = createDefaultState();
  adoptSyncedState(8, state);
  S.ui.syncError = syncError;
  /** @type {PromiseWithResolvers<Response>} */
  const stale = Promise.withResolvers();
  /** @type {PromiseWithResolvers<Response>} */
  const upload = Promise.withResolvers();
  /** @type {string[]} */
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ init) => {
    const url = requestUrl(path);
    if (url === '/api/events') {
      return new Response(null, { status: 204 });
    }
    requests.push(url);
    if (holdInitialPull && requests.length === 1) {
      return stale.promise;
    }
    if (init?.method === 'PATCH') {
      return upload.promise;
    }
    if (url.startsWith('/api/changes')) {
      return Response.json({ rev: getRev(), noop: true });
    }
    return Response.json({ rev: getRev(), state: { ...state, data: S.data } });
  });
  const stop = initSync();
  t.after(stop);
  return { env, requests, stale, upload, state };
}

await test('sync retry preserves rejected edits, reports push and pull failures, and only confirms a completed round trip', async t => {
  const env = setupBrowserEnv(t);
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
    assert.ok(state.data.tasks[0] && state.data.tasks[1]);
    state.data.tasks[0].title = 'Second change';
    state.data.tasks[1].title = 'Remote change';
    return Response.json({ rev: 3, state });
  });
  await A.retryOnline();
  assert.deepEqual(requests, ['/api/workspace?lite=1']);
  assert.match(S.ui.syncError, /422/);
  assert.ok(getPendingSave());
  mutate(() => {
    task0.title = 'Second change';
  });
  assert.equal(getPendingSave()?.data.tasks[0]?.title, 'Second change');
  status = 503;
  await A.retryOnline();
  assert.equal(getPendingSave(), null);
  assert.match(S.ui.syncError, /503/);
  assert.doesNotMatch(env.messages.join(''), /synced/i);
  status = 200;
  await A.retryOnline();
  assert.deepEqual(requests, ['/api/workspace?lite=1', '/api/workspace?lite=1', '/api/state?lite=1', '/api/state?lite=1']);
  assert.equal(getRev(), 3);
  assert.equal(S.data.tasks[1]?.title, 'Remote change');
  assert.equal(S.ui.syncError, '');
  assert.match(env.lastMessage(), /synced/i);
});

await test('sync retry shares a pending initial upload and keeps its snapshot after a network failure', async t => {
  const env = setupBrowserEnv(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  adoptSyncedState(0, null);
  save();
  const pending = getPendingSave();
  /** @type {PromiseWithResolvers<Response>} */
  const upload = Promise.withResolvers();
  const request = t.mock.method(globalThis, 'fetch', () => upload.promise);
  S.ui.syncError = 'Connection lost';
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
  assert.equal(env.messages.length, 1);
  assert.equal(S.ui.retryingSync, false);
  assert.doesNotMatch(button(), /disabled|aria-busy/);
  assert.match(S.ui.syncError, /Connection lost/);
  assert.equal(getPendingSave(), pending);
});

await test('acknowledged PATCH is not re-uploaded when fallback state refresh fails', async t => {
  setupBrowserEnv(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  adoptSyncedState(1, createDefaultState());
  assert.ok(S.data.tasks[0]);
  S.data.tasks[0].title = 'Ack edit';
  save();
  let stateStatus = 503;
  let patchCount = 0;
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
    const url = requestUrl(path);
    if (url.startsWith('/api/workspace')) {
      assert.equal(opts?.method, 'PATCH');
      patchCount++;
      return Response.json({ rev: 2, deltas: [{ metaChanged: { 'data.prefs': {} } }] });
    }
    if (url.startsWith('/api/state')) {
      if (stateStatus === 503) {
        return new Response(null, { status: 503 });
      }
      const fresh = createDefaultState();
      assert.ok(fresh.data.tasks[0]);
      fresh.data.tasks[0].title = 'Server refreshed';
      return Response.json({ rev: 3, state: fresh });
    }
    return Response.json({ rev: 1, noop: true });
  });
  await A.retryOnline();
  await flushImmediate();
  await flushImmediate();
  assert.equal(patchCount, 1);
  assert.equal(getPendingSave(), null);
  assert.equal(getRev(), 2);
  assert.doesNotMatch(S.ui.syncError, /waiting to upload/i);
  assert.match(S.ui.syncError, /503/);
  stateStatus = 200;
  await A.retryOnline();
  assert.equal(patchCount, 1);
  assert.equal(getRev(), 3);
  assert.equal(S.ui.syncError, '');
  assert.equal(S.data.tasks[0].title, 'Server refreshed');
});

await test('background saves skip redundant pulls when healthy and refresh to clear prior sync errors', async t => {
  for (const { name, syncError, expected } of [
    { name: 'healthy save skips extra pull', syncError: '', expected: ['/api/workspace?lite=1'] },
    { name: 'save after error triggers follow-up pull', syncError: 'Upload failed', expected: ['/api/workspace?lite=1', '/api/changes?since=9'] },
  ]) {
    await t.test(name, async st => {
      const { requests, upload } = startSyncedSession(st);
      await flushImmediate();
      requests.length = 0;
      S.ui.syncError = syncError;
      assert.ok(S.data.tasks[0]);
      S.data.tasks[0].title = name;
      save();
      st.mock.timers.tick(300);
      upload.resolve(Response.json({ rev: 9 }));
      await flushImmediate();
      assert.deepEqual(requests, expected);
      assert.equal(getPendingSave(), null);
      assert.equal(getRev(), 9);
      assert.equal(S.ui.syncError, '');
    });
  }
});

await test('overlapping pull and upload refresh after stale pull and block retryOnline until settled', async t => {
  await t.test('upload finishes before stale pull and triggers post-pull refresh', async st => {
    const { requests, stale, upload, state } = startSyncedSession(st, { syncError: 'Upload failed', holdInitialPull: true });
    assert.ok(S.data.tasks[0]);
    S.data.tasks[0].title = 'Edited during pull';
    save();
    st.mock.timers.tick(300);
    upload.resolve(Response.json({ rev: 9 }));
    await flushImmediate();
    assert.equal(getPendingSave(), null);
    assert.equal(requests.length, 2);
    stale.resolve(Response.json({ rev: 8, state }));
    await flushImmediate();
    assert.deepEqual(requests, ['/api/state?lite=1', '/api/workspace?lite=1', '/api/state?lite=1']);
    assert.equal(S.ui.syncError, '');
    assert.equal(S.data.tasks[0].title, 'Edited during pull');
  });

  await t.test('retryOnline waits for both stale pull and active upload before checking revision', async st => {
    const { env, requests, stale, upload, state } = startSyncedSession(st, { holdInitialPull: true });
    assert.ok(S.data.tasks[0]);
    S.data.tasks[0].title = 'Edited during pull';
    save();
    st.mock.timers.tick(300);
    const attempt = A.retryOnline();
    stale.resolve(Response.json({ rev: 8, state }));
    await flushImmediate();
    upload.resolve(Response.json({ rev: 9 }));
    await attempt;
    assert.deepEqual(requests, ['/api/state?lite=1', '/api/workspace?lite=1', '/api/state?lite=1']);
    assert.equal(getPendingSave(), null);
    assert.equal(S.data.tasks[0].title, 'Edited during pull');
    assert.match(env.lastMessage(), /Workspace synced/);
  });
});

await test('initSync teardown is idempotent, clears timers and listeners, and ignores late state or 401 pulls', async t => {
  const env = setupBrowserEnv(t, { hostListeners: true });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  adoptSyncedState(1, createDefaultState());
  let fetches = 0;
  let phase = 'state';
  /** @type {{ sseSignal: AbortSignal | null; pullSignal: AbortSignal | null }} */
  const cap = { sseSignal: null, pullSignal: null };
  /** @type {PromiseWithResolvers<Response>} */
  const latePull = Promise.withResolvers();
  /** @type {PromiseWithResolvers<Response>} */
  const late401 = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
    fetches++;
    const signal = opts?.signal ?? null;
    if (requestUrl(path) === '/api/events') {
      if (phase === '401') {
        return new Response(null, { status: 204 });
      }
      assert.ok(signal);
      cap.sseSignal = signal;
      return openEventStream(signal);
    }
    cap.pullSignal = signal;
    return phase === '401' ? late401.promise : latePull.promise;
  });

  const stop = initSync();
  t.after(stop);
  await flushImmediate();
  assert.ok(cap.sseSignal && cap.pullSignal);
  const afterInit = fetches;
  stop();
  stop();
  assert.equal(cap.sseSignal.aborted, true);
  assert.equal(cap.pullSignal.aborted, true);

  const lateState = createDefaultState();
  assert.ok(lateState.data.tasks[0]);
  lateState.data.tasks[0].title = 'Should never be adopted';
  latePull.resolve(Response.json({ rev: 99, state: lateState }));
  t.mock.timers.tick(60000);
  env.winTarget.dispatchEvent(new Event('online'));
  env.docTarget.dispatchEvent(new Event('visibilitychange'));
  await flushImmediate();
  await flushImmediate();
  assert.equal(fetches, afterInit);
  assert.equal(getRev(), 1);
  assert.equal(S.ui.syncError, '');
  assert.notEqual(S.data.tasks[0]?.title, 'Should never be adopted');

  // Late-resolving 401 after teardown must never raise an auth warning toast.
  phase = '401';
  const firstPull = cap.pullSignal;
  const stop2 = initSync();
  t.after(stop2);
  await flushImmediate();
  assert.notEqual(cap.pullSignal, firstPull);
  stop2();
  assert.equal(cap.pullSignal.aborted, true);
  late401.resolve(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }));
  await flushImmediate();
  await flushImmediate();
  assert.equal(env.messages.length, 0);
  assert.equal(S.ui.syncError, '');
});

await test('initSync teardown aborts pending uploads and feed loads while cancelling and unlocking the event stream', async t => {
  setupBrowserEnv(t, { hostListeners: true });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  adoptSyncedState(4, createDefaultState());
  assert.ok(S.data.tasks[0]);
  S.data.tasks[0].title = 'Keep this edit pending after teardown';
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

await test('event connection discards rejected bodies and replaces half-open streams on online or visibility change', async t => {
  await t.test('rejected 503 stream body is discarded', async st => {
    setupBrowserEnv(st);
    st.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    /** @type {PromiseWithResolvers<void>} */
    const cancelled = Promise.withResolvers();
    const response = new Response(new ReadableStream({ cancel: () => cancelled.resolve() }), { status: 503 });
    st.mock.method(globalThis, 'fetch', (/** @type {string | URL | Request} */ path) =>
      Promise.resolve(requestUrl(path) === '/api/events' ? response : Response.json({ rev: 1, state: createDefaultState() })),
    );
    const session = createSyncSession();
    st.after(session.stop);
    session.start();
    await flushImmediate();
    assert.equal(response.bodyUsed, true);
    await cancelled.promise;
  });

  await t.test('online and visibilitychange abort and replace the active stream', async st => {
    const env = setupBrowserEnv(st, { hostListeners: true });
    st.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    /** @type {AbortSignal[]} */
    const signals = [];
    st.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ path, /** @type {RequestInit | undefined} */ opts) => {
      const url = requestUrl(path);
      if (url === '/api/events') {
        assert.ok(opts?.signal);
        signals.push(opts.signal);
        return openEventStream(opts.signal);
      }
      return url.startsWith('/api/state') ? Response.json({ rev: 1, state: createDefaultState() }) : Response.json({ rev: 1, noop: true });
    });
    const stop = initSync();
    st.after(stop);
    await flushImmediate();
    await flushImmediate();
    assert.equal(signals.length, 1);
    env.winTarget.dispatchEvent(new Event('online'));
    await flushImmediate();
    await flushImmediate();
    assert.equal(signals.length, 2);
    assert.equal(signals[0]?.aborted, true);
    env.docTarget.dispatchEvent(new Event('visibilitychange'));
    await flushImmediate();
    await flushImmediate();
    assert.equal(signals.length, 3);
    assert.equal(signals[1]?.aborted, true);
    stop();
    assert.equal(signals[2]?.aborted, true);
  });
});

await test('markAllInboxReadRemote confirms on server 2xx, discards bodies, and surfaces refresh errors separately', async t => {
  setupBrowserEnv(t);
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
      return refreshFails ? new Response(null, { status: 503 }) : Response.json({ rev: 5, state: { ...state, data: { ...state.data, unreadInboxCount: 0 } } });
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
