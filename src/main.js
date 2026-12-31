/* =====================================================================
   ENTRY: styles, then every module in dependency order (several register
   global listeners or add handlers to the action table when they load), then boot.
   ===================================================================== */
import './styles/index.css';
import './core/utils.js';
import './core/icons.js';
import './core/constants.js';
import './data/seed.js';
import { S, D, getPendingSave, getSyncedBase, loadCache, setColdWorkspace, setOnPersistError } from './core/store.js';
import './ui/helpers.js';
import './core/theme.js';
import { toast } from './ui/toast.js';
import './ui/select.js';
import { applyHashRoute, go, registerRenderer, render, renderSync, syncHashToState } from './shell/render.js';
import { renderShell } from './shell/layout.js';
import './shell/skeletons.js';
import './shell/view-engine.js';
import './components/task-list.js';
import './pages/home.js';
import './pages/overview.js';
import './pages/my-tasks.js';
import './pages/tasks.js';
import './pages/inbox.js';
import './pages/notifications.js';
import './pages/favorites.js';
import './pages/projects.js';
import './pages/activity.js';
import './pages/search.js';
import './pages/errors.js';
import { projectViewLabel } from './pages/project.js';
import './views/project-overview.js';
import './views/board.js';
import './views/table.js';
import './views/calendar.js';
import { tlAfter } from './views/timeline.js';
import './views/files.js';
import { renderLayer } from './overlays/drawer.js';
import { openModal } from './overlays/modals.js';
import { placePop } from './overlays/popovers.js';
import './overlays/context-menu.js';
import './overlays/palette.js';
import './pages/settings.js';
import { A } from './actions/actions.js';
import './actions/events.js';
import { flushImportNotice } from './actions/workspace-data.js';
import './actions/keyboard.js';
import './actions/drag-drop.js';
import './features/subtasks.js';
import './features/archive.js';
import './actions/subtasks.js';
import './actions/archive.js';
import { initSync, isSyncEnabled, registerSyncUi } from './core/sync/engine.js';
import { registerNeedsInboxRenderer } from './features/needs-inbox.js';

registerRenderer({
  renderShell,
  renderLayer,
  projectViewLabel,
  openModal,
  placePop,
  tlAfter,
});
registerSyncUi({ openModal, render: renderSync, applyHashRoute, syncHashToState, toast });
registerNeedsInboxRenderer(render);

/** @type {(() => void) | null} */
let stopSync = null;

(async function init() {
  await loadCache();
  const cold = isSyncEnabled() && !getSyncedBase() && !getPendingSave();
  if (cold) {
    setColdWorkspace();
  }
  document.documentElement.lang = 'en';
  if (!document.getElementById('sr-live')) {
    const l = document.createElement('div');
    l.id = 'sr-live';
    l.className = 'sr';
    l.setAttribute('aria-live', 'polite');
    document.body.appendChild(l);
  }
  S.ui.loading = cold;
  stopSync = initSync();
  const parsed = applyHashRoute({ initial: true });
  if (parsed.unresolved !== true) {
    syncHashToState(true);
  }
  setOnPersistError(() => {
    render();
  });
  render();
  flushImportNotice();
})().catch((/** @type {unknown} */ err) => {
  stopSync?.();
  stopSync = null;
  console.error('Failed to initialize Gr8r Studio:', err);
  S.ui.loading = false;
  S.ui.syncError = err instanceof Error ? err.message : String(err);
  render();
});

window.addEventListener('popstate', () => {
  applyHashRoute({ fromHash: true });
  render();
});

document.addEventListener(
  'error',
  e => {
    if (e.target instanceof HTMLImageElement && e.target.matches('img[data-fprev-img]')) {
      e.target.style.display = 'none';
    }
  },
  true,
);

document.addEventListener('click', e => {
  if (e.button !== 0 || !(e.target instanceof Element)) {
    return;
  }
  const a = e.target.closest('.rte-body a[href], .md-prose a[href]');
  if (a === null) {
    return;
  }
  const inEditor = a.closest('[contenteditable="true"]') !== null;
  const modified = e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;
  if (!inEditor && modified) {
    return;
  }
  const href = a.getAttribute('href') ?? '';
  if (!/^https?:\/\//i.test(href)) {
    e.preventDefault();
    return;
  }
  const sel = window.getSelection();
  if (sel !== null && !sel.isCollapsed) {
    return;
  }
  e.preventDefault();
  window.open(href, '_blank', 'noopener,noreferrer');
});

// Dev-only handle for debugging and screenshot tooling; stripped from production builds.
if (import.meta.env.DEV) {
  window.__gr8r = {
    S,
    D,
    A,
    go,
    render,
    stopSync: () => {
      stopSync?.();
      stopSync = null;
    },
  };
}
