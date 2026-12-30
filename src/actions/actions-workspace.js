import { hasText, nonEmpty } from '../core/domain/base.js';
import { topModal, ui } from './actions-state.js';
import { seed } from '../data/seed.js';
import { D, S, me, save } from '../core/store.js';
import { syncNow } from '../core/sync/engine.js';
import { effectiveDark } from '../core/theme.js';
import { mutate, toast } from '../ui/toast.js';
import { go, render, renderSync } from '../shell/render.js';
import { closeModal as dismissModal, openModal } from '../overlays/modals.js';
import { acceptModal, confirmDlg, element, errorMessage, input, isKey, loadingBtn } from './actions-utils.js';
import { resetWorkspaceFilesAndDrafts } from './actions-spec-upload.js';
/** @import { ActionTarget } from './actions-state.js' */

/** @param {string} name */
function workspaceSlug(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function clearWorkspaceUi() {
  resetWorkspaceFilesAndDrafts();
  while (ui.modals.length !== 0) {
    dismissModal();
  }
  ui.history.length = 0;
  ui.sel.clear();
  Object.assign(ui, {
    allReady: 'no',
    calDate: null,
    collapsedCols: {},
    collapsedGroups: {},
    composer: null,
    confirmText: '',
    docEdit: {},
    docSel: {},
    drafts: {},
    drawer: null,
    drawerFull: false,
    drawerOpener: null,
    drawerTab: 'comments',
    editCell: null,
    errors: {},
    expanded: {},
    fx: {},
    inboxSel: null,
    lastSub: null,
    mention: null,
    modalBgDown: null,
    mnav: false,
    openTasks: {},
    palOpener: null,
    palette: null,
    pop: null,
    popOpener: null,
    searchQ: '',
    subOpen: null,
  });
  delete ui.form;
  delete ui.pform;
  for (const key of ['actAgent', 'actProject', 'fileQ', 'newLabelColor', 'newLabelName', 'projQ', 'shipAgent', 'shipProject', 'shipQ']) {
    delete ui[key];
  }
}

/* ---------- theme ---------- */
/** @param {ActionTarget} el */
const setTheme = el => {
  const theme = el.dataset['v'];
  if (!hasText(theme)) {
    return;
  }
  S.prefs.theme = theme;
  save();
  render();
};
const toggleDark = () => {
  S.prefs.theme = effectiveDark() ? 'light' : 'dark';
  save();
  ui.palette = null;
  render();
  toast(effectiveDark() ? 'Dark mode on' : 'Light mode on', { kind: 'info', ms: 1800 });
};
/** @param {ActionTarget} el */
const setPref = el => {
  const { k, v } = el.dataset;
  if (!isKey(['accent', 'side', 'density'], k) || v === undefined) {
    return;
  }
  S.prefs[k] = v;
  save();
  render();
};

/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const memQ = el => {
  ui.memQ = el.value;
  render();
};

/* workspace, account, prototype controls */
/** @param {ActionTarget} el */
const switchWs = el => {
  const id = el.dataset['v'];
  if (!hasText(id)) {
    return;
  }
  const w = D().workspaces.find(x => x.id === id);
  if (!w) {
    return;
  }
  clearWorkspaceUi();
  const url = nonEmpty(w.url) ?? workspaceSlug(w.name);
  w.url = url;
  D().ws = { name: w.name, url, c: w.c, brand: Boolean(w.brand), id };
  save();
  go('home', {}, { back: true });
  toast(`Switched to ${w.name}`);
};
const shortcuts = () => {
  ui.palette = null;
  openModal({ type: 'shortcuts' });
};

const retryOnline = async () => {
  if (ui.retryingSync) {
    return;
  }
  ui.retryingSync = true;
  render();
  try {
    if (await syncNow()) {
      toast('Workspace synced.');
    } else {
      toast(nonEmpty(ui.syncError) ?? 'Sync has not finished yet.', { kind: 'err' });
    }
  } finally {
    ui.retryingSync = false;
    render();
  }
};
/** @param {ActionTarget} el */
const demoToast = el => {
  const v = el.dataset['v'];
  if (v === 'err') {
    toast("Your changes couldn't be saved.", { kind: 'err', action: 'Try again', onAction: () => toast('Saved') });
  } else if (v === 'retry') {
    toast('Retrying…', { kind: 'info', ms: 1200 });
    setTimeout(() => toast('Loaded successfully'), 1300);
  } else {
    toast('Moved “Create homepage wireframes” to Review', { action: 'Undo', onAction: () => toast('Undone', { kind: 'info' }) });
  }
};
const demoConfirm = () =>
  confirmDlg({
    title: 'Archive Marketing Website?',
    body: 'The project will be hidden from the sidebar. You can restore it any time.',
    ok: 'Archive project',
    icon: 'archive',
    run: () => toast('This was a preview — nothing was archived', { kind: 'info' }),
  });
/** @param {HTMLElement} el */
const demoLoad = el => {
  el.classList.add('is-loading');
  setTimeout(() => {
    el.classList.remove('is-loading');
    toast('Loaded');
  }, 1400);
};
const reloadPage = () => {
  ui.loading = true;
  render();
  setTimeout(() => {
    ui.loading = false;
    render();
  }, 1400);
};

/* modals */
const closeModal = () => dismissModal();
/** @param {HTMLElement} el @param {MouseEvent} [e] */
const closeModalBg = (el, e) => {
  if (!e || e.detail > 1 || e.target !== el || ui.modalBgDown !== el) {
    return;
  }
  dismissModal();
};
const confirmOk = () => {
  const m = topModal();
  if (m?.type !== 'confirm' || (hasText(m.typeName) && ui.confirmText !== m.typeName)) {
    return;
  }
  ui.confirmText = '';
  acceptModal(m);
  m.run?.('');
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const confirmText = el => {
  ui.confirmText = el.value;
  const m = topModal();
  const b = Array.from(confirmButtons()).at(-1);
  if (m && b) {
    b.disabled = el.value !== m.typeName;
  }
};
/** @returns {NodeListOf<HTMLButtonElement>} */
function confirmButtons() {
  return document.querySelectorAll('button[data-a="confirmOk"]');
}

const promptSubmit = async () => {
  const m = topModal();
  if (m?.type !== 'prompt' || (m.busy ?? false) || !m.run) {
    return;
  }
  const raw = input('#prompt-in')?.value ?? m.value ?? '';
  m.value = raw;
  const v = raw.trim();
  /** @param {string} [msg] */
  const fail = msg => {
    if (!ui.modals.includes(m)) {
      return;
    }
    m.busy = false;
    m.error = nonEmpty(msg) ?? 'Something went wrong. Try again.';
    render();
    element('#prompt-in')?.focus();
  };
  m.busy = true;
  m.error = '';
  render();
  let res;
  try {
    res = await m.run(v);
  } catch (err) {
    fail(errorMessage(err, String(err)));
    return;
  }
  if (res === false) {
    fail();
    return;
  }
  if (typeof res === 'string') {
    fail(res);
    return;
  }
  m.busy = false;
  m.error = '';
  acceptModal(m);
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const promptInput = el => {
  const m = topModal();
  if (!m || m.type !== 'prompt') {
    return;
  }
  m.value = el.value;
  if (hasText(m.error)) {
    m.error = '';
    el.classList.remove('is-error');
    el.removeAttribute('aria-invalid');
    el.removeAttribute('aria-describedby');
    document.querySelector('#prompt-err')?.remove();
  }
};

/* settings */
const pickImport = () => {
  element('#import-workspace-file')?.click();
};
/** @param {HTMLInputElement} el */
const prefToggle = el => {
  if (el.dataset['k'] !== 'confirmDel') {
    return;
  }
  S.prefs['confirmDel'] = el.checked;
  save();
};
/** @param {HTMLInputElement} el */
const npToggle = el => {
  const key = el.dataset['k'];
  if (!isKey(['push_mention', 'assign_status'], key)) {
    return;
  }
  D().notifPrefs[key] = el.checked;
  save();
  toast('Notification preferences saved', { ms: 1500 });
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const prefSel = el => {
  const k = el.dataset['k'];
  if (!isKey(['motion', 'tz', 'dateFmt', 'weekStart', 'defaultTab', 'home', 'openTasks'], k)) {
    return;
  }
  if (k === 'weekStart') {
    S.prefs.weekStart = Number(el.value);
  } else {
    S.prefs[k] = el.value;
  }
  save();
  render();
  toast('Preference saved', { ms: 1500 });
};
/** @param {ActionTarget} el */
const wsColor = el => {
  const color = el.dataset['v'];
  if (!hasText(color)) {
    return;
  }
  D().ws.c = color;
  save();
  renderSync();
};
const saveWorkspace = () => {
  const n = input('#ws-name')?.value.trim();
  if (!hasText(n)) {
    toast("Workspace name can't be empty", { kind: 'err' });
    return;
  }
  const ws = D().ws;
  loadingBtn('ws-save', 600, () => {
    if (D().ws !== ws) {
      return;
    }
    if (
      mutate(() => {
        const w = D().workspaces.find(x => (hasText(ws.id) ? x.id === ws.id : x.name === ws.name));
        const url = nonEmpty(workspaceSlug(n)) ?? nonEmpty(ws.url) ?? '';
        ws.name = n;
        ws.url = url;
        if (w) {
          w.name = n;
          w.url = url;
        }
      })
    ) {
      toast('Workspace settings saved');
    }
  });
};
const delWorkspace = () =>
  confirmDlg({
    title: `Delete ${D().ws.name}?`,
    body: 'Every project, task, file, and comment in this workspace will be permanently deleted for all members.',
    ok: 'Delete workspace',
    danger: true,
    typeName: D().ws.name,
    run: () => {
      clearWorkspaceUi();
      S.data = seed();
      S.views = {};
      save();
      go('home', {}, { back: true });
      toast('Workspace deleted. The starter workspace was restored.', { kind: 'info', ms: 5000 });
    },
  });
/** @param {ActionTarget} el */
const avColor = el => {
  const member = me();
  const color = el.dataset['v'];
  if (!member || !hasText(color)) {
    return;
  }
  member.c = color;
  save();
  renderSync();
};
const saveProfile = () => {
  const n = input('#pf-name')?.value.trim();
  const member = me();
  if (!member) {
    return;
  }
  if (!hasText(n)) {
    delete ui.errors.pname2;
    toast('Enter your name', { kind: 'err' });
    element('#pf-name')?.focus();
    return;
  }
  delete ui.errors.pname2;
  const tt = input('#pf-title')?.value.trim() ?? '';
  loadingBtn('pf-save', 600, () => {
    if (
      mutate(() => {
        S.prefs.name = n;
        S.prefs.title = tt;
        member.name = n;
        member.title = tt;
      })
    ) {
      toast('Profile updated');
    }
  });
};

export const workspaceActions = {
  setTheme,
  toggleDark,
  setPref,
  switchWs,
  shortcuts,
  retryOnline,
  demoToast,
  demoConfirm,
  demoLoad,
  reloadPage,
  closeModal,
  closeModalBg,
  confirmOk,
  promptSubmit,
  pickImport,
  wsColor,
  saveWorkspace,
  delWorkspace,
  avColor,
  saveProfile,
};

export const workspaceInputs = { memQ, confirmText, promptInput, prefToggle, npToggle, prefSel };
