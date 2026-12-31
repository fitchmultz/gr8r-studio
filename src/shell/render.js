/* =====================================================================
   SHELL: render loop, router, sidebar, topbar, skeletons, filter engine
   ===================================================================== */
import { $, $$ } from '../core/utils.js';
import { D, S, proj } from '../core/store.js';
import { applyPrefs } from '../core/theme.js';
import { enhanceSelects, selectMenu } from '../ui/select.js';
import { loadNeedsInbox } from '../features/needs-inbox.js';
import {
  ROUTE_NAMES,
  applyParsedHashToUi,
  buildRouteHash as buildHash,
  dismissDrawerInHistory as dismissDrawer,
  navigatePageRoute,
  shouldReplayShellTransition,
  syncRouteHistory,
} from './router.js';

/**
 * @typedef {import('../../types/fork-domain.js').WorkspaceData} WorkspaceData
 * @typedef {import('./router.js').ApplyHashOptions} ApplyHashOptions
 * @typedef {import('./router.js').ParsedRoute} ParsedRoute
 * @typedef {{
 *   renderShell: () => string;
 *   renderLayer: () => string;
 *   projectViewLabel: (tab: string) => string;
 *   openModal: (modal: Record<string, unknown>) => void;
 *   placePop: () => void;
 *   tlAfter: () => void;
 * }} RenderHooks
 * @typedef {{
 *   pop: boolean;
 *   modals: number;
 *   drawer: string | null;
 *   pal: boolean;
 *   sub: boolean;
 *   mnav: boolean;
 * }} OverlaySnapshot
 * @typedef {{ start: number; end: number; dir: 'forward' | 'backward' | 'none' }} TextSelection
 * @typedef {{ back?: boolean; tab?: boolean }} GoOptions
 */

/** @type {RenderHooks | null} */
let hooks = null;

/**
 * @param {RenderHooks} next
 * @returns {void}
 */
export function registerRenderer(next) {
  hooks = next;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {Record<string, string> | null}
 */
function readStringRecord(value) {
  if (!isRecord(value)) {
    return null;
  }
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') {
      out[k] = v;
    }
  }
  return out;
}

/** @returns {string} */
function defaultTab() {
  const raw = S.prefs['defaultTab'];
  return typeof raw === 'string' && raw.length > 0 ? raw : 'board';
}

/**
 * @param {Element | null} el
 * @returns {el is HTMLElement}
 */
function isHtmlElement(el) {
  return el instanceof HTMLElement;
}

/**
 * @param {Element | null} el
 * @returns {el is HTMLInputElement | HTMLTextAreaElement}
 */
function isTextControl(el) {
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
}

/**
 * @param {string | null | undefined} route
 * @param {Record<string, unknown> | null} [params]
 * @param {string | { id?: string; key?: string } | null} [drawerRef]
 * @param {WorkspaceData} [data]
 * @returns {string}
 */
export function buildRouteHash(route, params = {}, drawerRef = null, data = D()) {
  return buildHash(route, params, drawerRef, data, readStringRecord(S.ui['docSel']), defaultTab());
}

/**
 * @param {boolean} [replace]
 * @returns {void}
 */
export function syncHashToState(replace = false) {
  syncRouteHistory(S.ui, D(), { replace, defaultTab: defaultTab() });
}

/** @returns {boolean} */
export function dismissDrawerInHistory() {
  return dismissDrawer(S.ui, D(), defaultTab());
}

/** @returns {void} */
function openRouteFile() {
  const { route, params } = S.ui;
  const fileParam = params['file'];
  const projectParam = params['id'];
  if (route !== 'project' || params['tab'] !== 'files' || typeof fileParam !== 'string' || fileParam.length === 0) {
    return;
  }
  const alreadyOpen = S.ui.modals.some(m => m.type === 'filePreview' && m.file?.id === fileParam);
  if (alreadyOpen) {
    return;
  }
  const file = D().files.find(f => f.id === fileParam && f.project === projectParam);
  if (file) {
    hooks?.openModal({ type: 'filePreview', file, tid: file.task });
  }
}

