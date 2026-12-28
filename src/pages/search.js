/* ---------- SEARCH RESULTS ---------- */
import { ago, esc } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { D, S, mem, pColor, proj, task } from '../core/store.js';
import { searchWorkspace } from '../core/domain.js';
import { stripHtml } from '../core/markdown.js';
import { FT, av, empty, hl, pIcon, pStatus, stIcon } from '../ui/helpers.js';

function snippet(text, q, max = 110) {
  const clean = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
  const lower = clean.toLowerCase();
  let hit = -1;
  for (const tok of tokens) {
    const i = lower.indexOf(tok);
    if (i >= 0 && (hit < 0 || i < hit)) hit = i;
  }
  if (hit < 0) return '';
  const start = Math.max(0, hit - 30);
  const end = Math.min(clean.length, start + max);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

export function searchAll(q) {
  return searchWorkspace(D(), q, { actor: D().me, limit: null });
}
export function pageSearch() {
  const q = S.ui.searchQ;
  const needle = q.trim();
  const r = searchAll(q);
  const cat = S.ui.searchCat;
  const cats = [
    ['all', 'All'],
    ['tasks', 'Tasks'],
    ['projects', 'Projects'],
    ['docs', 'Docs'],
    ['files', 'Files'],
    ['comments', 'Comments'],
  ];
  const total = cats.slice(1).reduce((n, [key]) => n + r[key].length, 0);
  const catCount = k => (k === 'all' ? total : r[k].length);
  const catName = cats.find(([k]) => k === cat)?.[1] || 'results';
  const sec = (k, title, html) =>
    (cat === 'all' || cat === k) && r[k].length
      ? `<section style="margin-bottom:22px"><div class="eyebrow" style="margin-bottom:6px">${title} · ${r[k].length}</div><div class="panel" style="overflow:hidden">${html}</div></section>`
      : '';
  const recent = D().recentSearches;
  return `<div class="page" style="max-width:860px">
    <div class="inwrap" style="margin-bottom:14px">${ic('search', 16)}<input class="input input-lg" id="search-page-q" data-in="searchQ" placeholder="Search tasks, projects, docs, files, and comments" value="${esc(q)}" style="padding-left:34px;font-size:15px" aria-label="Search"></div>
    <div class="tabs" role="tablist" aria-label="Search categories" style="margin-bottom:18px">${cats.map(([k, n]) => `<button role="tab" aria-selected="${cat === k}" class="tab ${cat === k ? 'on' : ''}" data-a="set" data-k="searchCat" data-v="${k}">${n}<span class="cnt">${catCount(k)}</span></button>`).join('')}</div>
    ${
      !needle
        ? recent.length
          ? `<div class="row" style="gap:6px;flex-wrap:wrap"><span class="faint" style="font-size:12.5px">Recent:</span>${recent.map(s => `<button class="badge" data-a="setSearch" data-q="${esc(s)}">${ic('history', 11)}${esc(s)}</button>`).join('')}</div>`
          : `<p class="faint" style="font-size:12.5px">Type to search tasks, projects, docs, files, and comments.</p>`
        : catCount(cat)
          ? sec(
              'tasks',
              'Tasks',
              r.tasks
                .map(t => {
                  const snip = snippet(t.descMd || stripHtml(t.desc || ''), needle);
                  return `<div class="mini" data-a="openTask" data-id="${esc(t.id)}">${stIcon(t.status)}<span class="mono faint" style="font-size:11px">${esc(t.key)}</span><div class="grow" style="min-width:0"><div class="tt">${hl(t.title, needle)}</div>${snip ? `<div class="faint trunc" style="font-size:12px">${hl(snip, needle)}</div>` : ''}</div><span class="pj"><span class="pdot" style="--c:${pColor(proj(t.project))}"></span>${esc(proj(t.project).name)}</span>${av(t.assignee, 'sm')}</div>`;
                })
                .join(''),
            ) +
            sec(
              'projects',
              'Projects',
              r.projects
                .map(
                  p =>
                    `<div class="mini" data-a="go" data-r="project" data-id="${p.id}">${pIcon(p, '', 13)}<span class="tt">${hl(p.name, needle)} <span class="faint" style="font-size:12px">— ${hl(p.desc.slice(0, 70), needle)}…</span></span>${pStatus(p.status)}</div>`,
                )
                .join(''),
            ) +
            sec(
              'docs',
              'Docs',
              (r.docs || [])
                .map(doc => {
                  const snip = snippet(doc.body || '', needle);
                  return `<div class="mini" data-a="openDocSearch" data-project="${doc.project}" data-id="${doc.id}">${ic('file-text', 14)}<div class="grow" style="min-width:0"><div class="tt">${hl(doc.title, needle)}</div>${snip ? `<div class="faint trunc" style="font-size:12px">${hl(snip, needle)}</div>` : ''}</div><span class="faint" style="font-size:12px">${esc(proj(doc.project)?.name || '')}</span></div>`;
                })
                .join(''),
            ) +
            sec(
              'files',
              'Files',
              r.files
                .map(
                  f =>
                    `<div class="mini" data-a="previewFile" data-id="${esc(f.id)}"><span class="ftype" style="--c:${FT[f.type].c}">${ic(FT[f.type].i, 14)}</span><span class="tt">${hl(f.name, needle)}</span><span class="faint" style="font-size:12px">${esc(f.size)} · ${esc(proj(f.project).name)}</span></div>`,
                )
                .join(''),
            ) +
            sec(
              'comments',
              'Comments',
              r.comments
                .map(c => {
                  const text = c.text.length > 180 ? snippet(c.text, needle, 180) || c.text : c.text;
                  return `<div class="mini" style="align-items:flex-start;padding-top:10px;padding-bottom:10px" data-a="openSearchComment" data-id="${esc(c.task)}" data-cid="${esc(c.id)}">${av(c.by, 'sm')}<div class="grow" style="min-width:0"><div style="font-size:12px" class="muted"><b style="color:var(--text);font-weight:500">${esc(mem(c.by)?.name || c.agent || 'Workspace')}</b> on ${esc(task(c.task).title)} · ${ago(c.at)}</div><div style="font-size:13px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden">${hl(text, needle)}</div></div></div>`;
                })
                .join(''),
            )
          : `<div class="panel">${empty(
              'search-x',
              cat !== 'all' && total > 0 ? `No ${catName} results` : 'No results found',
              cat !== 'all' && total > 0
                ? `No ${catName.toLowerCase()} match “${needle}”.`
                : `Nothing matches “${needle}”. Try a different term or check the spelling.`,
              cat !== 'all' && total > 0
                ? `<button class="btn btn-secondary btn-sm" data-a="set" data-k="searchCat" data-v="all">Show all results</button>`
                : `<button class="btn btn-secondary btn-sm" data-a="setSearch" data-q="">Clear search</button>`,
            )}</div>`
    }
  </div>`;
}
