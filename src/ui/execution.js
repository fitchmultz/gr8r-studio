import { ago, esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { isClaimActive } from '../core/domain/lookups.js';
import { isTaskPrUrl } from '../core/domain/links.js';
import { projectLastAt } from '../core/domain/activity.js';
import { D, S } from '../core/store.js';
import { agentBadge, stIcon } from './helpers.js';
import { resolveActiveFilter } from '../features/mission-control.js';

/**
 * @typedef {import('../../types/fork-domain.js').TaskPrLink} TaskPrLink
 * @typedef {import('../../types/fork-domain.js').WorkspaceProject} WorkspaceProject
 * @typedef {import('../../types/fork-domain.js').WorkspaceTask} WorkspaceTask
 * @typedef {{ summary: string; commit: string; pr: string; verified: string; agent: string }} TaskReceiptView
 */

/**
 * @param {Record<string, unknown> | null | undefined} raw
 * @returns {TaskReceiptView | null}
 */
export function readTaskReceipt(raw) {
  if (!raw) {
    return null;
  }
  return {
    summary: typeof raw['summary'] === 'string' ? raw['summary'] : '',
    commit: typeof raw['commit'] === 'string' ? raw['commit'] : '',
    pr: typeof raw['pr'] === 'string' ? raw['pr'] : '',
    verified: typeof raw['verified'] === 'string' ? raw['verified'] : '',
    agent: typeof raw['agent'] === 'string' ? raw['agent'] : '',
  };
}

/**
 * @param {string | null | undefined} repo
 * @returns {string}
 */
function safeRepoLeaf(repo) {
  return typeof repo === 'string' ? (repo.split('/').pop() ?? '') : '';
}

/**
 * @param {WorkspaceProject | null | undefined} p
 * @returns {string}
 */
export const projectAge = p => {
  if (!p) {
    return '—';
  }
  const at = projectLastAt(D(), p);
  if (at > 0) {
    return ago(at);
  }
  /** @type {unknown} */
  const rawLast = p.last;
  return typeof rawLast === 'string' && rawLast.trim().length > 0 ? esc(rawLast) : '—';
};

export const needsPill = '<span class="exec-pill needs-pill">Needs you</span>';

/**
 * @param {WorkspaceTask} t
 * @returns {boolean}
 */
export const soloAssignee = t => t.assignee === D().me && !D().members.some(m => m.id !== D().me && m.status === 'active');

/**
 * @param {WorkspaceTask} t
 * @returns {string}
 */
export const taskLink = t =>
  `<button class="task-link" data-a="openTask" data-id="${esc(t.id)}" title="${esc(t.title)}">${stIcon(t.status, 12)}${esc(t.key)}</button>`;

/**
 * @param {TaskPrLink} pr
 * @param {boolean} [detailed]
 * @returns {string}
 */
export function prLink(pr, detailed = false) {
  const state = pr.state === 'open' && pr.draft === true ? 'draft' : (pr.state ?? '');
  const repoLeaf = safeRepoLeaf(pr.repo);
  const label = `${repoLeaf}#${pr.number}`;
  const body = `${ic(state === 'merged' ? 'git-merge' : 'git-pull-request', 12)}${esc(label)}${detailed ? ` · ${esc(state)}` : ''}`;
  const title = typeof pr.title === 'string' && pr.title.length > 0 ? pr.title : label;
  const attrs = `class="exec-pill pr-link" data-state="${esc(state)}" title="${esc(title)} (${esc(state)})"`;
  return isTaskPrUrl(pr.url) ? `<a ${attrs} href="${esc(pr.url)}" target="_blank" rel="noopener noreferrer">${body}</a>` : `<span ${attrs}>${body}</span>`;
}

/**
 * @param {WorkspaceTask} t
 * @returns {string}
 */
export function taskSignals(t) {
  const needs = t['hasNeedsOwner'] === true || D().notifs.some(n => n.task === t.id && n.type === 'blocker' && n.read !== true);
  return `${isClaimActive(t) ? agentBadge(t.claimedBy) : ''}${needs ? needsPill : ''}${(t.prs ?? []).map(pr => prLink(pr)).join('')}`;
}

/**
 * @param {string} key
 * @param {ReadonlyArray<string>} values
 * @returns {string}
 */
export function activeFilter(key, values) {
  return resolveActiveFilter(S.ui, key, values);
}

/**
 * @param {string} label
 * @param {string} key
 * @param {ReadonlyArray<readonly [string, string]>} options
 * @param {string} [value]
 * @returns {string}
 */
export function filterSelect(label, key, options, value) {
  const uiVal = S.ui[key];
  const current = value ?? (typeof uiVal === 'string' ? uiVal : '');
  const lower = label.toLowerCase();
  const items = options.map(([id, name]) => `<option value="${esc(id)}" ${current === id ? 'selected' : ''}>${esc(name)}</option>`).join('');
  return `<select class="select mc-select" aria-label="Filter by ${lower}" data-in="missionFilter" data-k="${key}"><option value="">All ${lower}s</option>${items}</select>`;
}
