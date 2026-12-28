/* ---------- optional sync with a self-hosted server (README: Self-hosting) ---------- */
import { diffWorkspacePatch, isWorkspacePatchEmpty } from './domain.js';
import {
  S,
  adoptDeltas,
  applyDeltas,
  adoptSyncedState,
  appendFeedPage,
  clearSyncedBase,
  getEditBase,
  getPendingSave,
  getRev,
  getSyncedBase,
  rebasePendingSave,
  setOnSave,
  stampRev,
} from './store.js';
import { TOKEN_KEY, readSavedToken, workspaceApi, writeSavedToken } from '../features/workspace-api.js';
import { openModal } from '../overlays/modals.js';
import { applyHashRoute, render, syncHashToState } from '../shell/render.js';
import { toast } from '../ui/toast.js';

/* Sync config: VITE_SYNC_URL ('/api' when this server serves the app), unset →
   the app stays standalone. On private loopback / Tailscale Serve routes,
   GET /api/config bootstraps GR8R_TOKEN automatically; on non-Tailscale routes
   it returns { authRequired: true } and prompts once for GR8R_TOKEN, verified
   against POST /api/auth. */
const BASE = workspaceApi;

let TOKEN = readSavedToken();
let auth = TOKEN ? { authorization: 'Bearer ' + TOKEN } : {};
const syncOn = !!BASE;
let authWarned = false;
let promptShown = false;
let awaitingManualToken = false;
let initialAdoptDone = false;

export function isSyncEnabled() {
  return syncOn;
}

export async function uploadBlobToServer(file) {
  if (!syncOn) return null;
  const r = await fetch(BASE + '/blobs', {
    method: 'POST',
    headers: {
      ...auth,
      'content-type': file.type || 'application/octet-stream',
      'x-file-name': encodeURIComponent(file.name || 'attachment.bin'),
    },
    body: file,
  });
  if (r.status === 401) {
    warnAuth();
    throw new Error('Unauthorized upload');
  }
  if (!r.ok) {
    let msg = `Upload failed (HTTP ${r.status})`;
    try {
      const j = await r.json();
      if (j?.error) msg = j.error;
    } catch {
      /* non-json error */
    }
    throw new Error(msg);
  }
  return r.json();
}

const isTokenModalOpen = () => S.ui.modals.some(m => m.id === 'sync-auth');

function setToken(tok) {
  TOKEN = tok || '';
  auth = TOKEN ? { authorization: 'Bearer ' + TOKEN } : {};
  if (TOKEN) awaitingManualToken = false;
}

function notifySignInNeeded(msg = 'Sync is paused until you sign in.') {
  if (isTokenModalOpen()) return;
  toast(msg, { kind: 'info', action: 'Sign in', onAction: openTokenModal, ms: 10000 });
}

const warnAuth = () => {
  if (authWarned || isTokenModalOpen()) return;
  authWarned = true;
  toast("Sync is off — the server rejected this device's token.", {
    kind: 'err',
    action: 'Sign in',
    onAction: openTokenModal,
  });
};

async function submitToken(raw) {
  const candidate = String(raw || '').trim();
  if (!candidate) {
    toast('Enter your workspace access token.', { kind: 'err', action: 'Sign in', onAction: openTokenModal });
    return;
  }
  try {
    const r = await fetch(BASE + '/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: candidate }),
    });
    if (!r.ok) {
      toast('Access token rejected by server.', { kind: 'err', action: 'Try again', onAction: openTokenModal });
      return;
    }
    writeSavedToken(candidate);
    setToken(candidate);
    authWarned = false;
    promptShown = false;
    toast('Connected to workspace sync');
    pull();
    connectEvents();
  } catch {
    toast('Could not reach server to verify token.', { kind: 'err', action: 'Try again', onAction: openTokenModal });
  }
}

function openTokenModal() {
  if (isTokenModalOpen()) return;
  openModal({
    id: 'sync-auth',
    type: 'prompt',
    title: 'Sign in to workspace sync',
    sub: 'This route requires your GR8R_TOKEN access token.',
    label: 'Access token',
    inputType: 'password',
    autocomplete: 'current-password',
    ok: 'Connect',
    run: submitToken,
    onCancel: () => {
      if (!TOKEN) notifySignInNeeded();
    },
  });
}

