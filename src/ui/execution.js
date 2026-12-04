import { ago, esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { isClaimActive, projectLastAt } from '../core/domain.js';
import { D, S } from '../core/store.js';
import { agentBadge, stIcon } from './helpers.js';
import { resolveActiveFilter } from '../features/mission-control.js';

export const projectAge = p => {
  const at = projectLastAt(D(), p);
  return at ? ago(at) : typeof p?.last === 'string' && p.last.trim() ? esc(p.last) : '—';
};
export const needsPill = '<span class="exec-pill needs-pill">Needs you</span>';
export const soloAssignee = t => t.assignee === D().me && !D().members.some(m => m.id !== D().me && m.status === 'active');
export const taskLink = t =>
  `<button class="task-link" data-a="openTask" data-id="${esc(t.id)}" title="${esc(t.title)}">${stIcon(t.status, 12)}${esc(t.key)}</button>`;
export function prLink(pr, detailed = false) {
  const state = pr.state === 'open' && pr.draft ? 'draft' : pr.state;
  const label = `${(pr.repo || '').split('/').pop()}#${pr.number}`;
  const body = `${ic(state === 'merged' ? 'git-merge' : 'git-pull-request', 12)}${esc(label)}${detailed ? ` · ${esc(state)}` : ''}`;
  const attrs = `class="exec-pill pr-link" data-state="${esc(state)}" title="${esc(pr.title || label)} (${esc(state)})"`;
  return /^https?:\/\/\S+$/i.test(pr.url || '')
    ? `<a ${attrs} href="${esc(pr.url)}" target="_blank" rel="noopener noreferrer">${body}</a>`
    : `<span ${attrs}>${body}</span>`;
}
export function taskSignals(t) {
  const needs = t.hasNeedsOwner || D().notifs.some(n => n.task === t.id && n.type === 'blocker' && !n.read);
  return `${isClaimActive(t) ? agentBadge(t.claimedBy) : ''}${needs ? needsPill : ''}${(t.prs || []).map(pr => prLink(pr)).join('')}`;
}
export function activeFilter(key, values) {
  return resolveActiveFilter(S.ui, key, values);
}
export function filterSelect(label, key, options, value = S.ui[key] || '') {
  return `<select class="select mc-select" aria-label="Filter by ${label.toLowerCase()}" data-in="missionFilter" data-k="${key}"><option value="">All ${label.toLowerCase()}s</option>${options.map(([id, name]) => `<option value="${esc(id)}" ${value === id ? 'selected' : ''}>${esc(name)}</option>`).join('')}</select>`;
}
