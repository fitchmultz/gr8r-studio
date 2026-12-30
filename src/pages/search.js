/* ---------- SEARCH RESULTS ---------- */
import { ago, esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { D, S, mem, pColor, proj, task } from '../core/store.js';
import { searchWorkspace } from '../core/domain/query.js';
import { stripHtml } from '../core/markdown/plain-text.js';
import { FT, av, empty, hl, pIcon, pStatus, stIcon } from '../ui/helpers.js';

/**
 * @typedef {import('../../types/fork-domain.js').WorkspaceComment} WorkspaceComment
 * @typedef {import('../../types/fork-domain.js').WorkspaceDoc} WorkspaceDoc
 * @typedef {import('../../types/fork-domain.js').WorkspaceFile} WorkspaceFile
 * @typedef {import('../../types/fork-domain.js').WorkspaceProject} WorkspaceProject
 * @typedef {import('../../types/fork-domain.js').WorkspaceTask} WorkspaceTask
 * @typedef {'tasks' | 'projects' | 'docs' | 'files' | 'comments'} SearchResultKey
 * @typedef {'all' | SearchResultKey} SearchCategory
 */

/** @type {ReadonlyArray<readonly [SearchCategory, string]>} */
const SEARCH_CATS = [
  ['all', 'All'],
  ['tasks', 'Tasks'],
  ['projects', 'Projects'],
  ['docs', 'Docs'],
  ['files', 'Files'],
  ['comments', 'Comments'],
];

/** @type {ReadonlyArray<SearchResultKey>} */
const RESULT_KEYS = ['tasks', 'projects', 'docs', 'files', 'comments'];

const FALLBACK_FILE_TYPE = { c: '#6B7280', i: 'file', n: 'File' };

/**
 * @param {string | null | undefined} text
 * @param {string} q
 * @param {number} [max]
 * @returns {string}
 */
function snippet(text, q, max = 110) {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length === 0) {
    return '';
  }
  const tokens = q
    .toLowerCase()
    .split(/\s+/)
    .filter(tok => tok.length > 0);
  const lower = clean.toLowerCase();
  let hit = -1;
  for (const tok of tokens) {
    const i = lower.indexOf(tok);
    if (i >= 0 && (hit < 0 || i < hit)) {
      hit = i;
    }
  }
  if (hit < 0) {
    return '';
  }
  const start = Math.max(0, hit - 30);
  const end = Math.min(clean.length, start + max);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

/**
 * @param {string} q
 * @returns {ReturnType<typeof searchWorkspace>}
 */
export function searchAll(q) {
  return searchWorkspace(D(), q, { actor: D().me, limit: null });
}

/**
 * @param {string} value
 * @returns {SearchCategory}
 */
function normalizeSearchCat(value) {
  for (const [key] of SEARCH_CATS) {
    if (key === value) {
      return key;
    }
  }
  return 'all';
}

/**
 * @param {SearchCategory} cat
 * @param {SearchResultKey} key
 * @param {string} title
 * @param {number} count
 * @param {string} html
 * @returns {string}
 */
function renderSearchSection(cat, key, title, count, html) {
  if ((cat !== 'all' && cat !== key) || count === 0) {
    return '';
  }
  return `<section style="margin-bottom:22px"><div class="eyebrow" style="margin-bottom:6px">${title} · ${count}</div><div class="panel" style="overflow:hidden">${html}</div></section>`;
}

/**
 * @param {ReadonlyArray<WorkspaceTask>} tasks
 * @param {string} needle
 * @returns {string}
 */
function renderTaskResults(tasks, needle) {
  return tasks
    .map(t => {
      const descText = typeof t.descMd === 'string' && t.descMd.length > 0 ? t.descMd : stripHtml(t.desc ?? '');
      const snip = snippet(descText, needle);
      const p = proj(t.project);
      return `<div class="mini" data-a="openTask" data-id="${esc(t.id)}">${stIcon(t.status)}<span class="mono faint" style="font-size:11px">${esc(t.key)}</span><div class="grow" style="min-width:0"><div class="tt">${hl(t.title, needle)}</div>${snip.length > 0 ? `<div class="faint trunc" style="font-size:12px">${hl(snip, needle)}</div>` : ''}</div><span class="pj"><span class="pdot" style="--c:${pColor(p)}"></span>${esc(p?.name ?? '')}</span>${av(t.assignee, 'sm')}</div>`;
    })
    .join('');
}

/**
 * @param {ReadonlyArray<WorkspaceProject>} projects
 * @param {string} needle
 * @returns {string}
 */
function renderProjectResults(projects, needle) {
  return projects
    .map(
      p =>
        `<div class="mini" data-a="go" data-r="project" data-id="${esc(p.id)}">${pIcon(p, '', 13)}<span class="tt">${hl(p.name, needle)} <span class="faint" style="font-size:12px">— ${hl((p.desc ?? '').slice(0, 70), needle)}…</span></span>${pStatus(p.status)}</div>`,
    )
    .join('');
}

/**
 * @param {ReadonlyArray<WorkspaceDoc>} docs
 * @param {string} needle
 * @returns {string}
 */
function renderDocResults(docs, needle) {
  return docs
    .map(doc => {
      const snip = snippet(doc.body ?? '', needle);
      return `<div class="mini" data-a="openDocSearch" data-project="${esc(doc.project ?? '')}" data-id="${esc(doc.id)}">${ic('file-text', 14)}<div class="grow" style="min-width:0"><div class="tt">${hl(doc.title, needle)}</div>${snip.length > 0 ? `<div class="faint trunc" style="font-size:12px">${hl(snip, needle)}</div>` : ''}</div><span class="faint" style="font-size:12px">${esc(proj(doc.project)?.name ?? '')}</span></div>`;
    })
    .join('');
}

/**
 * @param {ReadonlyArray<WorkspaceFile>} files
 * @param {string} needle
 * @returns {string}
 */
function renderFileResults(files, needle) {
  return files
    .map(f => {
      const ft = (typeof f.type === 'string' ? FT[f.type] : undefined) ?? FALLBACK_FILE_TYPE;
      const projectName = proj(f.project)?.name ?? '';
      return `<div class="mini" data-a="previewFile" data-id="${esc(f.id)}"><span class="ftype" style="--c:${ft.c}">${ic(ft.i, 14)}</span><span class="tt">${hl(f.name ?? '', needle)}</span><span class="faint" style="font-size:12px">${esc(f.size ?? '')} · ${esc(projectName)}</span></div>`;
    })
    .join('');
}

/**
 * @param {ReadonlyArray<WorkspaceComment>} comments
 * @param {string} needle
 * @returns {string}
 */
function renderCommentResults(comments, needle) {
  return comments
    .map(c => {
      let text = c.text;
      if (c.text.length > 180) {
        const cut = snippet(c.text, needle, 180);
        text = cut.length > 0 ? cut : c.text;
      }
      const author = mem(c.by)?.name ?? c.agent ?? 'Workspace';
      const taskTitle = task(c.task)?.title ?? '';
      return `<div class="mini" style="align-items:flex-start;padding-top:10px;padding-bottom:10px" data-a="openSearchComment" data-id="${esc(c.task)}" data-cid="${esc(c.id)}">${av(c.by, 'sm')}<div class="grow" style="min-width:0"><div style="font-size:12px" class="muted"><b style="color:var(--text);font-weight:500">${esc(author)}</b> on ${esc(taskTitle)} · ${ago(c.at ?? 0)}</div><div style="font-size:13px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden">${hl(text, needle)}</div></div></div>`;
    })
    .join('');
}

/**
 * @param {ReadonlyArray<string>} recent
 * @returns {string}
 */
function renderIdleSearch(recent) {
  if (recent.length > 0) {
    return `<div class="row" style="gap:6px;flex-wrap:wrap"><span class="faint" style="font-size:12.5px">Recent:</span>${recent.map(s => `<button class="badge" data-a="setSearch" data-q="${esc(s)}">${ic('history', 11)}${esc(s)}</button>`).join('')}</div>`;
  }
  return '<p class="faint" style="font-size:12.5px">Type to search tasks, projects, docs, files, and comments.</p>';
}

/**
 * @param {SearchCategory} cat
 * @param {string} catName
 * @param {number} total
 * @param {string} needle
 * @returns {string}
 */
function renderNoSearchResults(cat, catName, total, needle) {
  const otherCatsHaveMatches = cat !== 'all' && total > 0;
  const title = otherCatsHaveMatches ? `No ${catName} results` : 'No results found';
  const body = otherCatsHaveMatches
    ? `No ${catName.toLowerCase()} match “${needle}”.`
    : `Nothing matches “${needle}”. Try a different term or check the spelling.`;
  const btn = otherCatsHaveMatches
    ? '<button class="btn btn-secondary btn-sm" data-a="set" data-k="searchCat" data-v="all">Show all results</button>'
    : '<button class="btn btn-secondary btn-sm" data-a="setSearch" data-q="">Clear search</button>';
  return `<div class="panel">${empty('search-x', title, body, btn)}</div>`;
}

/** @returns {string} */
export function pageSearch() {
  const q = S.ui.searchQ;
  const needle = q.trim();
  const r = searchAll(q);
  const cat = normalizeSearchCat(S.ui.searchCat);
  const total = RESULT_KEYS.reduce((n, key) => n + r[key].length, 0);
  /**
   * @param {SearchCategory} k
   * @returns {number}
   */
  const catCount = k => (k === 'all' ? total : r[k].length);
  const catName = SEARCH_CATS.find(([k]) => k === cat)?.[1] ?? 'results';
  const recent = D().recentSearches;
  /** @type {string} */
  let body;
  if (needle.length === 0) {
    body = renderIdleSearch(recent);
  } else if (catCount(cat) > 0) {
    body =
      renderSearchSection(cat, 'tasks', 'Tasks', r.tasks.length, renderTaskResults(r.tasks, needle)) +
      renderSearchSection(cat, 'projects', 'Projects', r.projects.length, renderProjectResults(r.projects, needle)) +
      renderSearchSection(cat, 'docs', 'Docs', r.docs.length, renderDocResults(r.docs, needle)) +
      renderSearchSection(cat, 'files', 'Files', r.files.length, renderFileResults(r.files, needle)) +
      renderSearchSection(cat, 'comments', 'Comments', r.comments.length, renderCommentResults(r.comments, needle));
  } else {
    body = renderNoSearchResults(cat, catName, total, needle);
  }
  const tabsHtml = SEARCH_CATS.map(
    ([k, n]) =>
      `<button role="tab" aria-selected="${cat === k}" class="tab ${cat === k ? 'on' : ''}" data-a="set" data-k="searchCat" data-v="${k}">${n}<span class="cnt">${catCount(k)}</span></button>`,
  ).join('');
  return `<div class="page" style="max-width:860px">
    <div class="inwrap" style="margin-bottom:14px">${ic('search', 16)}<input class="input input-lg" id="search-page-q" data-in="searchQ" placeholder="Search tasks, projects, docs, files, and comments" value="${esc(q)}" style="padding-left:34px;font-size:15px" aria-label="Search"></div>
    <div class="tabs" role="tablist" aria-label="Search categories" style="margin-bottom:18px">${tabsHtml}</div>
    ${body}
  </div>`;
}
