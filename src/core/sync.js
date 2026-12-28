/* ---------- optional sync with a self-hosted server (README: Self-hosting) ---------- */
import { diffWorkspacePatch, isWorkspacePatchEmpty } from './domain.js';
import {
  S,
  adoptDeltas,
  adoptSyncedState,
  appendFeedPage,
  applyDeltas,
  clearSyncedBase,
  getEditBase,
  getPendingSave,
  getRev,
  getSyncedBase,
  rebasePendingSave,
  setOnSave,
  stampRev,
} from './store.js';
import { TOKEN_KEY, isWorkspaceDelta, isWorkspaceState, readSavedToken, workspaceApi, writeSavedToken } from '../features/workspace-api.js';
import { hasActiveFeedFilter } from '../features/needs-inbox.js';

/**
 * @typedef {import('../../types/fork-domain.js').WorkspaceState} WorkspaceState
 * @typedef {import('../../types/fork-domain.js').WorkspaceDelta} WorkspaceDelta
 * @typedef {{
 *   openModal: typeof import('../overlays/modals.js').openModal;
 *   applyHashRoute: typeof import('../shell/render.js').applyHashRoute;
 *   render: typeof import('../shell/render.js').render;
 *   syncHashToState: typeof import('../shell/render.js').syncHashToState;
 *   toast: typeof import('../ui/toast.js').toast;
 * }} SyncUiBridge
 * @typedef {{
 *   rev: number;
 *   state?: WorkspaceState | null;
 *   conflict?: boolean;
 *   droppedFiles?: string[];
 *   deltas?: WorkspaceDelta[];
 *   merged?: boolean;
 *   noop?: boolean;
 *   since?: number;
 *   error?: string;
 * }} SyncResponse
 * @typedef {{
 *   addEventListener?: (type: string, listener: (event: unknown) => void) => void;
 *   removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
 * }} GlobalEventTargetLike
 * @typedef {GlobalEventTargetLike & { hidden?: boolean }} DocumentLike
 */

/* Sync config: VITE_SYNC_URL ('/api' when this server serves the app), unset →
   the app stays standalone. On private loopback / Tailscale Serve routes,
   GET /api/config bootstraps GR8R_TOKEN automatically; on non-Tailscale routes
   it returns { authRequired: true } and prompts once for GR8R_TOKEN, verified
   against POST /api/auth. */
const BASE = workspaceApi;

let TOKEN = readSavedToken();
/** @type {Record<string, string>} */
let auth = TOKEN.length > 0 ? { authorization: `Bearer ${TOKEN}` } : {};
const syncOn = BASE.length > 0;
let authWarned = false;
let promptShown = false;
let awaitingManualToken = false;
let initialAdoptDone = false;

/** @type {SyncUiBridge | null} */
let uiBridge = null;
/** @type {{ fromUserSave: boolean } | null} */
let pendingPrompt = null;
let pendingTokenModal = false;
let pendingInitialHash = false;
let pendingRender = false;

function renderUi() {
  if (!uiBridge) {
    pendingRender = true;
    return;
  }
  uiBridge.render();
}

function flushPendingAuthUi() {
  if (!uiBridge || TOKEN.length > 0) {
    return;
  }
  if (pendingTokenModal) {
    pendingTokenModal = false;
    pendingPrompt = null;
    openTokenModal();
    return;
  }
  if (pendingPrompt) {
    const opts = pendingPrompt;
    pendingPrompt = null;
    requestTokenIfNeeded(opts);
  }
}

function flushPendingUi() {
  if (!uiBridge) {
    return;
  }
  if (pendingInitialHash) {
    pendingInitialHash = false;
    applyInitialHashIfPresent();
  }
  if (pendingRender) {
    pendingRender = false;
    uiBridge.render();
  }
  flushPendingAuthUi();
}

/** @type {Promise<void>} */
const uiBridgeReady = (async () => {
  try {
    const [modalsMod, renderMod, toastMod] = await Promise.all([import('../overlays/modals.js'), import('../shell/render.js'), import('../ui/toast.js')]);
    uiBridge = {
      openModal: modalsMod.openModal,
      applyHashRoute: renderMod.applyHashRoute,
      render: renderMod.renderSync,
      syncHashToState: renderMod.syncHashToState,
      toast: toastMod.toast,
    };
    flushPendingUi();
  } catch {
    /* ignore when UI shell modules are unavailable */
  }
})();

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);
/** @param {unknown} err @returns {string} */
const errorMessage = err => (err instanceof Error ? err.message : String(err));
/** @param {unknown} root @returns {string} */
const readLocationHashFrom = root => (isRecord(root) && isRecord(root.location) && typeof root.location.hash === 'string' ? root.location.hash : '');
/** @param {unknown} value @returns {value is GlobalEventTargetLike} */
const isEventTargetLike = value => typeof value === 'object' && value !== null && 'addEventListener' in value && typeof value.addEventListener === 'function';
/** @param {unknown} root @returns {GlobalEventTargetLike | null} */
const readEventTarget = root => (isEventTargetLike(root) ? root : null);
/** @param {unknown} value @returns {value is DocumentLike} */
const isDocumentLike = value => typeof value === 'object' && value !== null;
/** @param {unknown} root @returns {DocumentLike | null} */
const readDocument = root => (typeof root === 'object' && root !== null && 'document' in root && isDocumentLike(root.document) ? root.document : null);