function requestTokenIfNeeded({ fromUserSave = false } = {}) {
  if (isTokenModalOpen()) return;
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

let pushPromise;
let pushT = 0;
let eventAbort = null;
let eventRetryT = 0;
let retryDelay = 1000;
let eventRev = 0;
let activeTeardown = null;
let syncLifecycle = 0;
const backgroundTasks = new Set();

function trackTask(promise) {
  const owned = promise.catch(err => {
    setSyncError(`Sync failed. ${err instanceof Error ? err.message : String(err)}`);
  });
  backgroundTasks.add(owned);
  owned.finally(() => {
    backgroundTasks.delete(owned);
  });
}

function queuePush() {
  if (!syncOn) return;
  clearTimeout(pushT);
  pushT = setTimeout(push, 300);
}

async function loadConfig({ fromUserSave = false } = {}) {
  if (!TOKEN) {
    const saved = readSavedToken();
    if (saved) setToken(saved);
  }
  const sentToken = TOKEN;
  try {
    const r = await fetch(BASE + '/config', { headers: auth });
    if (!r.ok) return false;
    const j = await r.json();
    if (j.authRequired && !j.token) {
      if (TOKEN !== sentToken) return !!TOKEN;
      if (sentToken && readSavedToken() === sentToken) writeSavedToken('');
      setToken('');
      awaitingManualToken = true;
      requestTokenIfNeeded({ fromUserSave });
      return false;
    }
    const t = j.token;
    if (!t) return false;
    setToken(t);
    promptShown = false;
    return true;
  } catch {
    return false;
  }
}

/* Authenticated request: pick up the token if we never got one; on a 401,
   the server may have rotated its token, so refresh it once and try again. */
let configPromise;
function ensureToken(opts) {
  return (configPromise ??= loadConfig(opts).finally(() => {
    configPromise = null;
  }));
}
async function authedFetch(path, opts = {}, { fromUserSave = false } = {}) {
  if (!TOKEN && !(await ensureToken({ fromUserSave }))) return null;
  let r = await fetch(BASE + path, { ...opts, headers: { ...auth, ...(opts.headers || {}) } });
  if (r.status === 401 && (await ensureToken({ fromUserSave }))) r = await fetch(BASE + path, { ...opts, headers: { ...auth, ...(opts.headers || {}) } });
  return r;
}

function setSyncError(message) {
  if (S.ui.syncError === message) return;
  S.ui.syncError = message;
  render();
}

async function syncRequest(path, opts) {
  const r = await authedFetch(path, opts, { fromUserSave: !!opts });
  if (!r) throw new Error(awaitingManualToken ? 'Sign in to sync.' : 'Cannot reach the workspace.');
  if (r.status === 401) warnAuth();
  const j = await r.json().catch(() => null);
  if (opts && r.status === 409 && j?.state !== undefined) return { ...j, conflict: true };
  if (!r.ok) throw new Error(`HTTP ${r.status}${j?.error ? ': ' + j.error : ''}`);
  if (!Number.isSafeInteger(j?.rev)) throw new Error('Invalid workspace response.');
  authWarned = false;
  return j;
}

function push() {
  clearTimeout(pushT);
  return (pushPromise ??= pushPending()
    .catch(err => {
      // Do not adopt remote data over an unacknowledged local snapshot.
      setSyncError(`Your changes are waiting to upload. ${err.message}`);
    })
    .finally(() => {
      pushPromise = null;
      if (!getPendingSave() && (pullPromise || S.ui.syncError || eventRev > getRev())) {
        refreshAfterPush = true;
        pull();
      }
    }));
}

async function pushPending() {
  while (getPendingSave()) {
    const blob = getPendingSave();
    const base = getSyncedBase();
    const patch = base && diffWorkspacePatch(base, blob);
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
    if (j.conflict) {
      if (!j.state) {
        /* The server lost its data: fall back to full /sync at rev 0 to re-seed it. */
        if (!base && getRev() === 0) throw new Error('The server could not initialize the workspace.');
        clearSyncedBase();
        continue;
      }
      const acked = base ?? getEditBase();
      if (acked) {
        rebasePendingSave(j.rev, j.state, acked);
        render();
        continue;
      }
      adopt(j.rev, j.state);
      toast('Loaded a newer version from your other device', { kind: 'info' });
      return;
    }
    if (j.droppedFiles?.length) {
      toast(`Skipped expired attachment upload (${j.droppedFiles.join(', ')}) — please re-attach`);
    }
    if (j.deltas) {
      rebasePendingSave(j.rev, applyDeltas(base, j.deltas), blob);
      render();
    } else if (j.merged && j.state) {
      if (getPendingSave() === blob) {
        adopt(j.rev, j.state);
      } else {
        rebasePendingSave(j.rev, j.state, blob);
        render();
      }
    } else {
      stampRev(j.rev, blob);
    }
  }
}

let pullPromise;
let refreshAfterPush = false;
let initialPull = true;
function pull() {
  return (pullPromise ??= refreshWorkspace());
}
async function refreshWorkspace() {
  try {
    // An upload can finish while a read of the previous revision is in flight.
    // Keep the shared promise pending until we have read after that upload.
    let ok;
    do {
      ok = await pullOnce();
    } while (refreshAfterPush && !getPendingSave());
    if (ok) setSyncError('');
    return ok;
  } finally {
    pullPromise = null;
  }
}
async function pullOnce() {
  if (!syncOn) return false;
  try {
    if (pushPromise || getPendingSave()) {
      await push();
      if (getPendingSave()) return false;
    }
    refreshAfterPush = false;
    const since = getRev();
    const stale = () => !!getPendingSave() || !!pushPromise || getRev() !== since;
    if (!initialPull) {
      const j = await syncRequest('/changes?since=' + since);
      if (stale()) return false;
      if (j.noop) return true;
      if (j.deltas && j.since === since && getSyncedBase()) {
        adoptDeltas(j.rev, j.deltas);
        render();
        return true;
      }
    }
    const j = await syncRequest('/state?lite=1');
    if (stale()) return false;
    initialPull = false;
    if (j.state) adopt(j.rev, j.state);
    else {
      adoptSyncedState(0, null);
      S.ui.loading = false;
      if (location.hash) {
        const parsed = applyHashRoute({ initial: true });
        if (!parsed.unresolved) syncHashToState(true);
      }
      render();
    }
    return true;
  } catch (err) {
    setSyncError(`Cannot refresh the workspace. ${err.message}`);
    return false;
  } finally {
    if (S.ui.loading) {
      S.ui.loading = false;
      if (location.hash) {
        const parsed = applyHashRoute({ initial: true });
        if (!parsed.unresolved) syncHashToState(true);
      }
      render();
    }
  }
}

function adopt(rev, state) {
  adoptSyncedState(rev, state);
  if (!initialAdoptDone) {
    initialAdoptDone = true;
    if (location.hash) {
      const parsed = applyHashRoute({ initial: true });
      if (!parsed.unresolved) syncHashToState(true);
    }
  }
  S.ui.loading = false;
  render();
}

async function connectEvents(lifecycle = syncLifecycle) {
  if (!syncOn || eventAbort) return;
  clearTimeout(eventRetryT);
  eventRetryT = 0;
  const ctrl = new AbortController();
  eventAbort = ctrl;
  try {
    const r = await authedFetch('/events', {
      headers: { accept: 'text/event-stream' },
      signal: ctrl.signal,
    });
    if (!r || !r.ok || !r.body) {
      if (r?.status === 401) warnAuth();
      return;
    }
    authWarned = false;
    retryDelay = 1000;
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true }).replace(/\r/g, '');
      let sep;
      while ((sep = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const dataLine = block.split('\n').find(l => l.startsWith('data:'));
        if (!dataLine) continue;
        try {
          const j = JSON.parse(dataLine.slice(5).trim());
          if (typeof j.rev === 'number' && j.rev > getRev()) {
            eventRev = j.rev;
            if (pullPromise) await pullPromise;
            if (eventRev > getRev()) await pull();
          }
        } catch {
          /* ignore malformed event payload */
        }
      }
    }
  } catch {
    /* stream closed or offline: reconnect with bounded backoff */
  } finally {
    if (eventAbort === ctrl) {
      eventAbort = null;
      if (!awaitingManualToken && lifecycle === syncLifecycle) {
        const wait = retryDelay;
        retryDelay = Math.min(5000, retryDelay * 2);
        eventRetryT = setTimeout(() => {
          eventRetryT = 0;
          if (lifecycle === syncLifecycle) trackTask(connectEvents(lifecycle));
        }, wait);
      }
    }
  }
}

