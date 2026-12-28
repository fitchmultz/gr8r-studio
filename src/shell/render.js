/* =====================================================================
   SHELL: render loop, router, sidebar, topbar, skeletons, filter engine
   ===================================================================== */
import { $, $$ } from '../core/utils.js';
import { D, S, proj } from '../core/store.js';
import { applyPrefs } from '../core/theme.js';
import { enhanceSelects, selectMenu } from '../ui/select.js';
import { renderShell } from './layout.js';
import { projectViewLabel } from '../pages/project.js';
import { tlAfter } from '../views/timeline.js';
import { renderLayer } from '../overlays/drawer.js';
import { openModal } from '../overlays/modals.js';
import { loadNeedsInbox } from '../features/needs-inbox.js';
import { placePop } from '../overlays/popovers.js';
import {
  ROUTE_NAMES,
  applyParsedHashToUi,
  buildRouteHash as buildHash,
  dismissDrawerInHistory as dismissDrawer,
  navigatePageRoute,
  shouldReplayShellTransition,
  syncRouteHistory,
} from './router.js';

export function buildRouteHash(route, params = {}, drawerRef = null, data = D()) {
  return buildHash(route, params, drawerRef, data, S?.ui?.docSel, S?.prefs?.defaultTab || 'board');
}

export function syncHashToState(replace = false) {
  syncRouteHistory(S.ui, D(), { replace, defaultTab: S?.prefs?.defaultTab || 'board' });
}

export function dismissDrawerInHistory() {
  return dismissDrawer(S.ui, D());
}

function openRouteFile() {
  const { route, params } = S.ui;
  if (route !== 'project' || params.tab !== 'files' || !params.file) return;
  if (S.ui.modals.some(m => m.type === 'filePreview' && m.file.id === params.file)) return;
  const file = D().files.find(f => f.id === params.file && f.project === params.id);
  if (file) openModal({ type: 'filePreview', file, tid: file.task });
}

export function applyHashRoute(opt = {}) {
  const hash = location.hash;
  const waiting = S.ui.pendingHash || (opt.initial && (S.ui.loading || S.ui.syncError));
  const deferUnresolved = !!waiting && /^#\/?(?:project|task)(?:\/|$)/i.test(hash);
  const parsed = applyParsedHashToUi(S.ui, S.prefs, D(), hash, { ...opt, deferUnresolved, historyState: history.state });
  S.ui.pendingHash = deferUnresolved && !!parsed.unresolved;
  if (S.ui.pendingHash) return parsed;
  if (opt.fromHash && parsed.drawer && !S.ui.drawerHistoryDepth) syncHashToState(true);
  if (parsed.params.file) openRouteFile();
  return parsed;
}

export function go(route, params = {}, opt = {}) {
  const nextParams = { ...params };
  if (route === 'project') nextParams.tab ||= S.prefs.defaultTab || 'board';
  if (!opt.back) S.ui.history.push({ route: S.ui.route, params: S.ui.params });
  const same = S.ui.route === route && JSON.stringify(S.ui.params) === JSON.stringify(nextParams);
  navigatePageRoute(S.ui, D(), route, nextParams, { mobile: matchMedia('(max-width: 640px)').matches, changed: !same });
  S.ui.pendingHash = false;
  S.ui.mnav = false;
  S.ui.sel.clear();
  S.ui.pop = null;
  S.ui.composer = null;
  S.ui.editCell = null;
  // Pages render instantly; motion (not a fake wait) carries the transition.
  S.ui.loading = false;
  if (!same) fxSet(opt.tab ? { tab: true, tabs: true } : { route: true, tabs: true });
  render();
  const c = $('.content');
  if (c && !same) c.scrollTop = 0;
  openRouteFile();
}

