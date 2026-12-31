import { discardResponse, isWireRecord, readJson } from './wire.js';

export const TOKEN_KEY = 'gr8r.token';
export const workspaceApi = import.meta.env.VITE_SYNC_URL ?? '';

/**
 * @typedef {(typeof import('../../overlays/modals.js'))['openModal']} OpenModal
 * @typedef {(typeof import('../../ui/toast.js'))['toast']} Toast
 * @typedef {{ signal: AbortSignal; ui: () => Promise<{ openModal: OpenModal; toast: Toast } | null>;
 *   modalOpen: () => boolean; modalIdle: () => boolean; onConnected: () => void }} AuthUi
 * @typedef {{ method?: string; headers?: Record<string, string>; body?: string | Blob; signal?: AbortSignal }} FetchOptions
 * @typedef {{ abort: AbortController; promise: Promise<string>; users: number }} ConfigRequest
 */

/** @returns {string} */
function readSavedToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

/** @param {string} token */
function writeSavedToken(token) {
  try {
    if (token.length > 0) {
      localStorage.setItem(TOKEN_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    /* Storage may be unavailable in private browsing. */
  }
}

/** @param {string} base */
export function createSyncAuth(base) {
  const saved = readSavedToken();
  const state = {
    saved,
    token: saved,
    verified: false,
    awaitingToken: false,
    warned: false,
    promptShown: false,
    lastAttempt: '',
    /** @type {AuthUi | null} */
    ui: null,
    /** @type {ConfigRequest | null} */
    config: null,
  };

  /** @param {string} candidate @param {boolean} verified */
  function setToken(candidate, verified) {
    state.token = candidate;
    state.verified = verified;
    if (candidate.length > 0) {
      state.awaitingToken = false;
      state.warned = false;
      state.promptShown = false;
    }
  }

  /** @param {string} candidate */
  function updateSavedToken(candidate) {
    if (state.saved === candidate) {
      return;
    }
    state.saved = candidate;
    state.config?.abort.abort();
    state.config = null;
    setToken(candidate, false);
  }

  /** @param {unknown} raw @param {AuthUi} binding @returns {Promise<true | string>} */
  async function submitToken(raw, binding) {
    const candidate = typeof raw === 'string' ? raw.trim() : '';
    if (candidate.length === 0) {
      return 'Enter your workspace access token.';
    }
    try {
      binding.signal.throwIfAborted();
      state.lastAttempt = candidate;
      const r = await fetch(`${base}/auth`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: candidate }),
        signal: binding.signal,
      });
      await discardResponse(r);
      binding.signal.throwIfAborted();
      if (!r.ok) {
        return 'Access token rejected by server.';
      }
      state.lastAttempt = '';
      writeSavedToken(candidate);
      updateSavedToken(readSavedToken());
      setToken(candidate, true);
      const ui = await binding.ui();
      binding.signal.throwIfAborted();
      ui?.toast('Connected to workspace sync');
      binding.onConnected();
      return true;
    } catch {
      return binding.signal.aborted ? 'Sync is no longer running.' : 'Could not reach server to verify token.';
    }
  }

  async function openTokenModal() {
    const binding = state.ui;
    if (!binding || binding.signal.aborted || binding.modalOpen()) {
      return;
    }
    const ui = await binding.ui();
    if (!ui || state.ui !== binding || binding.modalOpen()) {
      return;
    }
    ui.openModal({
      id: 'sync-auth',
      type: 'prompt',
      title: 'Sign in to workspace sync',
      sub: 'This route requires your GR8R_TOKEN access token.',
      label: 'Access token',
      inputType: 'password',
      value: state.lastAttempt,
      autocomplete: 'current-password',
      ok: 'Connect',
      run: (/** @type {unknown} */ raw) => submitToken(raw, binding),
      onCancel: async () => {
        if (state.token.length === 0 && !binding.signal.aborted) {
          await notifySignInNeeded(binding, 'Sync is paused until you sign in.');
        }
      },
    });
  }

  /** @param {AuthUi} binding @param {string} message */
  async function notifySignInNeeded(binding, message) {
    const ui = await binding.ui();
    if (!binding.signal.aborted && !binding.modalOpen()) {
      ui?.toast(message, { kind: 'info', action: 'Sign in', onAction: openTokenModal, ms: 10000 });
    }
  }

  /** @param {boolean} fromUserSave */
  async function requestToken(fromUserSave) {
    const binding = state.ui;
    if (!binding) {
      return;
    }
    await binding.ui();
    if (!state.awaitingToken || binding.signal.aborted || binding.modalOpen()) {
      return;
    }
    if (!state.promptShown && binding.modalIdle()) {
      state.promptShown = true;
      await openTokenModal();
    } else if (!state.promptShown || fromUserSave) {
      state.promptShown = true;
      await notifySignInNeeded(binding, 'Sign in with GR8R_TOKEN to sync your changes.');
    }
  }

  async function warnAuth() {
    const binding = state.ui;
    if (!binding) {
      return;
    }
    const ui = await binding.ui();
    if (!state.warned && !binding.signal.aborted && !binding.modalOpen()) {
      state.warned = true;
      ui?.toast("Sync is off. The server rejected this device's token.", { kind: 'err', action: 'Sign in', onAction: openTokenModal });
    }
  }

  /** @param {AbortSignal} signal @returns {Promise<string>} */
  async function loadConfig(signal) {
    const sent = state.token;
    const response = await fetch(`${base}/config`, { headers: sent.length > 0 ? { authorization: `Bearer ${sent}` } : {}, signal });
    if (!response.ok) {
      await discardResponse(response);
      signal.throwIfAborted();
      throw new Error('Cannot connect to the workspace.');
    }
    const body = await readJson(response, 'The workspace returned an invalid config response.');
    signal.throwIfAborted();
    if (!isWireRecord(body)) {
      throw new Error('The workspace returned an invalid config response.');
    }
    const { token, authRequired } = body;
    if (state.token !== sent) {
      return state.token;
    }
    if (typeof token === 'string' && token.length > 0) {
      setToken(token, true);
      return token;
    }
    if (authRequired === true) {
      if (sent.length > 0 && readSavedToken() === sent) {
        writeSavedToken('');
      }
      state.saved = readSavedToken();
      setToken('', false);
      state.awaitingToken = true;
      return '';
    }
    if (sent.length > 0) {
      setToken(sent, true);
    }
    return sent;
  }

  /** @returns {ConfigRequest} */
  function startConfig() {
    const abort = new AbortController();
    const operation = {
      abort,
      users: 0,
      promise: loadConfig(abort.signal).finally(() => {
        if (state.config === operation) {
          state.config = null;
        }
      }),
    };
    return operation;
  }

  /** @param {AbortSignal} [signal] @returns {Promise<string>} */
  async function bootstrap(signal) {
    signal?.throwIfAborted();
    state.config ??= startConfig();
    const config = state.config;
    config.users++;
    /** @type {(() => void) | undefined} */
    let onAbort;
    try {
      if (!signal) {
        return await config.promise;
      }
      /** @type {Promise<never>} */
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(/** @type {unknown} */ (signal.reason));
        signal.addEventListener('abort', onAbort, { once: true });
      });
      return await Promise.race([config.promise, aborted]);
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      config.users--;
      if (config.users === 0 && state.config === config) {
        state.config = null;
        config.abort.abort();
      }
    }
  }

  /** @param {AbortSignal} [signal] @returns {Promise<{ authorization: string }>} */
  async function headers(signal) {
    signal?.throwIfAborted();
    updateSavedToken(readSavedToken());
    const token = state.verified ? state.token : await bootstrap(signal);
    if (token.length === 0) {
      throw new Error('Sign in to sync to read the workspace.');
    }
    return { authorization: `Bearer ${token}` };
  }

  /** @param {FetchOptions} options @returns {RequestInit} */
  const authedOptions = options => ({ ...options, headers: { ...options.headers, authorization: `Bearer ${state.token}` } });

  /** @param {string} path @param {FetchOptions} options @param {boolean} [fromUserSave] @returns {Promise<Response | null>} */
  async function request(path, options, fromUserSave = false) {
    const { signal } = options;
    signal?.throwIfAborted();
    updateSavedToken(readSavedToken());
    if (state.token.length === 0 && (await bootstrap(signal)).length === 0) {
      await requestToken(fromUserSave);
      return null;
    }
    signal?.throwIfAborted();
    const sent = state.token;
    const url = `${base}${path}`;
    let response = await fetch(url, authedOptions(options));
    try {
      signal?.throwIfAborted();
      if (response.status === 401) {
        state.verified = false;
        const replacement = state.token !== sent ? state.token : await bootstrap(signal);
        if (replacement.length > 0) {
          await discardResponse(response);
          signal?.throwIfAborted();
          response = await fetch(url, authedOptions(options));
        } else if (state.awaitingToken) {
          await requestToken(fromUserSave);
        }
        signal?.throwIfAborted();
      }
      return response;
    } catch (error) {
      await discardResponse(response);
      throw error;
    }
  }

  return {
    base,
    headers,
    request,
    updateSavedToken,
    warnAuth,
    openTokenModal,
    needsSignIn: () => state.awaitingToken || state.warned,
    clearWarning: () => {
      state.warned = false;
    },
    resetPrompt: () => {
      state.promptShown = false;
    },
    /** @param {AuthUi} binding */
    bindUi(binding) {
      state.ui = binding;
      state.promptShown = false;
      return () => {
        if (state.ui !== binding) {
          return;
        }
        state.ui = null;
        state.lastAttempt = '';
      };
    },
  };
}

export const syncAuth = createSyncAuth(workspaceApi);
