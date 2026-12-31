/* ---------- shell ---------- */
import { MOD, esc } from '../core/utils.js';
import { ic, wsLogo } from '../core/icons.js';
import { projectWork, recentProject } from '../features/mission-control.js';
import { pageShipped } from '../pages/shipped.js';
import { D, S, pColor, proj, unreadNotifCount } from '../core/store.js';
import { av } from '../ui/helpers.js';
import { ROUTE_NAMES } from './router.js';
import { skeleton } from './skeletons.js';
import { pageHome } from '../pages/home.js';
import { pageOverview } from '../pages/overview.js';
import { pageMyTasks } from '../pages/my-tasks.js';
import { pageTasks } from '../pages/tasks.js';
import { pageInbox } from '../pages/inbox.js';
import { pageNotifications } from '../pages/notifications.js';
import { pageFavorites } from '../pages/favorites.js';
import { pageProjects } from '../pages/projects.js';
import { pageActivity } from '../pages/activity.js';
import { pageSearch } from '../pages/search.js';
import { page404, stateFailed } from '../pages/errors.js';
import { pageProject } from '../pages/project.js';
import { pageWsCalendar } from '../views/calendar.js';
import { pageWsTimeline } from '../views/timeline.js';
import { pageSettings } from '../pages/settings.js';
import { pageArchive } from '../features/archive.js';

export function renderShell() {
  const u = S.ui;
  return `<button class="skip" data-a="skipToContent">Skip to content</button><div class="shell ${u.collapsed ? 'collapsed' : ''} ${u.mnav ? 'mnav' : ''} ${u.fx.tabs ? 'fx-tabs' : ''}">
    ${renderSidebar()}
    ${u.mnav ? '<div class="side-scrim" data-a="closeMnav"></div>' : ''}
    <main class="main" id="main">
      ${renderTopbar()}
      ${u.syncError ? `<div class="offline-bar" role="alert">${ic('wifi-off', 15)}<span><b>Sync paused.</b> ${esc(u.syncError)}</span><span class="sp"></span><button class="btn btn-sm btn-secondary${u.retryingSync ? ' is-loading' : ''}" data-a="retryOnline"${u.retryingSync ? ' disabled aria-busy="true"' : ''}>Try again</button></div>` : ''}
      ${u.persistError ? `<div class="offline-bar" role="alert">${ic('circle-alert', 15)}<span><b>Changes not saved locally.</b> ${esc(u.persistError)} Reloading may lose unsaved edits.</span></div>` : ''}
      <div class="content ${u.fx.route ? 'fx-route' : ''}" id="main-content" tabindex="-1" data-keep="${esc(`c:${u.route}:${u.params.id || ''}:${u.params.tab || ''}:${u.params.sec || ''}`)}">${u.loading ? skeleton() : u.pendingHash ? renderPendingRoute() : renderPage()}</div>
    </main>
    ${renderBottomNav()}
  </div>`;
}
function renderPendingRoute() {
  return `<div class="fullstate"><div class="box"><div class="empty-state err" style="padding:0"><div class="glyph">${ic('cloud-alert', 20)}</div></div><h1>This link hasn't loaded yet.</h1><p>Your workspace sync hasn't finished. Check your connection and try again.</p><div class="row"><button class="btn btn-secondary" data-a="go" data-r="home">${ic('arrow-left', 14)}Go to Home</button><button class="btn btn-primary${S.ui.retryingSync ? ' is-loading' : ''}" data-a="retryOnline"${S.ui.retryingSync ? ' disabled aria-busy="true"' : ''}>${ic('refresh-cw', 14)}Try again</button></div></div></div>`;
}
export function renderPage() {
  const r = S.ui.route;
  try {
    const P = {
      home: pageHome,
      shipped: pageShipped,
      inbox: pageInbox,
      mytasks: pageMyTasks,
      favorites: pageFavorites,
      notifications: pageNotifications,
      search: pageSearch,
      overview: pageOverview,
      projects: pageProjects,
      project: pageProject,
      tasks: pageTasks,
      calendar: pageWsCalendar,
      timeline: pageWsTimeline,

      activity: pageActivity,
      settings: pageSettings,

      archive: pageArchive,
    };
    return (Object.hasOwn(P, r) ? P[r] : page404)();
  } catch (e) {
    console.error(e);
    return stateFailed();
  }
}