/**
 * @param {ApplyHashOptions} [opt]
 * @returns {ParsedRoute}
 */
export function applyHashRoute(opt = {}) {
  const hash = location.hash;
  const waiting = Boolean(S.ui['pendingHash']) || (opt.initial === true && (S.ui.loading || S.ui.syncError.length > 0));
  const deferUnresolved = waiting && /^#\/?(?:project|task)(?:\/|$)/i.test(hash);
  const parsed = applyParsedHashToUi(S.ui, S.prefs, D(), hash, { ...opt, deferUnresolved, historyState: history.state });
  S.ui['pendingHash'] = deferUnresolved && parsed.unresolved === true;
  if (S.ui['pendingHash'] === true) {
    return parsed;
  }
  const depth = typeof S.ui['drawerHistoryDepth'] === 'number' ? S.ui['drawerHistoryDepth'] : 0;
  if (opt.fromHash === true && parsed.drawer !== null && parsed.drawer.length > 0 && depth === 0) {
    syncHashToState(true);
  }
  if (typeof parsed.params.file === 'string' && parsed.params.file.length > 0) {
    openRouteFile();
  }
  return parsed;
}

/**
 * @param {string} route
 * @param {Record<string, unknown>} [params]
 * @param {GoOptions} [opt]
 * @returns {void}
 */
export function go(route, params = {}, opt = {}) {
  /** @type {Record<string, unknown>} */
  const nextParams = { ...params };
  if (route === 'project') {
    const rawTab = nextParams['tab'];
    if (typeof rawTab !== 'string' || rawTab.length === 0) {
      nextParams['tab'] = defaultTab();
    }
  }
  if (opt.back !== true) {
    S.ui.history.push({ route: S.ui.route, params: S.ui.params });
  }
  const same = S.ui.route === route && JSON.stringify(S.ui.params) === JSON.stringify(nextParams);
  navigatePageRoute(S.ui, D(), route, nextParams, { mobile: matchMedia('(max-width: 640px)').matches, changed: !same, defaultTab: defaultTab() });
  S.ui['pendingHash'] = false;
  S.ui.mnav = false;
  S.ui.sel.clear();
  S.ui.pop = null;
  S.ui.composer = null;
  S.ui.editCell = null;
  // Pages render instantly; motion (not a fake wait) carries the transition.
  S.ui.loading = false;
  if (!same) {
    fxSet(opt.tab === true ? { tab: true, tabs: true } : { route: true, tabs: true });
  }
  render();
  const c = $('.content');
  if (c && !same) {
    c.scrollTop = 0;
  }
  openRouteFile();
}

/**
 * One-shot motion flags: read by templates during the next render, then cleared, so full re-renders never replay them.
 * @returns {boolean}
 */
export const reduceMotion = () => S.prefs.motion === 'reduce' || (S.prefs.motion !== 'full' && matchMedia('(prefers-reduced-motion: reduce)').matches);

/**
 * @param {Record<string, unknown>} o
 * @returns {void}
 */
export function fxSet(o) {
  Object.assign(S.ui.fx, o);
}

/**
 * @param {string} kind
 * @param {string} id
 * @returns {string}
 */
export const fxc = (kind, id) => (S.ui.fx[kind] === id ? ` fx-${kind}` : '');

/** Focus survives full re-renders: every control is addressable by its data-* identity. */
/** @type {ReadonlyArray<string>} */
export const FKEYS = ['a', 'id', 'r', 'tab', 'pop', 'ctx', 'k', 'v', 'sec', 'i', 'field', 'sid', 'key', 'e', 'f', 'dragCard', 'taskRow'];

/**
 * @param {Element | null | undefined} el
 * @returns {string | null}
 */
