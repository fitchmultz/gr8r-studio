import { stripMarkdownCodeAndComments } from '../markdown/plain-text.js';
import { markdownToHtml } from '../markdown/to-html.js';
import { htmlToMarkdown } from '../markdown/to-markdown.js';
import { isPlainObject, hasNumber } from './base.js';
import { taskDescription } from './validation.js';
/** @import { TaskPrLink, WorkspaceTask } from '../../../types/fork-domain.js' */

/** @param {unknown} url */
export function isTaskPrUrl(url) {
  return typeof url === 'string' && /^https?:\/\/\S+$/i.test(url) && URL.canParse(url);
}

/** @param {unknown} raw */
export function normalizeTaskPrLinks(raw) {
  return Array.isArray(raw) ? raw.map(normalizeTaskPrLink).filter(item => item !== null) : [];
}

const VALID_PR_STATES = new Set(['open', 'closed', 'merged']);

/** @param {unknown} rawState @param {unknown} merged @returns {'open' | 'closed' | 'merged' | null} */
function normalizePrState(rawState, merged) {
  let normalized = '';
  if (rawState !== undefined && rawState !== null && rawState !== '') {
    if (typeof rawState !== 'string') {
      return null;
    }
    normalized = rawState.trim().toLowerCase();
    if (!VALID_PR_STATES.has(normalized)) {
      return null;
    }
  }
  if (Boolean(merged) || normalized === 'merged') {
    return 'merged';
  }
  return normalized === 'closed' ? 'closed' : 'open';
}

/** @param {unknown} input */
export function normalizeTaskPrLink(input) {
  if (!isPlainObject(input) || typeof input['repo'] !== 'string' || !['string', 'number'].includes(typeof input['number'])) {
    return null;
  }
  const raw = input;
  const repo = input['repo'].trim();
  const number = Number(raw['number']);
  if (repo === '' || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isInteger(number) || number <= 0) {
    return null;
  }
  const state = normalizePrState(raw['state'], raw['merged']);
  if (state === null) {
    return null;
  }
  const prState = state;
  const rawUrl = typeof raw['url'] === 'string' ? raw['url'].trim() : '';
  const url = isTaskPrUrl(rawUrl) ? rawUrl : `https://github.com/${repo}/pull/${number}`;
  const out = linkMetadata();
  addLinkHistory();
  return out;
  function addLinkHistory() {
    for (const key of /** @type {const} */ (['createdAt', 'observedOpenAt', 'linkedSeq', 'mergedSeq', 'mergedAt'])) {
      if ((key === 'mergedSeq' || key === 'mergedAt') && prState !== 'merged') {
        continue;
      }
      const value = raw[key];
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        out[key] = value;
      }
    }
    if (prState === 'merged' && Boolean(raw['mergedAtExact'])) {
      out.mergedAtExact = true;
    }
    if (raw['source'] === 'mention') {
      out.source = 'mention';
    }
  }

  function linkMetadata() {
    /** @type {TaskPrLink} */
    const nextOut = {
      repo,
      number,
      title: typeof raw['title'] === 'string' ? raw['title'].trim() : '',
      url,
      headRef: typeof raw['headRef'] === 'string' ? raw['headRef'].trim() : '',
      state: prState,
      draft: prState === 'open' ? Boolean(raw['draft']) : false,
      closing: raw['closing'] !== undefined ? Boolean(raw['closing']) : true,
      updatedAt: typeof raw['updatedAt'] === 'number' && Number.isFinite(raw['updatedAt']) ? raw['updatedAt'] : 0,
    };

    return nextOut;
  }
}

/** @param {string} repo @param {number} number */
export const pullRequestKey = (repo, number) => `${repo.toLowerCase()}#${number}`;

/** @param {unknown} text */
export function* mentionedPullRequests(text) {
  const clean = stripMarkdownCodeAndComments(text);
  const urls = /(?<![\w/:.])https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)(?![\w-])/gi;
  for (const [, repo = '', digits] of clean.matchAll(urls)) {
    const number = Number(digits);
    yield { key: pullRequestKey(repo, number), repo, number };
  }
}

/** @param {WorkspaceTask} task @param {unknown} text */
export function attachMentionedPullRequests(task, text) {
  const prs = Array.isArray(task.prs) ? task.prs : [];
  const linked = new Set(prs.map(pr => pullRequestKey(pr.repo, pr.number)));
  const previousCount = prs.length;
  for (const { key, repo, number } of mentionedPullRequests(text)) {
    if (linked.has(key)) {
      continue;
    }
    const link = normalizeTaskPrLink({ repo, number, state: task.status === 'done' ? 'merged' : 'open', closing: false, source: 'mention' });
    if (!link) {
      continue;
    }
    task.prs = prs;
    prs.push(link);
    linked.add(key);
  }
  return prs.length !== previousCount;
}

/** @param {TaskPrLink} link */
export const isMentionStub = link => link.source === 'mention' && !hasNumber(link.linkedSeq);

/** @param {TaskPrLink[]|undefined} previous @param {TaskPrLink[]|undefined} incoming */
export function mergeMentionStubs(previous, incoming) {
  if (!Array.isArray(previous) || !Array.isArray(incoming) || !incoming.some(isMentionStub)) {
    return incoming;
  }
  // Browser comments can generate a stub while GitHub sync adds metadata for the same PR.
  const merged = new Map(incoming.map(link => [pullRequestKey(link.repo, link.number), link]));
  for (const pr of previous) {
    const key = pullRequestKey(pr.repo, pr.number);
    const next = merged.get(key);
    if (!next) {
      merged.set(key, pr);
    } else if ((isMentionStub(next) && !isMentionStub(pr)) || (pr.updatedAt ?? 0) > (next.updatedAt ?? 0)) {
      merged.set(key, next.source === 'mention' && pr.closing === true ? { ...pr, source: 'mention' } : pr);
    }
  }
  return [...merged.values()];
}

/** @param {WorkspaceTask} t */
export function reconcileTaskDescription(t, legacyHtml = false) {
  const md = legacyHtml ? htmlToMarkdown(t.desc) : taskDescription(t);
  const html = markdownToHtml(md);
  const changed = t.descMd !== md || t.desc !== html;
  t.descMd = md;
  t.desc = html;
  return attachMentionedPullRequests(t, md) || changed;
}