let retryPromise;
export function syncNow() {
  return (retryPromise ??= retrySync().finally(() => {
    retryPromise = null;
  }));
}

async function retrySync() {
  if (!syncOn) return false;
  // A pull started before an edit can finish stale even when its upload succeeds.
  if (pushPromise || pullPromise) await Promise.allSettled([pushPromise, pullPromise]);
  if (awaitingManualToken || authWarned) promptShown = false;
  const ok = await pull();
  if (!ok && (awaitingManualToken || authWarned)) openTokenModal();
  return ok && !getPendingSave();
}

export function initSync() {
  if (!syncOn) return () => {};
  activeTeardown?.();
  const lifecycle = ++syncLifecycle;
  let disposed = false;
  setOnSave(queuePush);
  trackTask(pull());
  trackTask(connectEvents(lifecycle));
  const pullInterval = setInterval(() => {
    if (!disposed) trackTask(pull());
  }, 30000);
  const onOnline = () => {
    if (disposed) return;
    trackTask(pull());
    trackTask(connectEvents(lifecycle));
  };
  const onStorage = e => {
    if (disposed) return;
    if (e.key === TOKEN_KEY) {
      setToken(e.newValue || '');
      if (TOKEN) {
        authWarned = false;
        promptShown = false;
        trackTask(connectEvents(lifecycle));
      }
    }
    trackTask(pull());
  };
  const onVisibility = () => {
    if (!disposed && !document.hidden) {
      trackTask(pull());
      trackTask(connectEvents(lifecycle));
    }
  };
  globalThis.addEventListener('online', onOnline);
  globalThis.addEventListener('storage', onStorage);
  document.addEventListener('visibilitychange', onVisibility);
  const teardown = () => {
    if (disposed) return;
    disposed = true;
    syncLifecycle++;
    clearTimeout(pushT);
    pushT = 0;
    clearInterval(pullInterval);
    clearTimeout(eventRetryT);
    eventRetryT = 0;
    const ctrl = eventAbort;
    eventAbort = null;
    ctrl?.abort();
    globalThis.removeEventListener?.('online', onOnline);
    globalThis.removeEventListener?.('storage', onStorage);
    document.removeEventListener?.('visibilitychange', onVisibility);
    if (activeTeardown === teardown) {
      activeTeardown = null;
      setOnSave(null);
    }
  };
  activeTeardown = teardown;
  return teardown;
}