export function focusKey(el) {
  if (!el || el === document.body || !isHtmlElement(el)) {
    return null;
  }
  const id = el.id.length > 0 ? `#${CSS.escape(el.id)}` : '';
  const d = el.dataset;
  /** @type {string[]} */
  const parts = [];
  for (const k of FKEYS) {
    const val = d[k];
    if (val !== undefined) {
      parts.push(`[data-${k.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}="${CSS.escape(val)}"]`);
    }
  }
  if (id.length === 0 && parts.length === 0) {
    return null;
  }
  let scope = '';
  if (el.closest('.modal')) {
    scope = '.modal ';
  } else if (el.closest('.drawer')) {
    scope = '.drawer ';
  }
  return scope + el.tagName.toLowerCase() + id + parts.join('');
}

/**
 * @param {string | null | undefined} key
 * @returns {boolean}
 */
export function tryFocus(key) {
  if (typeof key !== 'string' || key.length === 0) {
    return false;
  }
  /** @type {Element | null} */
  let el;
  try {
    el = document.querySelector(key);
  } catch {
    return false;
  }
  if (isHtmlElement(el)) {
    el.focus({ preventScroll: true });
  }
  return el !== null && document.activeElement === el;
}

/** @returns {string} */
export function pageTitle() {
  const u = S.ui;
  let t = Object.hasOwn(ROUTE_NAMES, u.route) ? (ROUTE_NAMES[u.route] ?? 'Not found') : 'Not found';
  const pid = typeof u.params['id'] === 'string' ? u.params['id'] : null;
  const project = u.route === 'project' ? proj(pid) : undefined;
  if (project) {
    const rawTab = u.params['tab'];
    const tab = typeof rawTab === 'string' && rawTab.length > 0 ? rawTab : defaultTab();
    const viewLabel = hooks?.projectViewLabel(tab) ?? 'Saved view';
    t = `${viewLabel} · ${project.name}`;
  }
  return `${t} · ${D().ws.name}`;
}

/**
 * Anything clickable is keyboard-reachable: non-native [data-a] controls get a role and a tab stop.
 * @param {ParentNode} [root]
 * @returns {void}
 */
export function makeFocusable(root = document) {
  for (const el of root.querySelectorAll('[data-a]:not(button):not(a):not(input):not(label):not(select):not(textarea):not([tabindex])')) {
    if (!isHtmlElement(el) || el.matches('.scrim,.modal-wrap,.drawer-scrim,.side-scrim')) {
      continue;
    }
    el.tabIndex = 0;
    if (!el.hasAttribute('role')) {
      el.setAttribute('role', el.dataset['a'] === 'go' ? 'link' : 'button');
    }
  }
}

// Most overlay interactions don't change the underlying page. Compare the
// rendered markup, not mutable store references. Imperative changes (drag
// styles, loading buttons) and live form values invalidate the comparison.
/** @type {string | undefined} */
let shellHtml;
const invalidateShell = () => {
  shellHtml = undefined;
};
/** @type {MutationObserver | undefined} */
let shellObserver;
/** @type {OverlaySnapshot} */
let prevOv = { pop: false, modals: 0, drawer: null, pal: false, sub: false, mnav: false };
let prevPopSig = '';
let prevSelN = 0;

/** @returns {Array<readonly [string, string]>} */
function captureDirty() {
  /** @type {Array<readonly [string, string]>} */
  const out = [];
  for (const el of $$('input[id]:not([data-in]), textarea[id]:not([data-in])')) {
    if (!isTextControl(el) || el.value === el.defaultValue) {
      continue;
    }
    const key = focusKey(el);
    if (key !== null) {
      out.push([key, el.value]);
    }
  }
  return out;
}

/** @returns {Array<readonly [string, number, number]>} */
function captureKeepScroll() {
  /** @type {Array<readonly [string, number, number]>} */
  const keep = [];
  for (const el of $$('[data-keep]')) {
    if (isHtmlElement(el) && typeof el.dataset['keep'] === 'string') {
      keep.push([el.dataset['keep'], el.scrollTop, el.scrollLeft]);
    }
  }
  return keep;
}