/** @returns {boolean} */
export const isSyncEnabled = () => syncOn;

/**
 * @param {Blob & { readonly name?: string }} file
 * @returns {Promise<unknown>}
 */
export async function uploadBlobToServer(file) {
  if (!syncOn) {
    return null;
  }
  const r = await authedFetch('/blobs', {
    method: 'POST',
    headers: {
      'content-type': file.type.length > 0 ? file.type : 'application/octet-stream',
      'x-file-name': encodeURIComponent(typeof file.name === 'string' && file.name.length > 0 ? file.name : 'attachment.bin'),
    },
    body: file,
  });
  if (!r) {
    throw new Error(awaitingManualToken ? 'Sign in to upload files.' : 'Cannot reach the workspace.');
  }
  if (r.status === 401) {
    warnAuth();
    throw new Error('Sign in to upload files.');
  }
  if (!r.ok) {
    let msg = `Upload failed (HTTP ${r.status})`;
    try {
      /** @type {unknown} */
      const j = await r.json();
      if (isRecord(j) && typeof j.error === 'string' && j.error.length > 0) {
        msg = j.error;
      }
    } catch {
      /* non-json error */
    }
    throw new Error(msg);
  }
  return r.json();
}

/** @returns {boolean} */
const isTokenModalOpen = () => S.ui.modals.some(m => m.id === 'sync-auth');

/** @param {string} tok */
function setToken(tok) {
  TOKEN = tok;
  auth = TOKEN.length > 0 ? { authorization: `Bearer ${TOKEN}` } : {};
  if (TOKEN.length > 0) {
    awaitingManualToken = false;
    pendingPrompt = null;
    pendingTokenModal = false;
  }
}

/** @param {string} [msg] */
function notifySignInNeeded(msg = 'Sync is paused until you sign in.') {
  if (isTokenModalOpen()) {
    return;
  }
  uiBridge?.toast(msg, { kind: 'info', action: 'Sign in', onAction: openTokenModal, ms: 10000 });
}

function warnAuth() {
  if (authWarned || isTokenModalOpen()) {
    return;
  }
  authWarned = true;
  uiBridge?.toast("Sync is off — the server rejected this device's token.", {
    kind: 'err',
    action: 'Sign in',
    onAction: openTokenModal,
  });
}

/**
 * @param {unknown} raw
 * @returns {Promise<true | string>}
 */
