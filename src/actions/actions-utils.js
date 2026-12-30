import { hasText } from '../core/domain/base.js';
import { ui, topModal } from './actions-state.js';
import { D, S } from '../core/store.js';
import { toast } from '../ui/toast.js';
import { render } from '../shell/render.js';
import { closeModal, openModal } from '../overlays/modals.js';
/** @import { ActionModal } from '../../types/fork-domain.js' */

/** @param {{ title: string; body: string; ok: string; run: () => unknown; typeName?: string; icon?: string; danger?: boolean }} o */
export function confirmDlg(o) {
  ui.confirmText = '';
  openModal({ type: 'confirm', ...o });
}
/** @param {string} id */
export const isId = id => /** @param {{ id: string }} row */ row => row.id === id;

/** @param {ActionModal} modal */
export function acceptModal(modal) {
  if (topModal() === modal) {
    delete modal.onCancel;
    closeModal();
  }
}

/** @param {() => void} undo */
export function renderUndo(undo) {
  return () => {
    undo();
    render();
  };
}
/** @param {string | undefined} text */
export async function copy(text, msg = 'Link copied') {
  if (text === undefined) {
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    toast(msg);
  } catch {
    toast("Copy isn't available here — " + text, { kind: 'info', ms: 6000 });
  }
}
/** @param {string} id @param {number} ms @param {() => void} fn */
export function loadingBtn(id, ms, fn) {
  const b = document.getElementById(id);
  if (b) {
    b.classList.add('is-loading');
    b.setAttribute('aria-busy', 'true');
  }
  setTimeout(fn, ms);
}
export function curProjectId() {
  if (ui.route === 'project') {
    return ui.params.id ?? null;
  }
  return null;
}
/** @param {string | null | undefined} key @returns {string | null} */
export function projectFromKey(key) {
  if (!hasText(key)) {
    return null;
  }
  if (key.startsWith('p:')) {
    return key.slice(2);
  }
  if (key.startsWith('sv:')) {
    return D().savedViews.find(v => v.id === key.slice(3))?.project ?? null;
  }
  return null;
}

/** @template {string} Key @param {readonly Key[]} keys @param {unknown} key @returns {key is Key} */
export function isKey(keys, key) {
  return keys.some(allowed => allowed === key);
}

/** @param {unknown} error @param {string} fallback */
export function errorMessage(error, fallback) {
  return error instanceof Error && error.message !== '' ? error.message : fallback;
}

export function defaultProjectTab() {
  const value = S.prefs['defaultTab'];
  return typeof value === 'string' && value !== '' ? value : 'board';
}

/** @param {string} selector @returns {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null} */
export function input(selector) {
  return document.querySelector(selector);
}

/** @param {string} selector @returns {HTMLElement | null} */
export function element(selector) {
  return document.querySelector(selector);
}
