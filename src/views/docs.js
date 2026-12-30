/* ---------- PROJECT DOCS ---------- */
import { ago, esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { docsOfProject } from '../core/domain/files.js';
import { markdownToHtml } from '../core/markdown/to-html.js';
import { D, S, mem } from '../core/store.js';
import { agentBadge, av, empty } from '../ui/helpers.js';

/**
 * @typedef {import('../../types/fork-domain.js').WorkspaceDoc} WorkspaceDoc
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {string} pid
 * @param {ReadonlyArray<WorkspaceDoc>} docs
 * @returns {WorkspaceDoc | null}
 */
function resolveSelectedDoc(pid, docs) {
  const rawParamDoc = S.ui.params['doc'];
  const paramDoc = typeof rawParamDoc === 'string' && rawParamDoc.length > 0 ? rawParamDoc : '';
  const docSel = S.ui['docSel'];
  const storedDoc = isRecord(docSel) && typeof docSel[pid] === 'string' ? docSel[pid] : '';
  let selId = docs[0]?.id ?? null;
  if (paramDoc.length > 0) {
    selId = paramDoc;
  } else if (storedDoc.length > 0) {
    selId = storedDoc;
  }
  return docs.find(d => d.id === selId || d.slug === selId) ?? docs[0] ?? null;
}

/**
 * @param {WorkspaceDoc} d
 * @param {string} pid
 * @param {WorkspaceDoc | null} sel
 * @returns {string}
 */
function docListItemHtml(d, pid, sel) {
  const active = sel !== null && sel.id === d.id;
  const currentAttr = active ? ' aria-current="true"' : '';
  return `<button class="row docs-item${active ? ' is-active' : ''}"${currentAttr} data-a="selDoc" data-project="${esc(pid)}" data-id="${esc(d.id)}">
                  ${ic(d.pinned === true ? 'pin' : 'file-text', 14)}
                  <div class="grow docs-item-body">
                    <div class="trunc docs-item-title">${esc(d.title)}</div>
                    <div class="faint trunc docs-item-meta">${esc(d.slug ?? '')} · ${ago(d.updated ?? 0)}</div>
                  </div>
                </button>`;
}

/**
 * @param {WorkspaceDoc} sel
 * @param {string} docId
 * @param {boolean} isEditing
 * @returns {string}
 */
function docEditorMetaHtml(sel, docId, isEditing) {
  const authorId = typeof sel.updatedBy === 'string' && sel.updatedBy.length > 0 ? sel.updatedBy : (sel.by ?? '');
  const authorName = mem(authorId)?.name ?? 'Owner';
  const badge = typeof sel.agent === 'string' && sel.agent.length > 0 ? agentBadge(sel.agent) : '';
  const pinned = sel.pinned === true;
  return `<div class="row docs-editor-meta">
                  <span class="mono">${esc(sel.slug ?? '')}</span>
                  <span>·</span>
                  <span class="row docs-author">${av(authorId, 'xs', false)}Updated ${ago(sel.updated ?? 0)} by ${esc(authorName)}</span>
                  ${badge}
                  <span class="sp"></span>
                  <button class="btn btn-ghost btn-sm" data-a="toggleEditDoc" data-id="${docId}" aria-pressed="${isEditing}">${ic(isEditing ? 'eye' : 'edit-3', 13)}${isEditing ? 'Preview' : 'Edit'}</button>
                  <button class="btn btn-ghost btn-sm" data-a="togglePinDoc" data-id="${docId}" aria-pressed="${pinned}">${ic('pin', 13)}${pinned ? 'Pinned' : 'Pin'}</button>
                  <button class="ibtn ibtn-sm docs-delete-btn" data-a="deleteDoc" data-id="${docId}" aria-label="Delete doc">${ic('trash-2', 14)}</button>
                </div>`;
}

/**
 * @param {WorkspaceDoc} sel
 * @param {boolean} isEditing
 * @returns {string}
 */
function docEditorHtml(sel, isEditing) {
  const bodyText = sel.body ?? '';
  const docId = esc(sel.id);
  const editorOrPreview = isEditing
    ? `<textarea class="input mono docs-body-input" id="doc-body" data-in="docBody" data-id="${docId}" placeholder="Write Markdown (# headings, - lists, \`\`\` code fences, [links](https://…))…" aria-label="Document Markdown">${esc(bodyText)}</textarea>`
    : `<div><div class="md-prose docs-preview">${bodyText.length > 0 ? markdownToHtml(bodyText) : '<p class="faint">Empty document — click Edit to write Markdown.</p>'}</div></div>`;
  return `<div class="docs-editor">
                ${docEditorMetaHtml(sel, docId, isEditing)}
                <textarea class="ttl-edit docs-title-input" id="doc-title" rows="1" data-autosize data-blur="commitDocTitle" data-key-enter="blur" data-id="${docId}" aria-label="Document title">${esc(sel.title)}</textarea>
                ${editorOrPreview}
              </div>`;
}

/**
 * @param {string} pid
 * @returns {string}
 */
export function docsHtml(pid) {
  const docs = docsOfProject(D(), pid);
  const sel = resolveSelectedDoc(pid, docs);
  const docEdit = S.ui['docEdit'];
  const editFlag = sel && isRecord(docEdit) ? docEdit[sel.id] : undefined;
  let isEditing = false;
  if (sel) {
    isEditing = typeof editFlag === 'boolean' ? editFlag : (sel.body ?? '').length === 0;
  }
  const sidebarItems = docs.length > 0 ? docs.map(d => docListItemHtml(d, pid, sel)).join('') : '<div class="faint docs-empty-list">No docs yet.</div>';
  const mainContent = sel
    ? docEditorHtml(sel, isEditing)
    : empty(
        'file-text',
        'Project Docs',
        'Keep architecture specs, runbooks, and agent context right alongside project tasks.',
        `<button class="btn btn-primary btn-sm" data-a="newDoc" data-project="${esc(pid)}">${ic('plus', 13)}Create first doc</button>`,
      );

  return `<div class="toolbar">
      <span class="muted docs-count">${docs.length} document${docs.length === 1 ? '' : 's'}</span>
      <span class="sp"></span>
      <button class="btn btn-primary btn-sm" data-a="newDoc" data-project="${esc(pid)}">${ic('plus', 13)}New doc</button>
    </div>
    <div class="docs-grid">
      <div class="docs-sidebar">
        ${sidebarItems}
      </div>
      <div class="docs-main">
        ${mainContent}
      </div>
    </div>`;
}