/* One-shot motion flags: read by templates during the next render, then cleared, so full re-renders never replay them. */
export const reduceMotion = () => S.prefs.motion === 'reduce' || (S.prefs.motion !== 'full' && matchMedia('(prefers-reduced-motion: reduce)').matches);
export function fxSet(o) {
  S.ui.fx = Object.assign(S.ui.fx || {}, o);
}
export const fxc = (kind, id) => (S.ui.fx && S.ui.fx[kind] === id ? ' fx-' + kind : '');
/* Focus survives full re-renders: every control is addressable by its data-* identity. */
export const FKEYS = ['a', 'id', 'r', 'tab', 'pop', 'ctx', 'k', 'v', 'sec', 'i', 'field', 'sid', 'key', 'e', 'f', 'dragCard', 'taskRow'];
export function focusKey(el) {
  if (!el || el === document.body || !el.tagName) return null;
  const id = el.id ? '#' + CSS.escape(el.id) : '';
  const d = el.dataset || {};
  const parts = FKEYS.filter(k => d[k] != null).map(k => `[data-${k.replace(/[A-Z]/g, m => '-' + m.toLowerCase())}="${CSS.escape(d[k])}"]`);
  if (!id && !parts.length) return null;
  const scope = el.closest?.('.modal') ? '.modal ' : el.closest?.('.drawer') ? '.drawer ' : '';
  return scope + el.tagName.toLowerCase() + id + parts.join('');
}
export function tryFocus(key) {
  if (!key) return false;
  let el;
  try {
    el = document.querySelector(key);
  } catch {
    return false;
  }
  el?.focus({ preventScroll: true });
  return !!el && document.activeElement === el;
}
export function pageTitle() {
  const u = S.ui;
  let t = Object.hasOwn(ROUTE_NAMES, u.route) ? ROUTE_NAMES[u.route] : 'Not found';
  const project = u.route === 'project' && proj(u.params.id);
  if (project) t = `${projectViewLabel(u.params.tab || S.prefs.defaultTab || 'board')} · ${project.name}`;
  return `${t} · ${D().ws.name}`;
}
/* Anything clickable is keyboard-reachable: non-native [data-a] controls get a role and a tab stop. */
export function makeFocusable(root = document) {
  for (const el of root.querySelectorAll('[data-a]:not(button):not(a):not(input):not(label):not(select):not(textarea):not([tabindex])')) {
    if (el.matches('.scrim,.modal-wrap,.drawer-scrim,.side-scrim')) continue;
    el.tabIndex = 0;
    if (!el.hasAttribute('role')) el.setAttribute('role', el.dataset.a === 'go' ? 'link' : 'button');
  }
}

// Most overlay interactions don't change the underlying page. Compare the
// rendered markup, not mutable store references. Imperative changes (drag
// styles, loading buttons) and live form values invalidate the comparison.
let shellHtml;
const invalidateShell = () => {
  shellHtml = undefined;
};
let shellObserver;

function captureDirty() {
  return $$('input[id]:not([data-in]), textarea[id]:not([data-in])')
    .filter(el => el.value !== el.defaultValue)
    .map(el => [focusKey(el), el.value]);
}

export function renderSync() {
  render(true);
}

