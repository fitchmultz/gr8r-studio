import { hasText, nonEmpty } from '../core/domain/base.js';
import { ui, taskView } from './actions-state.js';
import { D, commentsOf, mem, proj, saveViewState, task } from '../core/store.js';
import { buildRouteHash, focusKey, fxSet, go, render, tryFocus } from '../shell/render.js';
import { closeModal } from '../overlays/modals.js';
import { copy, defaultProjectTab, element, input, isKey } from './actions-utils.js';
import { openTask } from './actions-tasks.js';
/** @import { ActionTarget } from './actions-state.js' */

/* ---------- navigation ---------- */
/** @param {ActionTarget} el */
const goAction = el => {
  const r = el.dataset['r'];
  if (!hasText(r)) {
    return;
  }
  const p = {};
  if (hasText(el.dataset['id'])) {
    p.id = el.dataset['id'];
  }
  if (hasText(el.dataset['tab'])) {
    p.tab = el.dataset['tab'];
  } else if (r === 'project') {
    p.tab = defaultProjectTab();
  }
  if (hasText(el.dataset['sec'])) {
    p.sec = el.dataset['sec'];
  }
  ui.palette = null;
  while (ui.modals.length !== 0) {
    closeModal();
  }
  const tabOnly = r === 'project' && ui.route === 'project' && ui.params.id === p.id;
  go(r, p, { tab: tabOnly });
};
const back = () => {
  const h = ui.history.pop();
  if (h) {
    go(h.route, h.params, { back: true });
  } else {
    go('home');
  }
};
const reload = () => render();
/** @param {ActionTarget} el */
const openProject = el => go('project', { id: el.dataset['id'], tab: defaultProjectTab() });
/** @param {ActionTarget} el */
const set = el => {
  const { k, v } = el.dataset;
  if (
    !isKey(
      [
        'actFilter',
        'allReady',
        'archTab',
        'calMode',
        'drawerTab',
        'fileView',
        'inboxCat',
        'inboxSel',
        'membersTab',
        'myView',
        'notifFilter',
        'projView',
        'projectWork',
        'searchCat',
        'showNeeds',
        'threadOrder',
        'tlZoom',
      ],
      k,
    ) ||
    v === undefined
  ) {
    return;
  }
  if (/(?:Tab|Cat|Mode|View)$/.test(k)) {
    fxSet({ tabs: true });
  }
  if (k === 'inboxSel') {
    ui.inboxSel = nonEmpty(v) ?? null;
  } else {
    ui[k] = v;
  }
  if (k === 'membersTab' || k === 'searchCat') {
    ui.pop = null;
  }
  render();
};
const toggleSide = () => {
  ui.collapsed = !ui.collapsed;
  saveViewState();
  render();
};
const openMnav = () => {
  ui.mnav = true;
  render();
};
const closeMnav = () => {
  ui.mnav = false;
  render();
};
/** @param {ActionTarget} el */
const toggleExpand = el => {
  const id = el.dataset['id'];
  if (!hasText(id) || !proj(id)) {
    return;
  }
  ui.expanded[id] = ui.expanded[id] !== true;
  render();
};
/** @param {ActionTarget} el */
const goTasks = el => {
  const f = el.dataset['f'];
  const v = taskView('tasks');
  v.mode = 'list';
  if (f === 'open') {
    v.filters = [{ f: 'status', op: 'not', v: ['done', 'canceled'] }];
  } else if (f === 'done') {
    v.filters = [
      { f: 'status', op: 'is', v: ['done'] },
      { f: 'updated', op: 'is', v: ['7'] },
    ];
  } else if (f === 'overdue') {
    v.filters = [{ f: 'due', op: 'is', v: ['overdue'] }];
  } else {
    v.filters = [];
  }
  go('tasks');
};
/** @param {ActionTarget} el */
const goFilteredList = el => {
  const { id, st } = el.dataset;
  if (!hasText(id) || !hasText(st)) {
    return;
  }
  const v = taskView('p:' + id);
  v.filters = [{ f: 'status', op: 'is', v: [st] }];
  v.group = 'status';
  go('project', { id, tab: 'list' }, { tab: true });
};

const skipToContent = () => {
  const c = element('#main-content');
  c?.focus();
};

