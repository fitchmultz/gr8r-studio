import { diffWorkspacePatch, isWorkspacePatchEmpty } from '../domain/diff.js';
import {
  S,
  adoptDeltas,
  adoptSyncedState,
  applyDeltas,
  clearSyncedBase,
  getEditBase,
  getPendingSave,
  getRev,
  getSyncedBase,
  rebasePendingSave,
  setOnSave,
  stampRev,
} from '../store.js';
import { syncAuth, TOKEN_KEY } from './auth.js';
import { decodeBlobUploadResponse, decodeSyncResponse, discardResponse, isCount, isWireRecord } from './wire.js';

/** @import { WorkspaceState } from '../../../types/fork-domain.js' */
/** @import { SyncResponse } from './wire.js' */
/** @import { FetchOptions } from './auth.js' */
/** @typedef {'activity' | 'notifs'} FeedKind */
/** @typedef {{ addEventListener: (type: string, listener: (event: Event) => void) => void;
 *   removeEventListener?: (type: string, listener: (event: Event) => void) => void }} HostEvents */
/** @typedef {{ target: HostEvents | null; doc: (HostEvents & { hidden?: boolean }) | null; hash: () => string }} SyncHost */
/**
 * @typedef {{
 *   openModal: typeof import('../../overlays/modals.js').openModal;
 *   render: typeof import('../../shell/render.js').renderSync;
 *   applyHashRoute: typeof import('../../shell/render.js').applyHashRoute;
 *   syncHashToState: typeof import('../../shell/render.js').syncHashToState;
 *   toast: typeof import('../../ui/toast.js').toast;
 * }} SyncUi
 */
const EVENT_BUFFER_LIMIT = 64 * 1024;

/** @param {unknown} error @returns {string} */
const errorMessage = error => (error instanceof Error ? error.message : String(error));

/** @param {unknown} target @returns {target is HostEvents} */
function hasListeners(target) {
  return typeof target === 'object' && target !== null && 'addEventListener' in target && typeof target.addEventListener === 'function';
}

/** @param {unknown} host @returns {SyncHost} */
function syncHost(host) {
  const doc = typeof host === 'object' && host !== null && 'document' in host ? host.document : null;
  return {
    target: hasListeners(host) ? host : null,
    doc: hasListeners(doc) ? doc : null,
    hash: () => {
      const location = typeof host === 'object' && host !== null && 'location' in host ? host.location : null;
      return typeof location === 'object' && location !== null && 'hash' in location && typeof location.hash === 'string' ? location.hash : '';
    },
  };
}

/** @type {SyncUi | null} */
let syncUi = null;

/** @param {SyncUi} ui */
export function registerSyncUi(ui) {
  syncUi = ui;
}

/** @returns {boolean} */
export const isSyncEnabled = () => syncAuth.base.length > 0;

