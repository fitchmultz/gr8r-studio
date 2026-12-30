/* ---------- PROJECTS ---------- */
import { esc, fmtDate } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { PSTAT } from '../core/constants.js';
import { sortProjects } from '../core/domain/activity.js';
import { D, S, canSee, progressOf, tasksOf, visibleProjects } from '../core/store.js';
import { empty, pIcon, pStatus, progBar } from '../ui/helpers.js';
import { projectAge } from '../ui/execution.js';
import { projectWork } from '../features/mission-control.js';

export function projectCard(p) {
  const locked = !canSee(p);
  const active = locked ? [] : tasksOf(p.id).filter(t => t.status !== 'canceled');
  const pr = locked ? 0 : progressOf(p.id);
  const done = active.filter(t => t.status === 'done').length;
  return `<div class="pcard" data-a="go" data-r="project" data-id="${esc(p.id)}" data-ctx="project" role="link" tabindex="0" aria-label="${esc(p.name)}">
    <div class="row">${pIcon(p)}<div class="grow" style="min-width:0"><div class="row" style="gap:6px"><b class="trunc" style="font-weight:600;font-size:14px">${esc(p.name)}</b>${p.fav ? `<span style="color:var(--amber)">${ic('star', 12)}</span>` : ''}${p.private ? `<span class="faint" data-tip="Private project">${ic('lock', 12)}</span>` : ''}</div></div>${pStatus(p.status)}</div>
    <div class="desc">${esc(p.desc)}</div>
    ${locked ? `<div class="row faint" style="font-size:12px">${ic('lock', 12)}Restricted — request access to see tasks</div>` : `<div class="row" style="gap:10px">${progBar(pr, p.status === 'complete' ? 'green' : p.status === 'risk' ? 'red' : '')}<span class="num" style="font-size:12px;font-weight:500">${pr}%</span></div>`}
    <div class="foot"><span class="row" style="gap:4px">${ic('circle-check', 12)}${locked ? '—' : `${done}/${active.length}`}</span>${p.due ? `<span class="row" style="gap:4px">${ic('calendar', 12)}${fmtDate(p.due)}</span>` : ''}<span class="row hide-m" style="gap:4px">${ic('clock', 12)}${projectAge(p)}</span><span class="sp"></span></div>
    <button class="ibtn ibtn-sm more" data-a="ctxBtn" data-ctx="project" data-id="${esc(p.id)}" aria-label="Project options" style="background:var(--surface);box-shadow:0 0 0 1px var(--border)">${ic('ellipsis', 14)}</button>
  </div>`;
}
export function pageProjects() {
  const u = S.ui;
  const q = (u.projQ || '').toLowerCase();
  const st = u.projStatus || 'all';
  const sort = u.projSort || 'recent';
  const projects = visibleProjects();
  const work = projectWork(D());
  const active = [...work.values()].filter(w => w.open > 0).length;
  const filter = u.projectWork || 'all';
  const matchesWork = p => {
    if (filter === 'all') return true;
    const w = work.get(p.id);
    return Boolean(w) && (filter === 'active' ? w.open > 0 : w.open === 0);
  };
  const ps = sortProjects(
    D(),
    projects.filter(matchesWork).filter(p => (st === 'all' || p.status === st) && (!q || p.name.toLowerCase().includes(q) || p.desc.toLowerCase().includes(q))),
    sort,
  );
  const view = u.projView;
  let body;
  if (!projects.length)
    body = `<div class="panel">${empty('folder-kanban', 'No projects yet', 'Create your first project to start organizing your work.', `<button class="btn btn-primary btn-sm" data-a="newProject">${ic('plus', 14)}Create project</button>`)}</div>`;
  else if (!ps.length)
    body = `<div class="panel">${empty('search-x', 'No results found', 'No projects match your search or filters. Try a different term.', `<button class="btn btn-secondary btn-sm" data-a="clearProjFilters">Clear filters</button>`)}</div>`;
  else if (view === 'grid') body = `<div class="pgrid">${ps.map(projectCard).join('')}</div>`;
  else if (view === 'list')
    body = `<div class="panel" style="overflow:hidden">${ps
      .map(p => {
        const locked = !canSee(p);
        const pr = locked ? 0 : progressOf(p.id);
        return `<div class="mini" style="min-height:52px;gap:12px" data-a="go" data-r="project" data-id="${esc(p.id)}" data-ctx="project">${pIcon(p)}<div class="grow" style="min-width:0"><div class="row" style="gap:6px"><b style="font-weight:500">${esc(p.name)}</b>${p.private ? ic('lock', 12) : ''}</div><div class="trunc faint" style="font-size:12px">${esc(p.desc)}</div></div><span class="hide-m">${pStatus(p.status)}</span><span class="row hide-m" style="width:140px">${locked ? '<span class="faint" style="font-size:12px">Restricted</span>' : `${progBar(pr)}<span class="num faint" style="font-size:11.5px">${pr}%</span>`}</span><span class="num muted hide-m" style="width:70px;font-size:12px">${fmtDate(p.due)}</span><button class="ibtn ibtn-sm" data-a="ctxBtn" data-ctx="project" data-id="${esc(p.id)}" aria-label="Options">${ic('ellipsis', 14)}</button></div>`;
      })
      .join('')}</div>`;
  else
    body = `<div class="panel" style="overflow-x:auto"><table class="perm-t" style="min-width:860px"><thead><tr><th style="padding-left:14px">Project</th><th style="text-align:left">Status</th><th style="text-align:left;width:16%">Progress</th><th>Tasks</th><th style="text-align:left">Start</th><th style="text-align:left">Due</th><th style="text-align:left">Last activity</th><th></th></tr></thead><tbody>
    ${ps
      .map(p => {
        const locked = !canSee(p);
        const ts = locked ? [] : tasksOf(p.id);
        const pr = locked ? 0 : progressOf(p.id);
        return `<tr style="cursor:pointer" data-a="go" data-r="project" data-id="${esc(p.id)}" data-ctx="project"><td style="padding-left:14px"><span class="row">${pIcon(p, '', 14)}<span style="font-weight:500">${esc(p.name)}</span></span></td><td style="text-align:left">${pStatus(p.status)}</td><td><span class="row">${locked ? '<span class="faint">Restricted</span>' : `${progBar(pr)}<span class="num faint" style="font-size:11.5px">${pr}%</span>`}</span></td><td class="num">${locked ? '—' : ts.length}</td><td class="num muted" style="text-align:left">${fmtDate(p.start)}</td><td class="num muted" style="text-align:left">${fmtDate(p.due)}</td><td class="muted" style="text-align:left">${projectAge(p)}</td><td><button class="ibtn ibtn-sm" data-a="ctxBtn" data-ctx="project" data-id="${esc(p.id)}" aria-label="Options">${ic('ellipsis', 14)}</button></td></tr>`;
      })
      .join('')}
    </tbody></table></div>`;
  return `<div class="page wide">
    <div class="ph"><div><h1>Projects</h1><p>${active} active · ${work.size - active} idle</p></div><div class="acts"><button class="btn btn-primary" data-a="newProject">${ic('plus', 14)}New project</button></div></div>
    <div class="row" style="margin-bottom:16px;flex-wrap:wrap;gap:8px">
      <div class="seg" role="group" aria-label="Project activity">${[
        ['all', 'All'],
        ['active', 'Active (' + active + ')'],
        ['idle', 'Idle (' + (work.size - active) + ')'],
      ]
        .map(
          ([id, name]) =>
            `<button class="${filter === id ? 'on' : ''}" aria-pressed="${filter === id}" data-a="set" data-k="projectWork" data-v="${id}">${name}</button>`,
        )
        .join('')}</div>
      <div class="inwrap">${ic('search', 13)}<input class="input search-sm" id="proj-q" data-in="projQ" placeholder="Search projects" value="${esc(u.projQ || '')}" aria-label="Search projects"></div>
      <select class="select" style="height:26px;width:auto;font-size:12px" data-in="projStatus" aria-label="Filter by status"><option value="all">All statuses</option>${Object.entries(
        PSTAT,
      )
        .map(([k, v]) => `<option value="${k}" ${st === k ? 'selected' : ''}>${v.name}</option>`)
        .join('')}</select>
      <select class="select" style="height:26px;width:auto;font-size:12px" data-in="projSort" aria-label="Sort">${[
        ['recent', 'Recently active'],
        ['name', 'Name'],
        ['due', 'Due date'],
        ['progress', 'Progress'],
      ]
        .map(([k, n]) => `<option value="${k}" ${sort === k ? 'selected' : ''}>Sort: ${n}</option>`)
        .join('')}</select>
      <span class="sp"></span>
      <div class="seg" role="group" aria-label="Layout">${[
        ['grid', 'Grid', 'layout-grid'],
        ['list', 'List', 'list'],
        ['table', 'Table', 'table-2'],
      ]
        .map(
          ([k, n, i]) =>
            `<button class="${view === k ? 'on' : ''}" aria-pressed="${view === k}" data-a="set" data-k="projView" data-v="${k}" aria-label="${n}">${ic(i, 13)}<span class="hide-m">${n}</span></button>`,
        )
        .join('')}</div>
    </div>
    ${body}
  </div>`;
}