export function sItem(route, label, icon, opt = {}) {
  const on = S.ui.route === route && (!opt.id || S.ui.params.id === opt.id);
  return `<button class="sitem ${on ? 'on' : ''}" data-a="${opt.act || 'go'}" data-r="${route}" ${opt.id ? `data-id="${opt.id}"` : ''} ${S.ui.collapsed ? `data-tip="${esc(label)}" data-tip-pos="right"` : ''} ${on ? 'aria-current="page"' : ''}>${ic(icon, 16)}<span class="trunc">${esc(label)}</span>${opt.ct ? `<span class="ct ${opt.dot ? 'dotc' : ''}">${opt.ct}</span>` : ''}${opt.dot && opt.ct ? '<span class="sdot-unread" aria-hidden="true"></span>' : ''}${opt.kbd ? `<span class="ct hide-m"><kbd>${opt.kbd}</kbd></span>` : ''}</button>`;
}
export function renderSidebar() {
  const u = S.ui,
    d = D();
  const unreadInbox = unreadNotifCount();
  const projects = [...projectWork(d).values()];
  const active = projects.filter(w => w.open || w.claimed).sort((a, b) => recentProject(b.project, d) - recentProject(a.project, d));
  const idle = projects.filter(w => !w.open && !w.claimed).sort((a, b) => a.project.name.localeCompare(b.project.name));
  const idleOpen = !!S.views.sidebar?.idleOpen;
  const projectRow = ({ project: p, open, claimed }) =>
    `<div class="sitem ${u.route === 'project' && u.params.id === p.id ? 'on' : ''}" data-a="go" data-r="project" data-id="${esc(p.id)}" data-ctx="project" title="${esc(p.name)}"><span class="pico" style="--c:${pColor(p)}">${ic(p.icon, 12)}</span><span class="trunc">${esc(p.name)}</span><span class="ct">${claimed ? '<i class="live-dot" title="Active claim"></i>' : ''}${open}</span></div>`;
  return `<nav class="side" aria-label="Main">
    <div class="side-top">
      <div class="row" style="gap:2px">
        <button class="ws grow" data-a="pop" data-pop="ws" aria-haspopup="menu">
          <span class="sr">Switch workspace: </span>
          ${wsLogo(d.ws, 22)}
          <span class="ws-name trunc">${esc(d.ws.name)}</span>
          <span class="chev-d faint">${ic('chevrons-up-down', 13)}</span>
        </button>
        ${u.collapsed ? '' : `<button class="ibtn ibtn-sm hide-m" data-a="toggleSide" data-tip="Collapse sidebar  [" aria-label="Collapse sidebar">${ic('panel-left', 15)}</button>`}
      </div>
    </div>
    <div class="side-scroll" data-keep="side">
      ${u.collapsed ? `<button class="sitem hide-m" data-a="toggleSide" data-tip="Expand sidebar" data-tip-pos="right" aria-label="Expand sidebar">${ic('panel-left', 16)}</button>` : ''}
      ${sItem('home', 'Home', 'house')}
      ${sItem('inbox', 'Inbox', 'inbox', { ct: unreadInbox || '', dot: true })}
      ${sItem('shipped', 'Shipped', 'circle-check')}
      ${sItem('tasks', 'All tasks', 'list-checks')}
      ${sItem('activity', 'Activity', 'activity')}
      ${sItem('projects', 'Projects', 'folder-kanban')}
      <div class="sgroup"><div class="sgroup-h">Pinned</div>${sItem('favorites', 'Favorites', 'star')}${projects
        .filter(w => w.project.fav)
        .map(projectRow)
        .join('')}</div>
      <div class="sgroup"><div class="sgroup-h">Active projects<span class="sp"></span><button class="ibtn ibtn-xs" data-a="newProject" aria-label="New project">${ic('plus', 14)}</button></div>${active.map(projectRow).join('')}</div>
      <div class="sgroup"><button class="sgroup-h idle-toggle" data-a="toggleIdle" aria-expanded="${idleOpen}">${ic(idleOpen ? 'chevron-down' : 'chevron-right', 12)} Idle projects (${idle.length})</button>${idleOpen ? idle.map(projectRow).join('') : ''}</div>
      ${sItem('archive', 'Archive', 'archive')}
    </div>
    <div class="side-bot">
      <button class="sitem" data-a="pop" data-pop="help" ${u.collapsed ? 'data-tip="Help" data-tip-pos="right"' : ''}>${ic('circle-help', 16)}<span>Help & resources</span></button>
      ${sItem('settings', 'Settings', 'settings')}
      <button class="sitem" data-a="pop" data-pop="user" style="height:36px" ${u.collapsed ? 'data-tip="Profile" data-tip-pos="right"' : ''}>${av(d.me, 'presence', false)}<span class="trunc" style="color:var(--text);font-weight:500">${esc(S.prefs.name)}</span><span class="ct">${ic('chevrons-up-down', 13)}</span></button>
    </div>
  </nav>`;
}