export function render(preserveDirty = false) {
  applyPrefs();
  const prevOv = render._ov || {};
  const ov = { pop: !!S.ui.pop, modals: S.ui.modals.length, drawer: S.ui.drawer, pal: !!S.ui.palette, sub: !!S.ui.subOpen, mnav: !!S.ui.mnav };
  // Entrances animate only on the render where the surface first appears.
  const fx = S.ui.fx || (S.ui.fx = {});
  if (ov.drawer && prevOv.drawer !== ov.drawer) fx.drawer = true;
  if (ov.modals > (prevOv.modals || 0)) fx.modal = ov.modals;
  const popSig = S.ui.pop ? [S.ui.pop.type, S.ui.pop.id, S.ui.pop.i, S.ui.pop.field, S.ui.pop.ctx, S.ui.pop.key].join('|') : '';
  if (popSig && popSig !== render._popSig) fx.pop = true;
  render._popSig = popSig;
  if (S.ui.sel.size && !render._selN) fx.bulk = true;
  render._selN = S.ui.sel.size;
  const a = document.activeElement;
  const dirty = preserveDirty ? captureDirty() : [];
  const { selectionStart, selectionEnd, selectionDirection } = a || {};
  const fkey = focusKey(a);
  if (!prevOv.mnav && ov.mnav) S.ui.mnavOpener = fkey;
  const keep = $$('[data-keep]').map(el => [el.dataset.keep, el.scrollTop, el.scrollLeft]);
  const previousPage = $('#main-content')?.dataset.keep;
  const app = $('#app');
  const layer = $('#layer');
  if (!shellObserver) {
    shellObserver = new MutationObserver(invalidateShell);
    app.addEventListener('input', invalidateShell, true);
    app.addEventListener('change', invalidateShell, true);
  }
  if (shellObserver.takeRecords().length) invalidateShell();
  shellObserver.disconnect();
  const html = renderShell();
  const replaceShell = html !== shellHtml || shouldReplayShellTransition(fx);
  // Replacing a focused editor fires focusout. A passive refresh must not commit it.
  if (preserveDirty && a?.dataset.blur && (replaceShell || layer.contains(a))) delete a.dataset.blur;
  if (replaceShell) {
    app.innerHTML = html;
    shellHtml = html;
  }
  layer.innerHTML = renderLayer();
  if (ov.pop && !$('[data-pop-root]', layer)) {
    S.ui.pop = null;
    ov.pop = false;
  }
  makeFocusable(replaceShell ? document : layer);
  for (const [key, value] of dirty) {
    const el = $(key);
    if (el && el.value !== value) el.value = value;
  }
  keep.forEach(([k, t, l]) => {
    const el = document.querySelector(`[data-keep="${CSS.escape(k)}"]`);
    if (el) {
      el.scrollTop = t;
      el.scrollLeft = l;
    }
  });
  if (replaceShell) $('.set-nav .sitem.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' });
  // Return focus to whatever opened a surface that just closed; otherwise keep the control that had it.
  const lost = () => !document.activeElement || document.activeElement === document.body;
  if (prevOv.modals > ov.modals) {
    const k = S.ui.modalOpeners.splice(ov.modals).shift();
    if (lost()) tryFocus(k);
  }
  if (lost() && prevOv.pop && !ov.pop && fkey && tryFocus(fkey) && selectionStart != null) {
    document.activeElement.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
  }
  if (prevOv.pop && !ov.pop && prevOv.modals === ov.modals && !ov.pal && lost()) tryFocus(S.ui.popOpener);
  if (prevOv.drawer && !ov.drawer && lost()) tryFocus(S.ui.drawerOpener);
  if (prevOv.pal && !ov.pal && lost()) tryFocus(S.ui.palOpener);
  if (prevOv.sub && !ov.sub && lost()) tryFocus('.drawer .subt [data-sid="' + (S.ui.lastSub || '') + '"]');
  if (prevOv.mnav && !ov.mnav && !ov.modals && !ov.pal && lost()) tryFocus(S.ui.mnavOpener);
  if (!prevOv.mnav && ov.mnav) {
    ($('.side-scroll .sitem.on') || $('.side button'))?.focus({ preventScroll: true });
  }
  if (lost() && tryFocus(fkey) && selectionStart != null) {
    document.activeElement.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
  }
  const page = $('#main-content');
  if (previousPage && previousPage !== page.dataset.keep && !ov.modals && (lost() || document.activeElement.closest('.side, .bottomnav, .topbar'))) {
    page.focus({ preventScroll: true });
  }
  render._ov = ov;
  const played = S.ui.fx;
  S.ui.fx = {};
  if (played.route && !reduceMotion()) countUp();
  const title = pageTitle();
  if (document.title !== title) {
    document.title = title;
    const live = document.getElementById('sr-live');
    if (live && !S.ui.loading) live.textContent = title.split(' · ').slice(0, -1).join(', ');
  }
  afterRender();
  shellObserver.observe(app, { subtree: true, childList: true, attributes: true, characterData: true });
}
export function afterRender() {
  selectMenu.close();
  enhanceSelects();
  void loadNeedsInbox();
  placePop();
  $$('input[data-indet="1"]').forEach(el => {
    el.indeterminate = true;
  });
  $$('textarea[data-autosize]').forEach(autosize);
  const pal = $('#pal-in');
  if (pal && document.activeElement !== pal && !S.ui.pop) pal.focus();
  if ((S.ui.route === 'project' && S.ui.params.tab === 'timeline') || S.ui.route === 'timeline') tlAfter();
}
/* Headline numbers count up once when a dashboard is entered. */
export function countUp() {
  for (const el of document.querySelectorAll('.fx-route .stat .v')) {
    const m = el.textContent.match(/^(\d+)(%?)$/);
    if (!m) continue;
    const to = +m[1],
      suf = m[2];
    if (to < 2) continue;
    const t0 = performance.now(),
      dur = 520;
    const step = now => {
      const k = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - k, 3);
      if (!el.isConnected) return;
      el.textContent = Math.round(to * e) + suf;
      if (k < 1) requestAnimationFrame(step);
    };
    el.textContent = '0' + suf;
    requestAnimationFrame(step);
  }
}
export function autosize(el) {
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 'px';
}
