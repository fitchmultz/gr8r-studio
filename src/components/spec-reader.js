import { ago, esc } from '../core/utils.js';
import { canSeeProject, formatTaskForApi, isClaimActive } from '../core/domain.js';
import { htmlToMarkdown, markdownToHtml } from '../core/markdown.js';
import { D, S, childrenOf, proj, task } from '../core/store.js';
import { agentBadge } from '../ui/helpers.js';
import { prLink, taskLink } from '../ui/execution.js';

export const specSource = t => t.descMd ?? htmlToMarkdown(t.desc || '');
export function specHtml(t) {
  const editing = S.ui.specEdit?.id === t.id;
  const tid = esc(t.id);
  return `<section class="spec-section"><div class="dsec-h"><h3>Specification</h3><div class="acts">${editing ? `<button class="btn btn-sm btn-ghost" data-a="cancelSpec">Cancel</button><button class="btn btn-sm btn-primary" data-a="saveSpec" data-id="${tid}">Save</button>` : `<button class="btn btn-secondary btn-sm" data-a="editSpec" data-id="${tid}">Edit spec <kbd>E</kbd></button>`}</div></div>${editing ? `<textarea id="spec-editor" class="textarea mono" data-in="specDraft" data-key-mod-enter="saveSpec" data-id="${tid}" data-autosize aria-label="Markdown specification">${esc(S.ui.specEdit.value)}</textarea>` : `<div class="md-prose">${markdownToHtml(specSource(t)) || '<p class="faint">No specification yet.</p>'}</div>`}</section>`;
}
export function executionHtml(t) {
  const info = formatTaskForApi(D(), t);
  const links = tasks =>
    tasks
      .filter(other => other && canSeeProject(D(), proj(other.project)))
      .map(taskLink)
      .join(' ');
  const field = (name, html) => (html ? `<div class="exec-field"><span>${name}</span><div>${html}</div></div>` : '');
  const receipt = t.receipt;
  const origin = info.discoveredFrom ? task(info.discoveredFrom) : null;
  const fields = [
    field(
      'Active claim',
      isClaimActive(t) &&
        `Claimed by ${agentBadge(t.claimedBy)} ${t.claimedAt ? '· ' + ago(t.claimedAt) : ''} <button class="link" data-a="releaseTaskClaim" data-id="${esc(t.id)}">Release claim</button>`,
    ),
    field(
      'Pull requests',
      (t.prs || []).map(pr => `<div class="exec-pr">${prLink(pr, true)}<span>${esc(pr.title)}</span><code>${esc(pr.headRef)}</code></div>`).join(''),
    ),
    field(
      'Completion receipt',
      receipt &&
        `<div class="receipt-summary">${esc(receipt.summary || 'Task completed')}</div><div class="receipt-facts">${receipt.commit ? `<code>Commit ${esc(receipt.commit)}</code>` : ''}${receipt.pr ? `<span>PR ${esc(receipt.pr)}</span>` : ''}${receipt.verified ? `<span>Verified: ${esc(receipt.verified)}</span>` : ''}${agentBadge(receipt.agent)}</div>`,
    ),
    field('Discovered from', origin && canSeeProject(D(), proj(origin.project)) && taskLink(origin)),
    field('Spawned follow-ups', links(info.spawnedTasks.map(other => task(other.id)).filter(Boolean))),
    field('Dependencies', links((t.deps || []).map(task).filter(Boolean))),
    field('Blocks', links(D().tasks.filter(other => !other.archived && other.deps?.includes(t.id)))),
    field('Sub-issues', links(childrenOf(t.id))),
  ].join('');
  return fields ? `<section class="execution"><h3>Execution &amp; provenance</h3>${fields}</section>` : '';
}