/** @param {ReturnType<typeof import('./auth.js').createSyncAuth>} [auth] */
export function createSyncSession(auth = syncAuth) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const ui = syncUi;
  /** @returns {boolean} */
  const disposed = () => signal.aborted;
  const host = syncHost(globalThis);
  const state = {
    /** @type {Promise<void> | null} */
    pushPromise: null,
    /** @type {Promise<boolean> | null} */
    pullPromise: null,
    /** @type {Promise<boolean> | null} */
    retryPromise: null,
    /** @type {ReturnType<typeof setTimeout> | null} */
    pushTimer: null,
    /** @type {ReturnType<typeof setTimeout> | null} */
    eventTimer: null,
    /** @type {ReturnType<typeof setInterval> | null} */
    interval: null,
    /** @type {AbortController | null} */
    event: null,
    eventRev: 0,
    delay: 1000,
    initialAdoptDone: false,
    initialPull: true,
    forceFullPull: false,
    refreshAfterPush: false,
    /** @type {Set<FeedKind>} */
    loadingFeeds: new Set(),
  };
  const uiReady = Promise.resolve(ui);
  const unbindAuth = auth.bindUi({
    signal,
    ui: () => uiReady,
    modalOpen: () => S.ui.modals.some(modal => modal.id === 'sync-auth'),
    modalIdle: () => S.ui.modals.length === 0,
    onConnected: () => {
      run(pull());
      run(reconnectEvents());
    },
  });

  function renderUi() {
    if (!signal.aborted) {
      ui?.render();
    }
  }

  /** @param {string} message */
  function setSyncError(message) {
    if (signal.aborted || S.ui.syncError === message) {
      return;
    }
    S.ui.syncError = message;
    renderUi();
  }

  /** @param {Promise<unknown>} promise */
  function run(promise) {
    void promise.catch((/** @type {unknown} */ error) => {
      setSyncError(`Sync failed. ${errorMessage(error)}`);
    });
  }

  /** @param {'pushTimer' | 'eventTimer'} key */
  function clearTimer(key) {
    if (state[key] === null) {
      return;
    }
    clearTimeout(state[key]);
    state[key] = null;
  }

  function queuePush() {
    clearTimer('pushTimer');
    state.pushTimer = setTimeout(() => {
      state.pushTimer = null;
      run(push());
    }, 300);
  }

  /** @param {string} path @param {FetchOptions} [options] @returns {Promise<Response | null>} */
  async function request(path, options = {}) {
    const requestSignal = options.signal ? AbortSignal.any([signal, options.signal]) : signal;
    const response = await auth.request(path, { ...options, signal: requestSignal }, options.method !== undefined);
    try {
      requestSignal.throwIfAborted();
      if (response?.status === 401) {
        await auth.warnAuth();
        requestSignal.throwIfAborted();
      } else if (response?.ok === true) {
        auth.clearWarning();
      }
      return response;
    } catch (error) {
      await discardResponse(response);
      throw error;
    }
  }

  /** @param {string} path @param {FetchOptions} [options] @returns {Promise<SyncResponse>} */
  async function syncRequest(path, options) {
    const response = await request(path, options);
    if (!response) {
      throw new Error(auth.needsSignIn() ? 'Sign in to sync.' : 'Cannot reach the workspace.');
    }
    const result = await decodeSyncResponse(response, options?.method !== undefined);
    signal.throwIfAborted();
    return result;
  }

  /** @returns {Promise<{ rev: number; state: WorkspaceState | null }>} */
  async function readFullState() {
    const { rev, state: workspace } = await syncRequest('/state?lite=1');
    if (workspace === undefined) {
      throw new Error('Invalid workspace response: state is missing.');
    }
    return { rev, state: workspace };
  }

  function applyInitialHash() {
    if (!ui || host.hash().length === 0) {
      return;
    }
    const parsed = ui.applyHashRoute({ initial: true });
    if (parsed.unresolved !== true) {
      ui.syncHashToState(true);
    }
  }

  function finishInitialRoute() {
    S.ui.loading = false;
    if (S.ui['pendingHash'] === true) {
      S.ui['pendingHash'] = false;
      S.ui.syncError = '';
    }
    applyInitialHash();
  }

  /** @param {number} rev @param {WorkspaceState} workspace */
  function adopt(rev, workspace) {
    adoptSyncedState(rev, workspace);
    S.ui.loading = false;
    if (!state.initialAdoptDone) {
      state.initialAdoptDone = true;
      finishInitialRoute();
    }
    renderUi();
  }

  /** @param {SyncResponse} result @param {WorkspaceState | null} base @returns {boolean} */
  function retryConflict(result, base) {
    if (!result.state) {
      // The server lost its data. Retry at revision zero to re-seed it.
      if (!base && getRev() === 0) {
        throw new Error('The server could not initialize the workspace.');
      }
      clearSyncedBase();
      return true;
    }
    const acked = base ?? getEditBase();
    if (acked) {
      rebasePendingSave(result.rev, result.state, acked);
      renderUi();
      return true;
    }
    adopt(result.rev, result.state);
    ui?.toast('Loaded a newer version from your other device', { kind: 'info' });
    return false;
  }

  /** @param {number} rev @param {WorkspaceState} server @param {WorkspaceState} sent */
  function reconcilePush(rev, server, sent) {
    if (getPendingSave() === sent) {
      adopt(rev, server);
    } else {
      rebasePendingSave(rev, server, sent);
      renderUi();
    }
  }

  /** @param {SyncResponse} result @param {WorkspaceState} base @param {WorkspaceState} sent */
  async function handlePushDeltas(result, base, sent) {
    const next = applyDeltas(base, result.deltas);
    if (next) {
      rebasePendingSave(result.rev, next, sent);
      renderUi();
      return;
    }
    let full;
    try {
      full = await readFullState();
    } catch (error) {
      signal.throwIfAborted();
      reconcilePush(result.rev, sent, sent);
      state.forceFullPull = true;
      setSyncError(`Cannot refresh the workspace. ${errorMessage(error)}`);
      return;
    }
    if (full.state) {
      reconcilePush(full.rev, full.state, sent);
    } else {
      clearSyncedBase();
    }
  }

  /** @param {SyncResponse} result @param {WorkspaceState | null} base @param {WorkspaceState} sent */
  async function applyPushResult(result, base, sent) {
    if (result.droppedFiles && result.droppedFiles.length > 0) {
      ui?.toast(`Skipped expired attachment upload (${result.droppedFiles.join(', ')}). Please re-attach.`);
    }
    if (result.deltas && base) {
      await handlePushDeltas(result, base, sent);
    } else if (result.merged === true && result.state) {
      reconcilePush(result.rev, result.state, sent);
    } else {
      stampRev(result.rev, sent);
    }
  }

  async function pushPending() {
    while (!signal.aborted) {
      const sent = getPendingSave();
      if (!sent) {
        return;
      }
      const base = getSyncedBase();
      const patch = base ? diffWorkspacePatch(base, sent) : null;
      if (patch && isWorkspacePatchEmpty(patch)) {
        stampRev(getRev(), sent);
        continue;
      }
      const { data, prefs, views, collapsed } = sent;
      const result = await syncRequest(base ? '/workspace?lite=1' : '/sync', {
        method: base ? 'PATCH' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ baseRev: getRev(), ...(base ? { patch } : { state: { data, prefs, views, collapsed } }) }),
      });
      if (result.conflict === true) {
        if (!retryConflict(result, base)) {
          return;
        }
      } else {
        await applyPushResult(result, base, sent);
      }
    }
  }

  /** @returns {Promise<void>} */
  function push() {
    clearTimer('pushTimer');
    if (signal.aborted) {
      return Promise.resolve();
    }
    state.pushPromise ??= pushPending()
      .catch((/** @type {unknown} */ error) => {
        setSyncError(`Your changes are waiting to upload. ${errorMessage(error)}`);
      })
      .finally(() => {
        state.pushPromise = null;
        if (!signal.aborted && !getPendingSave() && (state.pullPromise !== null || S.ui.syncError.length > 0 || state.eventRev > getRev())) {
          state.refreshAfterPush = true;
          run(pull());
        }
      });
    return state.pushPromise;
  }

  /** @param {number} since @param {() => boolean} stale @returns {Promise<'applied' | 'stale' | 'full'>} */
  async function tryIncrementalPull(since, stale) {
    const result = await syncRequest(`/changes?since=${since}`);
    if (stale()) {
      return 'stale';
    }
    if (result.noop === true) {
      return 'applied';
    }
    if (result.deltas && result.since === since && getSyncedBase() && adoptDeltas(result.rev, result.deltas)) {
      renderUi();
      return 'applied';
    }
    return 'full';
  }

  /** @param {{ rev: number; state: WorkspaceState | null }} result */
  function applyPulledState(result) {
    state.initialPull = false;
    state.forceFullPull = false;
    if (result.state) {
      adopt(result.rev, result.state);
    } else {
      adoptSyncedState(0, null);
      finishInitialRoute();
      renderUi();
    }
  }

  /** @returns {Promise<boolean>} */
  async function pullOnce() {
    try {
      if (state.pushPromise || getPendingSave() !== null) {
        await push();
        if (signal.aborted || getPendingSave()) {
          return false;
        }
      }
      state.refreshAfterPush = false;
      const since = getRev();
      const stale = () => signal.aborted || getPendingSave() !== null || state.pushPromise !== null || getRev() !== since;
      if (!state.initialPull && !state.forceFullPull) {
        const result = await tryIncrementalPull(since, stale);
        if (result !== 'full') {
          return result === 'applied';
        }
      }
      const result = await readFullState();
      if (stale()) {
        return false;
      }
      applyPulledState(result);
      return true;
    } catch (error) {
      setSyncError(`Cannot refresh the workspace. ${errorMessage(error)}`);
      return false;
    } finally {
      if (!signal.aborted && S.ui.loading) {
        S.ui.loading = false;
        applyInitialHash();
        renderUi();
      }
    }
  }

  /** @returns {Promise<boolean>} */
  async function refreshWorkspace() {
    let ok;
    // An upload can finish while reading an older revision. Keep this promise
    // pending until the post-upload read finishes as well.
    do {
      ok = await pullOnce();
      if (signal.aborted) {
        return false;
      }
    } while (state.refreshAfterPush && !getPendingSave());
    if (ok) {
      setSyncError('');
    }
    return ok;
  }

  /** @returns {Promise<boolean>} */
  function pull() {
    if (signal.aborted) {
      return Promise.resolve(false);
    }
    state.pullPromise ??= refreshWorkspace().finally(() => {
      state.pullPromise = null;
    });
    return state.pullPromise;
  }

  /** @param {string} payload @param {AbortSignal} eventSignal */
  async function handleEvent(payload, eventSignal) {
    let raw;
    try {
      raw = /** @type {unknown} */ (JSON.parse(payload));
    } catch {
      return;
    }
    if (!isWireRecord(raw) || !isCount(raw['rev']) || raw['rev'] <= getRev()) {
      return;
    }
    state.eventRev = Math.max(state.eventRev, raw['rev']);
    await state.pullPromise;
    if (!eventSignal.aborted && state.eventRev > getRev()) {
      await pull();
    }
  }

  /** @param {ReadableStreamDefaultReader<Uint8Array>} reader @param {AbortSignal} eventSignal */
  async function consumeEvents(reader, eventSignal) {
    const cancel = () => {
      void reader.cancel().catch(() => undefined);
    };
    eventSignal.addEventListener('abort', cancel, { once: true });
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done || eventSignal.aborted) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? '';
        if (buffer.length > EVENT_BUFFER_LIMIT) {
          throw new Error('Workspace event exceeds the size limit.');
        }
        for (const block of blocks) {
          eventSignal.throwIfAborted();
          if (block.length > EVENT_BUFFER_LIMIT) {
            throw new Error('Workspace event exceeds the size limit.');
          }
          const payload = block
            .split(/\r?\n/)
            .filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).trimStart())
            .join('\n');
          if (payload.length > 0) {
            run(handleEvent(payload, eventSignal));
          }
        }
      }
    } finally {
      eventSignal.removeEventListener('abort', cancel);
      cancel();
      reader.releaseLock();
    }
  }

  function scheduleEvents() {
    if (signal.aborted || auth.needsSignIn()) {
      return;
    }
    state.eventTimer = setTimeout(() => {
      state.eventTimer = null;
      run(connectEvents());
    }, state.delay);
    state.delay = Math.min(5000, state.delay * 2);
  }

  async function connectEvents() {
    if (signal.aborted || state.event) {
      return;
    }
    clearTimer('eventTimer');
    const event = new AbortController();
    state.event = event;
    try {
      const response = await request('/events', { headers: { accept: 'text/event-stream' }, signal: event.signal });
      if (event.signal.aborted || response?.ok !== true || !response.body) {
        await discardResponse(response);
        return;
      }
      state.delay = 1000;
      await consumeEvents(response.body.getReader(), event.signal);
    } catch {
      // Closed stream or offline. Reconnect with bounded backoff.
    } finally {
      if (state.event === event) {
        state.event = null;
        scheduleEvents();
      }
    }
  }

  function reconnectEvents() {
    state.event?.abort();
    state.event = null;
    return connectEvents();
  }

  /** @returns {Promise<boolean>} */
  async function retrySync() {
    // Wait for an older read and any upload before checking the new revision.
    if (state.pushPromise || state.pullPromise) {
      await Promise.allSettled([state.pushPromise, state.pullPromise]);
    }
    if (signal.aborted) {
      return false;
    }
    if (auth.needsSignIn()) {
      auth.resetPrompt();
    }
    const ok = await pull();
    if (!ok && !disposed() && auth.needsSignIn()) {
      await auth.openTokenModal();
    }
    return ok && !getPendingSave();
  }

  /** @returns {Promise<boolean>} */
  function syncNow() {
    state.retryPromise ??= retrySync().finally(() => {
      state.retryPromise = null;
    });
    return state.retryPromise;
  }

  function onOnline() {
    run(pull());
    run(reconnectEvents());
  }

  /** @param {Event} event */
  function onStorage(event) {
    if ('key' in event && event.key === TOKEN_KEY) {
      const token = 'newValue' in event && typeof event.newValue === 'string' ? event.newValue : '';
      auth.updateSavedToken(token);
      if (token.length > 0) {
        run(reconnectEvents());
      }
    }
    run(pull());
  }

  function onVisibility() {
    if (host.doc?.hidden !== true) {
      onOnline();
    }
  }

  function start() {
    if (signal.aborted || state.interval !== null) {
      return;
    }
    setOnSave(queuePush);
    onOnline();
    state.interval = setInterval(() => {
      run(pull());
    }, 30000);
    host.target?.addEventListener('online', onOnline);
    host.target?.addEventListener('storage', onStorage);
    host.doc?.addEventListener('visibilitychange', onVisibility);
  }

  function stop() {
    if (signal.aborted) {
      return;
    }
    lifetime.abort();
    unbindAuth();
    clearTimer('pushTimer');
    clearTimer('eventTimer');
    if (state.interval !== null) {
      clearInterval(state.interval);
      state.interval = null;
      setOnSave(null);
    }
    host.target?.removeEventListener?.('online', onOnline);
    host.target?.removeEventListener?.('storage', onStorage);
    host.doc?.removeEventListener?.('visibilitychange', onVisibility);
    state.event?.abort();
    state.event = null;
    state.pushPromise = null;
    state.pullPromise = null;
    state.retryPromise = null;
    state.loadingFeeds.clear();
  }

  /** @returns {Promise<boolean>} */
  async function markAllInboxRead() {
    try {
      if (getPendingSave() !== null) {
        await push();
        if (getPendingSave() !== null) {
          return false;
        }
      }
      const response = await request('/inbox/read-all', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      await discardResponse(response);
      if (response?.ok !== true) {
        return false;
      }
      await pull();
      return !signal.aborted;
    } catch {
      return false;
    }
  }

  /** @param {Blob & { readonly name?: string }} file @param {AbortSignal} [uploadSignal] */
  async function uploadBlob(file, uploadSignal) {
    const response = await request('/blobs', {
      method: 'POST',
      headers: {
        'content-type': file.type.length > 0 ? file.type : 'application/octet-stream',
        'x-file-name': encodeURIComponent(file.name !== undefined && file.name.length > 0 ? file.name : 'attachment.bin'),
      },
      body: file,
      ...(uploadSignal ? { signal: uploadSignal } : {}),
    });
    if (response?.status === 401 || (!response && auth.needsSignIn())) {
      await discardResponse(response);
      throw new Error('Sign in to upload files.');
    }
    if (!response) {
      throw new Error('Cannot reach the workspace.');
    }
    const result = await decodeBlobUploadResponse(response);
    signal.throwIfAborted();
    uploadSignal?.throwIfAborted();
    return result;
  }

  return { signal, start, stop, syncNow, markAllInboxRead, uploadBlob, request, pull, uiReady, auth, renderUi, loadingFeeds: state.loadingFeeds };
}

/** @type {ReturnType<typeof createSyncSession> | null} */
let activeSession = null;

export function getSyncSession() {
  if (!isSyncEnabled()) {
    return null;
  }
  activeSession ??= createSyncSession();
  return activeSession;
}

/** @returns {AbortSignal | undefined} */
export const activeSyncSignal = () => activeSession?.signal;

/** @returns {() => void} */
export function initSync() {
  if (!isSyncEnabled()) {
    return () => undefined;
  }
  activeSession?.stop();
  const session = createSyncSession();
  activeSession = session;
  session.start();
  return () => {
    session.stop();
    if (activeSession === session) {
      activeSession = null;
    }
  };
}

/** @returns {Promise<boolean>} */
export const syncNow = () => getSyncSession()?.syncNow() ?? Promise.resolve(false);
/** @returns {Promise<boolean>} */
export const markAllInboxReadRemote = () => getSyncSession()?.markAllInboxRead() ?? Promise.resolve(false);
/** @param {Blob & { readonly name?: string }} file @param {AbortSignal} [signal] */
export const uploadBlobToServer = (file, signal) => getSyncSession()?.uploadBlob(file, signal) ?? Promise.resolve(null);