export function crumbs() {
  const u = S.ui,
    r = u.route,
    out = [];
  const c = (label, act = '', cur = false, icon = '') => `<button class="${cur ? 'cur' : ''}" ${act}>${icon}${esc(label)}</button>`;
  if (r === 'project') {
    const p = proj(u.params.id);
    out.push(c('Projects', 'data-a="go" data-r="projects"'));
    if (p)
      out.push(
        c(
          p.name,
          `data-a="go" data-r="project" data-id="${p.id}" data-tab="overview"`,
          true,
          `<span class="pico" style="--c:${pColor(p)};width:16px;height:16px;border-radius:4px;display:grid;place-items:center;color:${pColor(p)}">${ic(p.icon, 11)}</span>`,
        ),
      );
  } else if (r === 'settings') {
    out.push(c('Settings', '', true));
  } else out.push(c(Object.hasOwn(ROUTE_NAMES, r) ? ROUTE_NAMES[r] : 'Not found', '', true));
  return out.join('<span class="sep">/</span>');
}
export function renderTopbar() {
  return `<header class="topbar">
    <button class="ibtn" data-a="openMnav" aria-label="Open navigation" style="display:none" id="mnav-btn">${ic('menu', 17)}</button>
    <style>@media(max-width:900px){#mnav-btn{display:inline-flex!important}}</style>
    <nav class="crumbs trunc" aria-label="Breadcrumb">${crumbs()}</nav>
    <span class="sp"></span>
    <button class="topsearch" data-a="openPalette" aria-label="Search or jump to… ${MOD}K">${ic('search', 14)}<span class="lbltxt">Search or jump to…</span><span class="kbd">${MOD}K</span></button>
    <button class="ibtn" data-a="go" data-r="inbox" data-tip="Inbox" aria-label="Inbox">${ic('bell', 16)}${unreadNotifCount() > 0 ? '<span style="position:absolute;top:6px;right:7px;width:7px;height:7px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 2px var(--surface)"></span>' : ''}</button>
    <button class="btn btn-secondary btn-sm" data-a="pop" data-pop="create" aria-haspopup="menu" aria-label="Create new">${ic('plus', 14)}<span class="hide-m">New</span>${ic('chevron-down', 12, 'hide-m')}</button>
    <button class="ibtn hide-m" data-a="pop" data-pop="user" style="width:auto;padding:0 2px"><span class="sr">Account menu: </span>${av(D().me, 'md', false)}</button>
  </header>`;
}
export function renderBottomNav() {
  const r = S.ui.route;
  const unread = unreadNotifCount() > 0;
  const b = (route, label, icon, extra = '') =>
    `<button class="${r === route ? 'on' : ''}" data-a="go" data-r="${route}">${ic(icon, 19)}<span>${label}</span>${extra}</button>`;
  return `<nav class="bottomnav" aria-label="Primary">
    ${b('home', 'Home', 'house')}${b('shipped', 'Shipped', 'circle-check')}${b('projects', 'Projects', 'folder-kanban')}${b('inbox', 'Inbox', 'inbox', unread ? '<span class="bdot"></span>' : '')}
    <button data-a="openMnav">${ic('ellipsis', 19)}<span>More</span></button>
  </nav>`;
}
