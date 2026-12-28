import { ago, esc } from '../core/utils.js';
import { canSeeProject, formatTaskForApi, isClaimActive } from '../core/domain.js';
import { htmlToMarkdown, markdownToHtml } from '../core/markdown.js';
import { D, S, childrenOf, proj, task } from '../core/store.js';
import { agentBadge } from '../ui/helpers.js';
import { prLink, taskLink } from '../ui/execution.js';

/**
 * @typedef {import('../../types/fork-domain.js').WorkspaceTask} WorkspaceTask
 * @typedef {{ id: string; value: string }} SpecEditState
 * @typedef {{ summary: string; commit: string; pr: string; verified: string; agent: string }} ReceiptView
 */

/**
 * @param {unknown} value
 * @returns {SpecEditState | null}
 */
function readSpecEdit(value) {
  if (typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string' && 'value' in value && typeof value.value === 'string') {
    return { id: value.id, value: value.value };
  }
  return null;
}

/**
 * @param {Record<string, unknown> | null | undefined} raw
 * @returns {ReceiptView | null}
 */
function readReceipt(raw) {
  if (!raw) {
    return null;
  }
  return {
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    commit: typeof raw.commit === 'string' ? raw.commit : '',
    pr: typeof raw.pr === 'string' ? raw.pr : '',
    verified: typeof raw.verified === 'string' ? raw.verified : '',
    agent: typeof raw.agent === 'string' ? raw.agent : '',
  };
}

/**
 * @param {WorkspaceTask} t
 * @returns {string}
 */
export const specSource = t => t.descMd ?? htmlToMarkdown(t.desc ?? '');

/**
 * @param {WorkspaceTask} t
 * @returns {string}
 */
export function specHtml(t) {
  const specEdit = readSpecEdit(S.ui.specEdit);
  const editing = specEdit !== null && specEdit.id === t.id;
  const tid = esc(t.id);
  const actions = editing
    ? `<button class="btn btn-sm btn-ghost" data-a="cancelSpec">Cancel</button><button class="btn btn-sm btn-primary" data-a="saveSpec" data-id="${tid}">Save</button>`
    : `<button class="btn btn-secondary btn-sm" data-a="editSpec" data-id="${tid}">Edit spec <kbd>E</kbd></button>`;
  /** @type {string} */
  let body;
  if (editing) {
    body = `<textarea id="spec-editor" class="textarea mono" data-in="specDraft" data-key-mod-enter="saveSpec" data-id="${tid}" data-autosize aria-label="Markdown specification">${esc(specEdit.value)}</textarea>`;
  } else {
    const rendered = markdownToHtml(specSource(t));
    body = `<div class="md-prose">${rendered.length > 0 ? rendered : '<p class="faint">No specification yet.</p>'}</div>`;
  }
  return `<section class="spec-section"><div class="dsec-h"><h3>Specification</h3><div class="acts">${actions}</div></div>${body}</section>`;
}

/**
 * @param {ReadonlyArray<WorkspaceTask | undefined>} tasks
 * @returns {string}
 */
function visibleTaskLinks(tasks) {
  return tasks
    .filter(
      /** @returns {other is WorkspaceTask} */ other => {
        if (!other) {
          return false;
        }
        const p = proj(other.project);
        return p !== undefined && canSeeProject(D(), p);
      },
    )
    .map(taskLink)
    .join(' ');
}

/**
 * @param {string} name
 * @param {string} html
 * @returns {string}
 */
function execField(name, html) {
  return html.length > 0 ? `<div class="exec-field"><span>${name}</span><div>${html}</div></div>` : '';
}

/**
 * @param {ReceiptView | null} receipt
 * @returns {string}
 */
function receiptFieldHtml(receipt) {
  if (!receipt) {
    return '';
  }
  const summary = receipt.summary.length > 0 ? receipt.summary : 'Task completed';
  const commit = receipt.commit.length > 0 ? `<code>Commit ${esc(receipt.commit)}</code>` : '';
  const pr = receipt.pr.length > 0 ? `<span>PR ${esc(receipt.pr)}</span>` : '';
  const verified = receipt.verified.length > 0 ? `<span>Verified: ${esc(receipt.verified)}</span>` : '';
  return `<div class="receipt-summary">${esc(summary)}</div><div class="receipt-facts">${commit}${pr}${verified}${agentBadge(receipt.agent)}</div>`;
}

/**
 * @param {WorkspaceTask} t
 * @returns {string}
 */
export function executionHtml(t) {
  const info = formatTaskForApi(D(), t);
  const receipt = readReceipt(t.receipt);
  const origin = typeof info.discoveredFrom === 'string' && info.discoveredFrom.length > 0 ? task(info.discoveredFrom) : undefined;
  const originProj = origin ? proj(origin.project) : undefined;
  const claimHtml = isClaimActive(t)
    ? `Claimed by ${agentBadge(t.claimedBy)} ${typeof t.claimedAt === 'number' && t.claimedAt !== 0 ? `· ${ago(t.claimedAt)}` : ''} <button class="link" data-a="releaseTaskClaim" data-id="${esc(t.id)}">Release claim</button>`
    : '';
  const prsHtml = (t.prs ?? [])
    .map(pr => `<div class="exec-pr">${prLink(pr, true)}<span>${esc(pr.title)}</span><code>${esc(pr.headRef)}</code></div>`)
    .join('');
  const originHtml = origin && originProj && canSeeProject(D(), originProj) ? taskLink(origin) : '';
  const fields = [
    execField('Active claim', claimHtml),
    execField('Pull requests', prsHtml),
    execField('Completion receipt', receiptFieldHtml(receipt)),
    execField('Discovered from', originHtml),
    execField('Spawned follow-ups', visibleTaskLinks(info.spawnedTasks.map(other => task(other.id)))),
    execField('Dependencies', visibleTaskLinks(t.deps.map(task))),
    execField('Blocks', visibleTaskLinks(D().tasks.filter(other => other.archived !== true && other.deps.includes(t.id)))),
    execField('Sub-issues', visibleTaskLinks(childrenOf(t.id))),
  ].join('');
  return fields.length > 0 ? `<section class="execution"><h3>Execution &amp; provenance</h3>${fields}</section>` : '';
}