/** @param {ActionTarget} el */
const copyLink = el => {
  ui.pop = null;
  render();
  const { id, fid, pid } = el.dataset;
  const item = task(id);
  const project = proj(pid) ?? proj(id);
  const file = D().files.find(f => f.id === (nonEmpty(fid) ?? id));
  let hash = buildRouteHash(ui.route, ui.params);
  if (item) {
    hash = buildRouteHash(null, {}, item);
  } else if (file && proj(file.project) && !proj(pid)) {
    hash = buildRouteHash('project', { id: file.project, tab: 'files', file: file.id });
  } else if (project) {
    hash = buildRouteHash('project', { id: project.id });
  }
  return copy(`${location.origin}${location.pathname}${hash}`);
};
/** @param {ActionTarget} el */
const copyText = el => copy(el.dataset['text'], 'Copied to clipboard');
/** @param {ActionTarget} el */
const copyEmail = el => {
  ui.pop = null;
  render();
  return copy(mem(el.dataset['id'])?.email, 'Email copied');
};

/** @param {HTMLElement} el */
const blur = el => {
  el.blur();
  if (el.id === 'doc-title') {
    if (!tryFocus('#doc-body')) {
      tryFocus('[data-a="toggleEditDoc"]');
    }
  } else {
    tryFocus('.drawer-b .reader-meta button, .subview .kv button');
  }
};

/* search & palette */
const openPalette = () => {
  if (ui.modals.length !== 0) {
    return;
  }
  ui.palOpener = focusKey(document.activeElement);
  ui.palette = { q: '', mode: 'cmd', scope: 'all', hl: 0 };
  ui.pop = null;
  render();
};
const openSearch = () => {
  if (ui.modals.length !== 0) {
    return;
  }
  ui.palOpener = focusKey(document.activeElement);
  ui.palette = { q: '', mode: 'search', scope: 'all', hl: 0 };
  ui.pop = null;
  ui.mnav = false;
  render();
};
const closePalette = () => {
  ui.palette = null;
  render();
};
/** @param {ActionTarget} el */
const palScope = el => {
  const scope = el.dataset['v'];
  if (!ui.palette || !hasText(scope)) {
    return;
  }
  ui.palette.scope = scope;
  ui.palette.hl = 0;
  render();
  input('#pal-in')?.focus();
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const palQ = el => {
  const pl = ui.palette;
  if (!pl) {
    return;
  }
  pl.q = el.value;
  pl.hl = 0;
  if (pl.composing ?? false) {
    return;
  }
  render();
};
/** @param {ActionTarget} el */
const palRun = el => {
  const pl = ui.palette;
  const it = pl?._flat?.[Number(el.dataset['i'])];
  if (!it) {
    return;
  }
  if (!(it.keepPalette ?? false)) {
    ui.palette = null;
    render();
  }
  it.run();
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const searchQ = el => {
  ui.searchQ = el.value;
  render();
};
/** @param {ActionTarget} el */
const setSearch = el => {
  ui.searchQ = el.dataset['q'] ?? '';
  render();
  input('#search-page-q')?.focus();
};
/** @param {ActionTarget} el */
const openSearchComment = el => {
  const t = task(el.dataset['id']);
  if (!t) {
    return;
  }
  const cid = el.dataset['cid'];
  ui.drawerTab = 'comments';
  openTask(el);
  if (!hasText(cid)) {
    return;
  }
  const order = ui.threadOrder === 'oldest' ? 1 : -1;
  const cs = commentsOf(t.id).sort((a, b) => ((a.at ?? 0) - (b.at ?? 0)) * order);
  const idx = cs.findIndex(c => c.id === cid);
  const node = idx >= 0 ? document.querySelectorAll('.drawer .cmt')[idx] : null;
  node?.scrollIntoView({ block: 'center' });
};

export const uiActions = {
  go: goAction,
  back,
  reload,
  openProject,
  set,
  toggleSide,
  openMnav,
  closeMnav,
  toggleExpand,
  goTasks,
  goFilteredList,
  skipToContent,
  copyLink,
  copyText,
  copyEmail,
  openPalette,
  openSearch,
  closePalette,
  palScope,
  palRun,
  setSearch,
  openSearchComment,
};

export const uiKeys = { blur };

export const uiInputs = { palQ, searchQ };