async function submitToken(raw) {
  await uiBridgeReady;
  const candidate = typeof raw === 'string' ? raw.trim() : '';
  if (candidate.length === 0) {
    return 'Enter your workspace access token.';
  }
  lastTokenAttempt = candidate;
  try {
    const r = await fetch(`${BASE}/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: candidate }),
    });
    if (!r.ok) {
      return 'Access token rejected by server.';
    }
    lastTokenAttempt = '';
    writeSavedToken(candidate);
    setToken(candidate);
    authWarned = false;
    promptShown = false;
    uiBridge?.toast('Connected to workspace sync');
    trackTask(pull());
    trackTask(reconnectEvents());
    return true;
  } catch {
    return 'Could not reach server to verify token.';
  }
}

let lastTokenAttempt = '';

function openTokenModal() {
  if (isTokenModalOpen()) {
    return;
  }
  if (!uiBridge) {
    pendingTokenModal = true;
    return;
  }
  uiBridge.openModal({
    id: 'sync-auth',
    type: 'prompt',
    title: 'Sign in to workspace sync',
    sub: 'This route requires your GR8R_TOKEN access token.',
    label: 'Access token',
    inputType: 'password',
    value: lastTokenAttempt,
    autocomplete: 'current-password',
    ok: 'Connect',
    run: submitToken,
    onCancel: () => {
      if (TOKEN.length === 0) {
        notifySignInNeeded();
      }
    },
  });
}

/** @param {{ fromUserSave?: boolean }} [options] */
function requestTokenIfNeeded({ fromUserSave = false } = {}) {
  if (isTokenModalOpen()) {
    return;
  }
  if (!uiBridge) {
    pendingPrompt = { fromUserSave: fromUserSave || pendingPrompt?.fromUserSave === true };
    return;
  }
  if (!promptShown && S.ui.modals.length === 0) {
    promptShown = true;
    openTokenModal();
    return;
  }
  if (!promptShown || fromUserSave) {
    promptShown = true;
    notifySignInNeeded('Sign in with GR8R_TOKEN to sync your changes.');
  }
}

/** @type {Promise<void> | null} */
let pushPromise = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let pushT = null;
/** @type {AbortController | null} */
let eventAbort = null;
/** @type {AbortController | null} */
let pullAbort = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let eventRetryT = null;
let retryDelay = 1000;
let eventRev = 0;
/** @type {(() => void) | null} */
let activeTeardown = null;
let syncLifecycle = 0;
/** @type {Set<Promise<unknown>>} */
const backgroundTasks = new Set();

/** @param {Promise<unknown>} promise */
function trackTask(promise) {
  /** @type {{ promise: Promise<void> | null }} */
  const slot = { promise: null };
  const owned = (async () => {
    try {
      await promise;
    } catch (err) {
      setSyncError(`Sync failed. ${errorMessage(err)}`);
    } finally {
      if (slot.promise) {
        backgroundTasks.delete(slot.promise);
      }
    }
  })();
  slot.promise = owned;
  backgroundTasks.add(owned);
}

function clearPushTimer() {
  if (pushT !== null) {
    clearTimeout(pushT);
    pushT = null;
  }
}

function clearEventRetryTimer() {
  if (eventRetryT !== null) {
    clearTimeout(eventRetryT);
    eventRetryT = null;
  }
}

function queuePush() {
  if (!syncOn) {
    return;
  }
  clearPushTimer();
  pushT = setTimeout(() => {
    pushT = null;
    trackTask(push());
  }, 300);
}

/**
 * @param {{ fromUserSave?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
async function loadConfig({ fromUserSave = false } = {}) {
  if (TOKEN.length === 0) {
    const saved = readSavedToken();
    if (saved.length > 0) {
      setToken(saved);
    }
  }
  const sentToken = TOKEN;
  try {
    const r = await fetch(`${BASE}/config`, { headers: auth });
    if (!r.ok) {
      return false;
    }
    /** @type {unknown} */
    const j = await r.json();
    if (!isRecord(j)) {
      return false;
    }
    const token = typeof j.token === 'string' ? j.token : '';
    if (j.authRequired === true && token.length === 0) {
      if (TOKEN !== sentToken) {
        return TOKEN.length > 0;
      }
      if (sentToken.length > 0 && readSavedToken() === sentToken) {
        writeSavedToken('');
      }
      setToken('');
      awaitingManualToken = true;
      requestTokenIfNeeded({ fromUserSave });
      return false;
    }
    if (token.length === 0) {
      return false;
    }
    setToken(token);
    promptShown = false;
    return true;
  } catch {
    return false;
  }
}

/* Authenticated request: pick up the token if we never got one; on a 401,
   the server may have rotated its token, so refresh it once and try again. */
/** @type {Promise<boolean> | null} */
let configPromise = null;

/**
 * @param {{ fromUserSave?: boolean }} [opts]
 * @returns {Promise<boolean>}
 */
function ensureToken(opts) {
  configPromise ??= loadConfig(opts).finally(() => {
    configPromise = null;
  });
  return configPromise;
}

/**
 * @param {string} path
 * @param {{ method?: string; headers?: Record<string, string>; body?: string | Blob; signal?: AbortSignal }} [opts]
 * @param {{ fromUserSave?: boolean }} [meta]
 * @returns {Promise<Response | null>}
 */
async function authedFetch(path, opts = {}, { fromUserSave = false } = {}) {
  const signal = opts.signal;
  const isAborted = () => signal?.aborted === true;
  if (isAborted()) {
    return null;
  }
  if (TOKEN.length === 0 && !(await ensureToken({ fromUserSave }))) {
    return null;
  }
  if (isAborted()) {
    return null;
  }
  const buildInit = () => ({ ...opts, headers: { ...auth, ...opts.headers } });
  let r = await fetch(`${BASE}${path}`, buildInit());
  if (r.status === 401 && !isAborted() && (await ensureToken({ fromUserSave })) && !isAborted()) {
    r = await fetch(`${BASE}${path}`, buildInit());
  }
  return r;
}

/** @param {string} message */
function setSyncError(message) {
  if (S.ui.syncError === message) {
    return;
  }
  S.ui.syncError = message;
  renderUi();
}

/**
 * @param {unknown} raw
 * @returns {WorkspaceDelta[]}
 */
function parseSyncDeltas(raw) {
  if (!Array.isArray(raw) || !raw.every(isWorkspaceDelta)) {
    throw new Error('Invalid workspace response.');
  }
  return raw;
}

/**
 * @param {Record<string, unknown>} j
 * @param {boolean} conflict
 * @returns {SyncResponse}
 */
function buildSyncResponse(j, conflict) {
  if (typeof j.rev !== 'number' || !Number.isSafeInteger(j.rev)) {
    throw new Error('Invalid workspace response.');
  }
  /** @type {SyncResponse} */
  const resp = { rev: j.rev };
  if (conflict) {
    resp.conflict = true;
  }
  if ('state' in j && j.state !== undefined) {
    if (j.state !== null && !isWorkspaceState(j.state)) {
      throw new Error('Invalid workspace response.');
    }
    resp.state = j.state;
  }
  if (Array.isArray(j.droppedFiles)) {
    resp.droppedFiles = j.droppedFiles.filter(/** @returns {v is string} */ v => typeof v === 'string');
  }
  if ('deltas' in j && j.deltas !== undefined) {
    resp.deltas = parseSyncDeltas(j.deltas);
  }
  if (j.merged === true) {
    resp.merged = true;
  }
  if (j.noop === true) {
    resp.noop = true;
  }
  if (typeof j.since === 'number') {
    resp.since = j.since;
  }
  if (typeof j.error === 'string') {
    resp.error = j.error;
  }
  return resp;
}

/**
 * @param {Record<string, unknown> | null} j
 * @param {number} status
 * @returns {Error}
 */
function syncHttpError(j, status) {
  const detail = j && typeof j.error === 'string' && j.error.length > 0 ? `: ${j.error}` : '';
  return new Error(`HTTP ${status}${detail}`);
}

/**
 * @param {Response} r
 * @param {boolean} isWrite
 * @param {() => boolean} isStale
 * @returns {Promise<SyncResponse>}
 */
async function decodeSyncResponse(r, isWrite, isStale) {
  if (isStale()) {
    throw new Error('Sync session disposed.');
  }
  if (r.status === 401) {
    warnAuth();
  }
  /** @type {unknown} */
  const raw = await r.json().catch(() => null);
  if (isStale()) {
    throw new Error('Sync session disposed.');
  }
  const j = isRecord(raw) ? raw : null;
  if (isWrite && r.status === 409 && j && 'state' in j && j.state !== undefined) {
    return buildSyncResponse(j, true);
  }
  if (!r.ok) {
    throw syncHttpError(j, r.status);
  }
  if (!j) {
    throw new Error('Invalid workspace response.');
  }
  const resp = buildSyncResponse(j, false);
  authWarned = false;
  return resp;
}

/**
 * @param {string} path
 * @param {{ method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }} [opts]
 * @param {number} [lifecycle]
 * @returns {Promise<SyncResponse>}
 */
async function syncRequest(path, opts, lifecycle = syncLifecycle) {
  const signal = opts?.signal;
  const isStale = () => signal?.aborted === true || lifecycle !== syncLifecycle;
  const r = await authedFetch(path, opts, { fromUserSave: opts?.method !== undefined });
  if (!r) {
    throw new Error(awaitingManualToken ? 'Sign in to sync.' : 'Cannot reach the workspace.');
  }
  return decodeSyncResponse(r, opts?.method !== undefined, isStale);
}

/** @returns {Promise<void>} */
function push() {
  clearPushTimer();
  pushPromise ??= pushPending()
    .catch(
      /** @param {unknown} err */ err => {
        // Do not adopt remote data over an unacknowledged local snapshot.
        setSyncError(`Your changes are waiting to upload. ${errorMessage(err)}`);
      },
    )
    .finally(() => {
      pushPromise = null;
      if (!getPendingSave() && (pullPromise !== null || S.ui.syncError.length > 0 || eventRev > getRev())) {
        refreshAfterPush = true;
        trackTask(pull());
      }
    });
  return pushPromise;
}

/**
 * @param {SyncResponse} j
 * @param {WorkspaceState | null} base
 * @returns {'continue' | 'return'}
 */
function handlePushConflict(j, base) {
  if (!j.state) {
    /* The server lost its data: fall back to full /sync at rev 0 to re-seed it. */
    if (!base && getRev() === 0) {
      throw new Error('The server could not initialize the workspace.');
    }
    clearSyncedBase();
    return 'continue';
  }
  const acked = base ?? getEditBase();
  if (acked) {
    rebasePendingSave(j.rev, j.state, acked);
    renderUi();
    return 'continue';
  }
  adopt(j.rev, j.state);
  uiBridge?.toast('Loaded a newer version from your other device', { kind: 'info' });
  return 'return';
}

/**
 * @param {SyncResponse} j
 * @param {WorkspaceState} base
 * @param {WorkspaceState} blob
 * @returns {Promise<void>}
 */
async function handlePushDeltas(j, base, blob) {
  const nextServerState = applyDeltas(base, j.deltas);
  if (nextServerState) {
    rebasePendingSave(j.rev, nextServerState, blob);
    renderUi();
    return;
  }
  let full;
  try {
    full = await syncRequest('/state?lite=1');
  } catch (err) {
    if (getPendingSave() === blob) {
      adoptSyncedState(j.rev, blob);
    } else {
      rebasePendingSave(j.rev, blob, blob);
      renderUi();
    }
    forceFullPull = true;
    setSyncError(`Cannot refresh the workspace. ${errorMessage(err)}`);
    return;
  }
  if (full.state) {
    if (getPendingSave() === blob) {
      adopt(full.rev, full.state);
    } else {
      rebasePendingSave(full.rev, full.state, blob);
      renderUi();
    }
  } else {
    clearSyncedBase();
  }
}

/**
 * @param {SyncResponse} j
 * @param {WorkspaceState | null} base
 * @param {WorkspaceState} blob
 * @returns {Promise<void>}
 */
async function applyPushResult(j, base, blob) {
  if (j.droppedFiles && j.droppedFiles.length > 0) {
    uiBridge?.toast(`Skipped expired attachment upload (${j.droppedFiles.join(', ')}) — please re-attach`);
  }
  if (j.deltas && base) {
    await handlePushDeltas(j, base, blob);
  } else if (j.merged === true && j.state) {
    if (getPendingSave() === blob) {
      adopt(j.rev, j.state);
    } else {
      rebasePendingSave(j.rev, j.state, blob);
      renderUi();
    }
  } else {
    stampRev(j.rev, blob);
  }
}

/** @returns {Promise<void>} */
async function pushPending() {
  for (;;) {
    const blob = getPendingSave();
    if (!blob) {
      return;
    }
    const base = getSyncedBase();
    const patch = base ? diffWorkspacePatch(base, blob) : null;
    if (patch && isWorkspacePatchEmpty(patch)) {
      stampRev(getRev(), blob);
      continue;
    }
    const { data, prefs, views, collapsed } = blob;
    const j = await syncRequest(base ? '/workspace?lite=1' : '/sync', {
      method: base ? 'PATCH' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseRev: getRev(), ...(base ? { patch } : { state: { data, prefs, views, collapsed } }) }),
    });
    if (j.conflict === true) {
      if (handlePushConflict(j, base) === 'return') {
        return;
      }
      continue;
    }
    await applyPushResult(j, base, blob);
  }
}

/** @type {Promise<boolean> | null} */
let pullPromise = null;
let refreshAfterPush = false;
let initialPull = true;
let forceFullPull = false;
const shouldIncrementalPull = () => !initialPull && !forceFullPull;

/** @param {number} [lifecycle] @returns {Promise<boolean>} */
function pull(lifecycle = syncLifecycle) {
  if (!pullPromise) {
    const ctrl = new AbortController();
    pullAbort = ctrl;
    const run = refreshWorkspace(lifecycle, ctrl).finally(() => {
      if (pullAbort === ctrl) {
        pullAbort = null;
      }
      if (pullPromise === run) {
        pullPromise = null;
      }
    });
    pullPromise = run;
  }
  return pullPromise;
}

/** @param {number} lifecycle @param {AbortController} ctrl @returns {Promise<boolean>} */
async function refreshWorkspace(lifecycle, ctrl) {
  const isStale = () => ctrl.signal.aborted || lifecycle !== syncLifecycle;
  // An upload can finish while a read of the previous revision is in flight.
  // Keep the shared promise pending until we have read after that upload.
  if (isStale()) {
    return false;
  }
  let ok;
  do {
    ok = await pullOnce(lifecycle, ctrl.signal);
    if (isStale()) {
      return false;
    }
  } while (refreshAfterPush && !getPendingSave());
  if (ok) {
    setSyncError('');
  }
  return ok;
}

function applyInitialHashIfPresent() {
  if (readLocationHashFrom(globalThis).length === 0) {
    return;
  }
  if (!uiBridge) {
    pendingInitialHash = true;
    return;
  }
  const parsed = uiBridge.applyHashRoute({ initial: true });
  if (parsed.unresolved !== true) {
    uiBridge.syncHashToState(true);
  }
}

function finishInitialRoute() {
  S.ui.loading = false;
  if (S.ui.pendingHash === true) {
    S.ui.pendingHash = false;
    S.ui.syncError = '';
  }
  applyInitialHashIfPresent();
}

/**
 * @param {number} since
 * @param {() => boolean} stale
 * @param {AbortSignal} signal
 * @param {number} lifecycle
 * @returns {Promise<'applied' | 'stale' | 'full'>}
 */
async function tryIncrementalPull(since, stale, signal, lifecycle) {
  const j = await syncRequest(`/changes?since=${since}`, { signal }, lifecycle);
  if (stale()) {
    return 'stale';
  }
  if (j.noop === true) {
    return 'applied';
  }
  if (j.deltas && j.since === since && getSyncedBase() && adoptDeltas(j.rev, j.deltas)) {
    renderUi();
    return 'applied';
  }
  return 'full';
}

/** @param {SyncResponse} j */
function applyPulledState(j) {
  initialPull = false;
  forceFullPull = false;
  if (j.state) {
    adopt(j.rev, j.state);
  } else {
    adoptSyncedState(0, null);
    finishInitialRoute();
    renderUi();
  }
}

/** @param {number} lifecycle @param {AbortSignal} signal @returns {Promise<boolean>} */
async function pullOnce(lifecycle, signal) {
  const isDisposed = () => signal.aborted || lifecycle !== syncLifecycle;
  if (!syncOn || isDisposed()) {
    return false;
  }
  try {
    if (pushPromise || getPendingSave() !== null) {
      await push();
      if (isDisposed() || getPendingSave()) {
        return false;
      }
    }
    refreshAfterPush = false;
    const since = getRev();
    const stale = () => isDisposed() || getPendingSave() !== null || pushPromise !== null || getRev() !== since;
    if (shouldIncrementalPull()) {
      const result = await tryIncrementalPull(since, stale, signal, lifecycle);
      if (result !== 'full') {
        return result === 'applied';
      }
    }
    if (isDisposed()) {
      return false;
    }
    const j = await syncRequest('/state?lite=1', { signal }, lifecycle);
    if (stale()) {
      return false;
    }
    applyPulledState(j);
    return true;
  } catch (err) {
    if (!isDisposed()) {
      setSyncError(`Cannot refresh the workspace. ${errorMessage(err)}`);
    }
    return false;
  } finally {
    if (!isDisposed() && S.ui.loading) {
      S.ui.loading = false;
      applyInitialHashIfPresent();
      renderUi();
    }
  }
}

/**
 * @param {number} rev
 * @param {WorkspaceState} state
 */
function adopt(rev, state) {
  adoptSyncedState(rev, state);
  S.ui.loading = false;
  if (!initialAdoptDone) {
    initialAdoptDone = true;
    finishInitialRoute();
  }
  renderUi();
}

/**
 * @param {string} block
 * @returns {Promise<void>}
 */
async function handleEventBlock(block) {
  const dataLine = block.split('\n').find(l => l.startsWith('data:'));
  if (dataLine === undefined) {
    return;
  }
  try {
    /** @type {unknown} */
    const j = JSON.parse(dataLine.slice(5).trim());
    if (isRecord(j) && typeof j.rev === 'number' && j.rev > getRev()) {
      eventRev = j.rev;
      if (pullPromise) {
        await pullPromise;
      }
      if (eventRev > getRev()) {
        await pull();
      }
    }
  } catch {
    /* ignore malformed event payload */
  }
}

/**
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader
 * @returns {Promise<void>}
 */
async function consumeEventStream(reader) {
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    buf += dec.decode(value, { stream: true }).replace(/\r/g, '');
    for (;;) {
      const sep = buf.indexOf('\n\n');
      if (sep === -1) {
        break;
      }
      const block = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      await handleEventBlock(block);
    }
  }
}

/**
 * @param {number} [lifecycle]
 * @returns {Promise<void>}
 */
async function connectEvents(lifecycle = syncLifecycle) {
  if (!syncOn || eventAbort) {
    return;
  }
  clearEventRetryTimer();
  const ctrl = new AbortController();
  eventAbort = ctrl;
  try {
    const r = await authedFetch('/events', {
      headers: { accept: 'text/event-stream' },
      signal: ctrl.signal,
    });
    if (!r || !r.ok || !r.body) {
      if (r?.status === 401) {
        warnAuth();
      }
      return;
    }
    authWarned = false;
    retryDelay = 1000;
    await consumeEventStream(r.body.getReader());
  } catch {
    /* stream closed or offline: reconnect with bounded backoff */
  } finally {
    if (eventAbort === ctrl) {
      eventAbort = null;
      if (!awaitingManualToken && lifecycle === syncLifecycle) {
        const wait = retryDelay;
        retryDelay = Math.min(5000, retryDelay * 2);
        eventRetryT = setTimeout(() => {
          eventRetryT = null;
          if (lifecycle === syncLifecycle) {
            trackTask(connectEvents(lifecycle));
          }
        }, wait);
      }
    }
  }
}

/** @param {number} [lifecycle] @returns {Promise<void>} */
function reconnectEvents(lifecycle = syncLifecycle) {
  const ctrl = eventAbort;
  if (ctrl) {
    eventAbort = null;
    ctrl.abort();
  }
  clearEventRetryTimer();
  return connectEvents(lifecycle);
}

/** @type {Promise<boolean> | null} */
let retryPromise = null;

/** @returns {Promise<boolean>} */
export function syncNow() {
  retryPromise ??= retrySync().finally(() => {
    retryPromise = null;
  });
  return retryPromise;
}

/** @returns {Promise<boolean>} */
async function retrySync() {
  if (!syncOn) {
    return false;
  }
  // A pull started before an edit can finish stale even when its upload succeeds.
  if (pushPromise || pullPromise) {
    await Promise.allSettled([pushPromise, pullPromise]);
  }
  if (awaitingManualToken || authWarned) {
    promptShown = false;
  }
  const ok = await pull();
  if (!ok && (awaitingManualToken || authWarned)) {
    openTokenModal();
  }
  return ok && !getPendingSave();
}

/**
 * @param {unknown} event
 * @returns {{ key: string | null; newValue: string | null }}
 */
function readStorageEvent(event) {
  if (!isRecord(event)) {
    return { key: null, newValue: null };
  }
  return {
    key: typeof event.key === 'string' ? event.key : null,
    newValue: typeof event.newValue === 'string' ? event.newValue : null,
  };
}

/** @returns {() => void} */
export function initSync() {
  if (!syncOn) {
    return () => undefined;
  }
  activeTeardown?.();
  const lifecycle = ++syncLifecycle;
  let disposed = false;
  setOnSave(queuePush);
  trackTask(pull());
  trackTask(connectEvents(lifecycle));
  const pullInterval = setInterval(() => {
    if (!disposed) {
      trackTask(pull());
    }
  }, 30000);
  const onOnline = () => {
    if (disposed) {
      return;
    }
    trackTask(pull());
    trackTask(reconnectEvents(lifecycle));
  };
  /** @param {unknown} e */
  const onStorage = e => {
    if (disposed) {
      return;
    }
    const { key, newValue } = readStorageEvent(e);
    if (key === TOKEN_KEY) {
      setToken(newValue ?? '');
      if (TOKEN.length > 0) {
        authWarned = false;
        promptShown = false;
        trackTask(reconnectEvents(lifecycle));
      }
    }
    trackTask(pull());
  };
  const doc = readDocument(globalThis);
  const onVisibility = () => {
    if (!disposed && doc?.hidden !== true) {
      trackTask(pull());
      trackTask(reconnectEvents(lifecycle));
    }
  };
  const target = readEventTarget(globalThis);
  target?.addEventListener?.('online', onOnline);
  target?.addEventListener?.('storage', onStorage);
  doc?.addEventListener?.('visibilitychange', onVisibility);
  const teardown = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    syncLifecycle++;
    clearPushTimer();
    clearInterval(pullInterval);
    clearEventRetryTimer();
    const ctrl = eventAbort;
    eventAbort = null;
    ctrl?.abort();
    const pCtrl = pullAbort;
    pullAbort = null;
    pullPromise = null;
    pCtrl?.abort();
    target?.removeEventListener?.('online', onOnline);
    target?.removeEventListener?.('storage', onStorage);
    doc?.removeEventListener?.('visibilitychange', onVisibility);
    if (activeTeardown === teardown) {
      activeTeardown = null;
      setOnSave(null);
    }
  };
  activeTeardown = teardown;
  return teardown;
}

/** @returns {Promise<boolean>} */
export async function markAllInboxReadRemote() {
  if (!syncOn) {
    return false;
  }
  try {
    if (getPendingSave() !== null) {
      await push();
      if (getPendingSave() !== null) {
        return false;
      }
    }
    const r = await authedFetch('/inbox/read-all', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (!r || !r.ok) {
      if (r?.status === 401) {
        warnAuth();
      }
      return false;
    }
    await pull();
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {unknown[]} rawRows
 * @param {ReadonlyArray<string>} stripKeys
 * @returns {Array<Record<string, unknown>>}
 */
function sanitizeFeedRows(rawRows, stripKeys) {
  /** @type {Array<Record<string, unknown>>} */
  const out = [];
  for (const row of rawRows) {
    if (!isRecord(row)) {
      continue;
    }
    /** @type {Record<string, unknown>} */
    const copy = { ...row };
    for (const k of stripKeys) {
      delete copy[k];
    }
    if (typeof copy.agent !== 'string' || copy.agent.length === 0) {
      delete copy.agent;
    }
    out.push(copy);
  }
  return out;
}

/**
 * @param {'activity' | 'notifs'} kind
 * @param {Record<string, unknown>} j
 * @returns {boolean}
 */
function applyFeedResponse(kind, j) {
  const rev = typeof j.rev === 'number' ? j.rev : undefined;
  const total = typeof j.total === 'number' ? j.total : undefined;
  if (kind === 'notifs') {
    const rawRows = Array.isArray(j.notifications) ? j.notifications : [];
    const rows = sanitizeFeedRows(rawRows, ['byName', 'taskKey', 'taskTitle', 'taskStatus', 'projectKey', 'projectName']);
    const unreadCount = typeof j.unreadCount === 'number' ? j.unreadCount : undefined;
    return appendFeedPage('notifs', rows, { notifTotal: total ?? S.data.notifTotal, unreadInboxCount: unreadCount ?? S.data.unreadInboxCount }, rev);
  }
  const rawRows = Array.isArray(j.activity) ? j.activity : [];
  const rows = sanitizeFeedRows(rawRows, ['byName', 'taskKey', 'taskTitle', 'projectKey', 'projectName']);
  return appendFeedPage('activity', rows, { activityTotal: total ?? S.data.activityTotal }, rev);
}

/** @param {string} message @returns {Promise<void>} */
async function showLoadMoreInfo(message) {
  await uiBridgeReady;
  uiBridge?.toast(message, { kind: 'info', ms: 3200 });
}

/** @param {string} message @returns {Promise<void>} */
async function showLoadMoreError(message) {
  await uiBridgeReady;
  uiBridge?.toast(message, { kind: 'err', ...(awaitingManualToken ? { action: 'Sign in', onAction: openTokenModal } : {}) });
}

/** @param {'activity' | 'notifs'} kind @returns {Promise<Response | null>} */
async function requestFeedPage(kind) {
  const rows = getSyncedBase()?.data[kind] ?? S.data[kind];
  const path = kind === 'notifs' ? `/inbox?offset=${rows.length}&limit=200` : `/activity?offset=${rows.length}&limit=200`;
  const r = await authedFetch(path);
  if (!r) {
    await showLoadMoreError(awaitingManualToken ? 'Sign in to sync to load older items.' : 'Could not load older items. Check your connection and try again.');
    return null;
  }
  if (r.status === 401) {
    warnAuth();
    return null;
  }
  if (!r.ok) {
    await showLoadMoreError(`Could not load older items (HTTP ${r.status}).`);
    return null;
  }
  return r;
}

/** @param {'activity' | 'notifs'} kind @param {number} before @returns {Promise<void>} */
async function announceLoadedFeed(kind, before) {
  const added = S.data[kind].length - before;
  if (hasActiveFeedFilter(kind)) {
    await showLoadMoreInfo(
      added > 0 ? `Loaded ${added} older item${added === 1 ? '' : 's'}; active filters may hide some.` : 'No new older items matched this page.',
    );
  } else if (added === 0) {
    await showLoadMoreInfo('No older items remain on this page.');
  }
}

/** @type {Set<'activity' | 'notifs'>} */
const loadingFeeds = new Set();

/**
 * @param {'activity' | 'notifs'} kind
 * @returns {Promise<boolean>}
 */
export async function loadMoreFeed(kind) {
  if (!syncOn) {
    return false;
  }
  if (loadingFeeds.has(kind)) {
    return false;
  }
  loadingFeeds.add(kind);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await requestFeedPage(kind);
      if (!r) {
        return false;
      }
      /** @type {unknown} */
      const raw = await r.json();
      if (!isRecord(raw)) {
        await showLoadMoreError('Could not load older items. The server returned an invalid response.');
        return false;
      }
      const before = S.data[kind].length;
      if (!applyFeedResponse(kind, raw)) {
        if (typeof raw.rev === 'number' && raw.rev > getRev()) {
          await pull();
        }
        continue;
      }
      renderUi();
      await announceLoadedFeed(kind, before);
      return true;
    }
    await showLoadMoreError('Could not load older items. Try again.');
    return false;
  } catch {
    await showLoadMoreError('Could not load older items. Check your connection and try again.');
    return false;
  } finally {
    loadingFeeds.delete(kind);
  }
}