/**
 * @param {Element | null} el
 * @returns {TextSelection | null}
 */
function readSelection(el) {
  if (!isTextControl(el) || el.selectionStart === null) {
    return null;
  }
  const dir = el.selectionDirection === 'forward' || el.selectionDirection === 'backward' ? el.selectionDirection : 'none';
  return { start: el.selectionStart, end: el.selectionEnd ?? el.selectionStart, dir };
}

/**
 * @param {TextSelection | null} sel
 * @returns {void}
 */
function restoreSelection(sel) {
  if (!sel || !isTextControl(document.activeElement)) {
    return;
  }
  try {
    document.activeElement.setSelectionRange(sel.start, sel.end, sel.dir);
  } catch {
    /* non-selectable input type */
  }
}

/**
 * @param {unknown} pop
 * @returns {string}
 */
function popSignature(pop) {
  if (!isRecord(pop)) {
    return '';
  }
  return ['type', 'id', 'i', 'field', 'ctx', 'key']
    .map(k => {
      const val = pop[k];
      return typeof val === 'string' || typeof val === 'number' ? String(val) : '';
    })
    .join('|');
}

/**
 * @param {OverlaySnapshot} ov
 * @returns {void}
 */
function markOverlayFx(ov) {
  const fx = S.ui.fx;
  if (ov.drawer !== null && ov.drawer.length > 0 && prevOv.drawer !== ov.drawer) {
    fx['drawer'] = true;
  }
  if (ov.modals > prevOv.modals) {
    fx['modal'] = ov.modals;
  }
  const popSig = popSignature(S.ui.pop);
  if (popSig.length > 0 && popSig !== prevPopSig) {
    fx['pop'] = true;
  }
  prevPopSig = popSig;
  if (S.ui.sel.size > 0 && prevSelN === 0) {
    fx['bulk'] = true;
  }
  prevSelN = S.ui.sel.size;
}

/** @returns {boolean} */
function focusLost() {
  return !document.activeElement || document.activeElement === document.body;
}

/**
 * @param {string | null} key
 * @param {TextSelection | null} sel
 * @returns {void}
 */
