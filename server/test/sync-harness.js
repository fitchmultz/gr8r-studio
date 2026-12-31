import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { hydrate, S, setOnPersistError, setOnSave } from '../../src/core/store.js';

/**
 * @typedef {{
 *   storage?: Record<string, string>;
 *   customStorage?: Storage;
 *   location?: { hash: string; reload?: () => void };
 *   onCreateElement?: () => Record<string, unknown>;
 *   hostListeners?: boolean;
 * }} BrowserEnvOptions
 */

/** @param {string | URL | Request} input @returns {string} */
export function requestUrl(input) {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

/** @param {object} target @param {string} key @param {unknown} value @returns {void} */
function setProp(target, key, value) {
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
}

/** @param {object} target @param {string} key @param {PropertyDescriptor | undefined} desc @returns {void} */
function restoreProp(target, key, desc) {
  if (desc) {
    Object.defineProperty(target, key, desc);
  } else {
    Reflect.deleteProperty(target, key);
  }
}

/**
 * Define a property for the duration of a test and restore its prior descriptor on teardown.
 * @param {import('node:test').TestContext} t
 * @param {object} target
 * @param {string} key
 * @param {unknown} value
 * @returns {void}
 */
export function patchProp(t, target, key, value) {
  const prev = Object.getOwnPropertyDescriptor(target, key);
  setProp(target, key, value);
  t.after(() => {
    restoreProp(target, key, prev);
  });
}

/** @returns {Promise<void>} */
export function flushImmediate() {
  return new Promise(resolve => {
    setImmediate(resolve);
  });
}

async function loadBrowserModules() {
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  setProp(globalThis, 'document', { querySelectorAll: () => [] });
  // Supply Vite's build-time inputs and skip DOM rendering while keeping real
  // action, store, mutation, cache, and sync modules connected in-process.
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
  try {
    const { A, IN } = await import('../../src/actions/actions.js');
    const workspaceDataUrl = new URL('../../src/actions/workspace-data.js', import.meta.url).href;
    await import(workspaceDataUrl);
    const { renderShell } = await import('../../src/shell/layout.js');
    const syncEngine = await import('../../src/core/sync/engine.js');
    const { loadMoreFeed } = await import('../../src/core/sync/feed.js');
    const { createSyncAuth, syncAuth } = await import('../../src/core/sync/auth.js');
    const { workspaceHeaders } = await import('../../src/features/workspace-api.js');
    const { hasActiveFeedFilter } = await import('../../src/features/needs-inbox.js');
    const { groupTasks } = await import('../../src/shell/view-engine.js');
    const { clearReadFailure, closeCache, readCache, writeCache } = await import('../../src/core/idb.js');
    const { mutate, toast } = await import('../../src/ui/toast.js');
    const { closeModal, openModal } = await import('../../src/overlays/modals.js');
    const { applyHashRoute, renderSync, syncHashToState } = await import('../../src/shell/render.js');
    syncEngine.registerSyncUi({ openModal, render: renderSync, applyHashRoute, syncHashToState, toast });
    return {
      A,
      IN,
      renderShell,
      createSyncSession: syncEngine.createSyncSession,
      initSync: syncEngine.initSync,
      markAllInboxReadRemote: syncEngine.markAllInboxReadRemote,
      uploadBlobToServer: syncEngine.uploadBlobToServer,
      loadMoreFeed,
      createSyncAuth,
      syncAuth,
      workspaceHeaders,
      hasActiveFeedFilter,
      groupTasks,
      clearReadFailure,
      closeCache,
      readCache,
      writeCache,
      mutate,
      toast,
      closeModal,
      openModal,
    };
  } finally {
    hooks.deregister();
    restoreProp(globalThis, 'document', prevDocument);
  }
}

const loaded = await loadBrowserModules();
export const {
  A,
  IN,
  renderShell,
  createSyncSession,
  initSync,
  markAllInboxReadRemote,
  uploadBlobToServer,
  loadMoreFeed,
  createSyncAuth,
  workspaceHeaders,
  hasActiveFeedFilter,
  groupTasks,
  closeCache,
  readCache,
  writeCache,
  mutate,
  toast,
  closeModal,
  openModal,
} = loaded;

/**
 * Install per-test lexical browser globals (document, toasts, location, localStorage, and optional event targets)
 * and register deterministic teardown for store/cache/UI state.
 * @param {import('node:test').TestContext} t
 * @param {BrowserEnvOptions} [opts]
 * @returns {{
 *   messages: string[];
 *   lastMessage: () => string;
 *   storageData: Map<string, string>;
 *   winTarget: EventTarget;
 *   docTarget: EventTarget;
 * }}
 */
export function setupBrowserEnv(t, opts = {}) {
  /** @type {string[]} */
  const messages = [];
  const winTarget = new EventTarget();
  const docTarget = new EventTarget();
  const storageData = new Map(Object.entries(opts.storage ?? { 'gr8r.token': 'test-token' }));
  /** @type {Storage} */
  const storage = opts.customStorage ?? {
    get length() {
      return storageData.size;
    },
    clear() {
      storageData.clear();
    },
    getItem: key => storageData.get(key) ?? null,
    key: index => [...storageData.keys()][index] ?? null,
    removeItem(key) {
      storageData.delete(key);
    },
    setItem(key, value) {
      storageData.set(key, value);
    },
  };
  const doc = {
    hidden: false,
    querySelectorAll: () => [],
    querySelector: () => ({
      appendChild: (/** @type {{ innerHTML?: string }} */ el) => {
        messages.push(el.innerHTML ?? '');
      },
    }),
    createElement: () =>
      opts.onCreateElement?.() ?? {
        setAttribute() {},
        querySelector: () => ({}),
        classList: { add() {} },
        remove() {},
        addEventListener() {},
        contains: () => false,
      },
    ...(opts.hostListeners === true
      ? {
          addEventListener: docTarget.addEventListener.bind(docTarget),
          removeEventListener: docTarget.removeEventListener.bind(docTarget),
        }
      : {}),
  };

  t.mock.getter(globalThis, 'localStorage', () => storage);
  patchProp(t, globalThis, 'document', doc);
  patchProp(t, globalThis, 'location', opts.location ?? { hash: '' });
  if (opts.hostListeners === true) {
    patchProp(t, globalThis, 'addEventListener', winTarget.addEventListener.bind(winTarget));
    patchProp(t, globalThis, 'removeEventListener', winTarget.removeEventListener.bind(winTarget));
  }

  t.after(() => {
    setOnSave(null);
    setOnPersistError(null);
    closeCache();
    loaded.clearReadFailure();
    loaded.syncAuth.clearWarning();
    loaded.syncAuth.resetPrompt();
    hydrate(null);
    S.views = {};
    Object.assign(S.ui, {
      syncError: '',
      persistError: '',
      retryingSync: false,
      loading: false,
      collapsed: false,
      modals: [],
      confirmText: '',
      route: 'home',
      inboxCat: 'all',
      inboxUnread: false,
    });
    delete S.ui['actFilter'];
    delete S.ui['actAgent'];
    delete S.ui['actProject'];
  });

  return {
    messages,
    lastMessage() {
      const msg = messages.at(-1);
      assert.ok(typeof msg === 'string');
      return msg;
    },
    storageData,
    winTarget,
    docTarget,
  };
}