export async function markAllInboxReadRemote() {
  if (!syncOn) return false;
  try {
    if (getPendingSave()) await push();
    const r = await authedFetch('/inbox/read-all', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (!r?.ok) return false;
    await pull();
    return true;
  } catch {
    return false;
  }
}

export async function loadMoreFeed(kind) {
  if (!syncOn) return false;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const synced = getSyncedBase()?.data?.[kind] ?? S.data[kind];
      const cur = synced.length;
      const path = kind === 'notifs' ? `/inbox?offset=${cur}&limit=200` : `/activity?offset=${cur}&limit=200`;
      const r = await authedFetch(path);
      if (!r?.ok) return false;
      const j = await r.json();
      let applied = false;
      if (kind === 'notifs') {
        const rows = (j.notifications || []).map(row => {
          const copy = { ...row };
          for (const k of ['byName', 'taskKey', 'taskTitle', 'taskStatus', 'projectKey', 'projectName']) delete copy[k];
          if (!copy.agent) delete copy.agent;
          return copy;
        });
        applied = appendFeedPage(
          'notifs',
          rows,
          { notifTotal: j.total ?? S.data.notifTotal, unreadInboxCount: j.unreadCount ?? S.data.unreadInboxCount },
          j.rev,
        );
      } else {
        const rows = (j.activity || []).map(row => {
          const copy = { ...row };
          for (const k of ['byName', 'taskKey', 'taskTitle', 'projectKey', 'projectName']) delete copy[k];
          if (!copy.agent) delete copy.agent;
          return copy;
        });
        applied = appendFeedPage('activity', rows, { activityTotal: j.total ?? S.data.activityTotal }, j.rev);
      }
      if (!applied) {
        if (typeof j.rev === 'number' && j.rev > getRev()) await pull();
        continue;
      }
      render();
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