function focusWithSelection(key, sel) {
  if (tryFocus(key)) {
    restoreSelection(sel);
  }
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function asFocusKey(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * @param {unknown} openers
 * @param {number} start
 * @returns {string | null}
 */
function popModalOpener(openers, start) {
  if (!Array.isArray(openers)) {
    return null;
  }
  /** @type {unknown} */
  const first = openers.splice(start).at(0);
  return asFocusKey(first);
}

/**
 * @param {boolean} shouldRestore
 * @param {unknown} openerKey
 * @returns {void}
 */
function restoreOpenerIfLost(shouldRestore, openerKey) {
  if (shouldRestore && focusLost()) {
    tryFocus(asFocusKey(openerKey));
  }
}

/**
 * @param {OverlaySnapshot} ov
 * @returns {void}
 */
function restoreClosedOverlayFocus(ov) {
  restoreOpenerIfLost(prevOv.pop && !ov.pop && prevOv.modals === ov.modals && !ov.pal, S.ui['popOpener']);
  restoreOpenerIfLost(prevOv.drawer !== null && ov.drawer === null, S.ui['drawerOpener']);
  restoreOpenerIfLost(prevOv.pal && !ov.pal, S.ui['palOpener']);
  if (prevOv.sub && !ov.sub && focusLost()) {
    const lastSub = typeof S.ui['lastSub'] === 'string' ? S.ui['lastSub'] : '';
    tryFocus(`.drawer .subt [data-sid="${lastSub}"]`);
  }
}

/**
 * @param {OverlaySnapshot} ov
 * @returns {void}
 */
function restoreMnavFocus(ov) {
  restoreOpenerIfLost(prevOv.mnav && !ov.mnav && ov.modals === 0 && !ov.pal, S.ui['mnavOpener']);
  if (!prevOv.mnav && ov.mnav) {
    const target = $('.side-scroll .sitem.on') ?? $('.side button');
    if (isHtmlElement(target)) {
      target.focus({ preventScroll: true });
    }
  }
}

/**
 * @param {OverlaySnapshot} ov
 * @param {string | null} fkey
 * @param {TextSelection | null} sel
 * @returns {void}
 */
function restoreFocusAfterRender(ov, fkey, sel) {
  if (prevOv.modals > ov.modals) {
    const key = popModalOpener(S.ui['modalOpeners'], ov.modals);
    if (focusLost()) {
      tryFocus(key);
    }
  }
  if (focusLost() && prevOv.pop && !ov.pop && fkey !== null) {
    focusWithSelection(fkey, sel);
  }
  restoreClosedOverlayFocus(ov);
  restoreMnavFocus(ov);
  if (focusLost()) {
    focusWithSelection(fkey, sel);
  }
}

/**
 * @param {ReadonlyArray<readonly [string, number, number]>} keep
 * @param {ReadonlyArray<readonly [string, string]>} dirty
 * @param {boolean} replaceShell
 * @returns {void}
 */
function restoreDomState(keep, dirty, replaceShell) {
  for (const [key, value] of dirty) {
    const el = $(key);
    if (isTextControl(el) && el.value !== value) {
      el.value = value;
    }
  }
  for (const [k, top, left] of keep) {
    const el = document.querySelector(`[data-keep="${CSS.escape(k)}"]`);
    if (el) {
      el.scrollTop = top;
      el.scrollLeft = left;
    }
  }
  if (replaceShell) {
    $('.set-nav .sitem.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}

/** @returns {void} */
function updatePageTitleAndLiveRegion() {
  const title = pageTitle();
  if (document.title !== title) {
    document.title = title;
    const live = document.getElementById('sr-live');
    if (live && !S.ui.loading) {
      live.textContent = title.split(' · ').slice(0, -1).join(', ');
    }
  }
}

/**
 * @param {Element} app
 * @returns {MutationObserver}
 */
function prepareShellObserver(app) {
  if (!shellObserver) {
    shellObserver = new MutationObserver(invalidateShell);
    app.addEventListener('input', invalidateShell, true);
    app.addEventListener('change', invalidateShell, true);
  }
  if (shellObserver.takeRecords().length > 0) {
    invalidateShell();
  }
  shellObserver.disconnect();
  return shellObserver;
}

/**
 * @param {string | undefined} previousPage
 * @param {number} modalCount
 * @returns {void}
 */
function focusNewPageIfNeeded(previousPage, modalCount) {
  const page = $('#main-content');
  if (previousPage === undefined || !isHtmlElement(page) || previousPage === page.dataset['keep'] || modalCount > 0) {
    return;
  }
  if (focusLost() || Boolean(document.activeElement?.closest('.side, .bottomnav, .topbar'))) {
    page.focus({ preventScroll: true });
  }
}

/**
 * @param {Element} app
 * @param {Element} layer
 * @param {Element | null} activeEl
 * @param {boolean} preserveDirty
 * @param {OverlaySnapshot} ov
 * @returns {boolean}
 */
function commitDomUpdate(app, layer, activeEl, preserveDirty, ov) {
  const html = hooks?.renderShell() ?? '';
  const replaceShell = html !== shellHtml || shouldReplayShellTransition(S.ui.fx);
  // Replacing a focused editor fires focusout. A passive refresh must not commit it.
  if (preserveDirty && isHtmlElement(activeEl) && activeEl.dataset['blur'] !== undefined && (replaceShell || layer.contains(activeEl))) {
    delete activeEl.dataset['blur'];
  }
  if (replaceShell) {
    app.innerHTML = html;
    shellHtml = html;
  }
  layer.innerHTML = hooks?.renderLayer() ?? '';
  if (ov.pop && !$('[data-pop-root]', layer)) {
    S.ui.pop = null;
    ov.pop = false;
  }
  makeFocusable(replaceShell ? document : layer);
  return replaceShell;
}

/** @returns {void} */
export function renderSync() {
  render(true);
}

/**
 * @param {boolean} [preserveDirty]
 * @returns {void}
 */
export function render(preserveDirty = false) {
  applyPrefs();
  /** @type {OverlaySnapshot} */
  const ov = {
    pop: Boolean(S.ui.pop),
    modals: S.ui.modals.length,
    drawer: S.ui.drawer,
    pal: Boolean(S.ui.palette),
    sub: Boolean(S.ui['subOpen']),
    mnav: S.ui.mnav,
  };
  markOverlayFx(ov);
  const activeEl = document.activeElement;
  const dirty = preserveDirty ? captureDirty() : [];
  const selection = readSelection(activeEl);
  const fkey = focusKey(activeEl);
  if (!prevOv.mnav && ov.mnav) {
    S.ui['mnavOpener'] = fkey;
  }
  const keep = captureKeepScroll();
  const prevPageEl = $('#main-content');
  const previousPage = isHtmlElement(prevPageEl) ? prevPageEl.dataset['keep'] : undefined;
  const app = $('#app');
  const layer = $('#layer');
  if (!app || !layer) {
    return;
  }
  const observer = prepareShellObserver(app);
  const replaceShell = commitDomUpdate(app, layer, activeEl, preserveDirty, ov);
  restoreDomState(keep, dirty, replaceShell);
  restoreFocusAfterRender(ov, fkey, selection);
  focusNewPageIfNeeded(previousPage, ov.modals);
  prevOv = ov;
  const played = S.ui.fx;
  S.ui.fx = {};
  if (Boolean(played['route']) && !reduceMotion()) {
    countUp();
  }
  updatePageTitleAndLiveRegion();
  afterRender();
  observer.observe(app, { subtree: true, childList: true, attributes: true, characterData: true });
}

/** @returns {void} */
export function afterRender() {
  selectMenu.close(false);
  enhanceSelects();
  loadNeedsInbox().catch(
    /** @param {unknown} err */ err => {
      console.error('Failed to load needs inbox:', err);
    },
  );
  hooks?.placePop();
  for (const el of $$('input[data-indet="1"]')) {
    if (el instanceof HTMLInputElement) {
      el.indeterminate = true;
    }
  }
  for (const el of $$('textarea[data-autosize]')) {
    if (el instanceof HTMLTextAreaElement) {
      autosize(el);
    }
  }
  const pal = $('#pal-in');
  if (isHtmlElement(pal) && document.activeElement !== pal && !isRecord(S.ui.pop)) {
    pal.focus();
  }
  if ((S.ui.route === 'project' && S.ui.params['tab'] === 'timeline') || S.ui.route === 'timeline') {
    hooks?.tlAfter();
  }
}

/**
 * Headline numbers count up once when a dashboard is entered.
 * @returns {void}
 */
export function countUp() {
  for (const el of document.querySelectorAll('.fx-route .stat .v')) {
    const m = /^(\d+)(%?)$/.exec(el.textContent);
    if (!m) {
      continue;
    }
    const rawNum = m.at(1) ?? '';
    const suf = m.at(2) ?? '';
    const to = Number(rawNum);
    if (to < 2) {
      continue;
    }
    const t0 = performance.now();
    const dur = 520;
    /** @param {number} now */
    const step = now => {
      const k = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - k, 3);
      if (!el.isConnected) {
        return;
      }
      el.textContent = `${Math.round(to * e)}${suf}`;
      if (k < 1) {
        requestAnimationFrame(step);
      }
    };
    el.textContent = `0${suf}`;
    requestAnimationFrame(step);
  }
}

/**
 * @param {HTMLTextAreaElement} el
 * @returns {void}
 */
export function autosize(el) {
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
}
