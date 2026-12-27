import { canSeeProject, findTask, resolveProject, resolveTask } from '../core/domain.js';

export const ROUTE_NAMES = {
  home: 'Home',
  shipped: 'Shipped',
  inbox: 'Inbox',
  mytasks: 'My Tasks',
  favorites: 'Favorites',
  notifications: 'Notifications',
  search: 'Search',
  overview: 'Overview',
  projects: 'Projects',
  tasks: 'All tasks',
  calendar: 'Calendar',
  timeline: 'Timeline',
  activity: 'Activity',
  settings: 'Settings',
  archive: 'Archive',
};

const safeSeg = s => encodeURIComponent(String(s ?? '')).replace(/%3A/gi, ':');

function decodeSeg(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export function isValidUnderlyingRoute(route, params) {
  if (route === 'project') return Boolean(params?.id);
  return typeof route === 'string' && Object.hasOwn(ROUTE_NAMES, route);
}

export function buildHistoryState(route, params = {}, drawerDepth = 0) {
  const safeParams = params && typeof params === 'object' ? { ...params } : {};
  return { gr8rDrawerDepth: drawerDepth, underlyingRoute: route, underlyingParams: safeParams };
}

export function buildRouteHash(route, params = {}, drawerRef = null, data = null, docSel = null) {
  if (drawerRef) {
    const ref = typeof drawerRef === 'object' ? drawerRef.key || drawerRef.id : (data ? resolveTask(data, drawerRef)?.key : null) || String(drawerRef);
    return `#/task/${safeSeg(ref)}`;
  }
  if (route === 'project') {
    const p = params?.id && data ? resolveProject(data, params.id) : null;
    const projRef = p?.key ? p.key.toLowerCase() : params?.id;
    if (!projRef) return '#/projects';
    const tab = params?.tab || 'board';
    if (tab === 'docs') {
      const pid = p?.id || params?.id;
      const docRef = params?.doc || docSel?.[pid] || '';
      if (docRef) {
        const docObj = (data?.docs || []).find(d => d.project === pid && (d.id === docRef || d.slug === docRef));
        const docSeg = docObj?.slug || docObj?.id || docRef;
        return `#/project/${safeSeg(projRef)}/docs/${safeSeg(docSeg)}`;
      }
      return `#/project/${safeSeg(projRef)}/docs`;
    }
    if (tab === 'board') return `#/project/${safeSeg(projRef)}`;
    return `#/project/${safeSeg(projRef)}/${safeSeg(tab)}`;
  }
  if (route === 'settings' && params?.sec) return `#/settings/${safeSeg(params.sec)}`;
  if (Object.hasOwn(ROUTE_NAMES, route)) return `#/${route}`;
  return '#/home';
}

export function parseRouteHash(hash, data = null) {
  const raw = String(hash ?? '').replace(/^#/, '');
  if (!raw || raw === '/') return { empty: true, route: 'home', params: {}, drawer: null };
  const parts = raw.replace(/^\/+/, '').split('/').filter(Boolean).map(decodeSeg);
  if (!parts.length) return { empty: true, route: 'home', params: {}, drawer: null };
  const [headRaw, arg1, arg2, arg3] = parts;
  const head = headRaw.toLowerCase();

  if (head === 'project') {
    if (!arg1) return { route: 'projects', params: {}, drawer: null };
    const p = resolveProject(data, arg1);
    if (!p) return { route: '404', params: {}, drawer: null, unresolved: true };
    const tab = arg2 || 'board';
    const params = { id: p.id, tab };
    if (tab === 'docs' && arg3) {
      const doc = (data?.docs || []).find(d => d.project === p.id && (d.id === arg3 || d.slug === arg3));
      params.doc = doc ? doc.id : arg3;
    }
    return { route: 'project', params, drawer: null };
  }
  if (head === 'task') {
    if (!arg1) return { route: 'tasks', params: {}, drawer: null };
    const t = resolveTask(data, arg1);
    if (!t) return { route: '404', params: {}, drawer: null, unresolved: true };
    const p = resolveProject(data, t.project);
    const allowed = !p || canSeeProject(data, p, data?.me);
    return { route: 'project', params: { id: t.project, tab: 'board' }, drawer: allowed ? t.id : null, preserveRoute: true };
  }
  if (head === 'settings') {
    return { route: 'settings', params: arg1 ? { sec: arg1 } : {}, drawer: null };
  }
  if (Object.hasOwn(ROUTE_NAMES, head)) {
    return { route: head, params: {}, drawer: null };
  }
  return { route: '404', params: {}, drawer: null, unresolved: true };
}

function clearDrawer(ui) {
  ui.drawer = null;
  ui.drawerFull = false;
  ui.specEdit = null;
  ui.subOpen = null;
  ui.drawerHistoryDepth = 0;
}

export function syncRouteHistory(ui, data, { replace = false, pageChanged = false } = {}) {
  const { route, params, drawer, docSel } = ui;
  const nextHash = buildRouteHash(route, params, drawer, data, docSel);
  let depth = drawer ? ui.drawerHistoryDepth || 0 : 0;

  if (depth && !pageChanged) {
    const { underlyingRoute, underlyingParams } = history.state || {};
    // Compare explicit route params: the live document selection may already have changed.
    pageChanged =
      isValidUnderlyingRoute(underlyingRoute, underlyingParams) &&
      buildRouteHash(route, params, null, data) !== buildRouteHash(underlyingRoute, underlyingParams, null, data);
  }

  if (drawer && (pageChanged || (!depth && (replace || parseRouteHash(location.hash, data).preserveRoute)))) {
    // Keep a real page entry below the drawer. A cold task URL already occupies
    // the current entry; an in-app desktop navigation instead adds a new page.
    const pageHash = buildRouteHash(route, params, null, data, docSel);
    const pageState = buildHistoryState(route, params);
    if (pageChanged) history.pushState(pageState, '', pageHash);
    else history.replaceState(pageState, '', pageHash);
    depth = 0;
    replace = false;
  }

  if (replace || location.hash === nextHash) {
    history.replaceState(buildHistoryState(route, params, depth), '', nextHash);
  } else {
    if (drawer) depth++;
    history.pushState(buildHistoryState(route, params, depth), '', nextHash);
  }
  ui.drawerHistoryDepth = depth;
}

// Consecutive navigations can request the same one-shot CSS animation.
export const shouldReplayShellTransition = fx => Boolean(fx.route || fx.tab || fx.tabs);

export function navigatePageRoute(ui, data, route, params, { mobile, changed }) {
  ui.route = route;
  ui.params = params;
  if (ui.drawer && (mobile || !findTask(data, ui.drawer))) clearDrawer(ui);
  syncRouteHistory(ui, data, { pageChanged: changed });
}

export function dismissDrawerInHistory(ui, data) {
  const depth = ui.drawerHistoryDepth || 0;
  clearDrawer(ui);
  if (depth > 0) {
    history.go(-depth);
    return true;
  }
  syncRouteHistory(ui, data, { replace: true });
  return false;
}

export function applyParsedHashToUi(ui, prefs, data, hash, opt = {}) {
  const parsed = parseRouteHash(hash, data);
  const histState = opt.historyState;
  const hasUnderlying = isValidUnderlyingRoute(histState?.underlyingRoute, histState?.underlyingParams);
  const nextDepth = hasUnderlying && Number.isInteger(histState?.gr8rDrawerDepth) && histState.gr8rDrawerDepth > 0 ? histState.gr8rDrawerDepth : 0;
  if (parsed.empty) {
    ui.route = opt.initial ? prefs.home || 'home' : 'home';
    ui.params = {};
    ui.drawerHistoryDepth = 0;
    if (opt.fromHash) clearDrawer(ui);
    return parsed;
  }
  let targetRoute = parsed.route;
  let targetParams = parsed.params;
  if (parsed.preserveRoute) {
    if (hasUnderlying) {
      targetRoute = histState.underlyingRoute;
      targetParams = { ...histState.underlyingParams };
    } else if (opt.fromHash && isValidUnderlyingRoute(ui.route, ui.params)) {
      targetRoute = ui.route;
      targetParams = ui.params;
    }
  }
  ui.route = targetRoute;
  ui.params = targetParams;
  if (targetRoute === 'project' && targetParams.tab === 'docs' && targetParams.doc) {
    ui.docSel = ui.docSel || {};
    ui.docSel[targetParams.id] = targetParams.doc;
  }
  if (parsed.drawer) {
    if (ui.drawer !== parsed.drawer) {
      ui.specEdit = null;
      ui.subOpen = null;
    }
    ui.drawer = parsed.drawer;
    ui.drawerFull = prefs.openTasks === 'full';
    ui.drawerHistoryDepth = nextDepth;
  } else {
    ui.drawerHistoryDepth = 0;
    if (opt.fromHash) clearDrawer(ui);
  }
  if (opt.fromHash) {
    ui.mnav = false;
    ui.pop = null;
    ui.palette = null;
    ui.modals = [];
    ui.sel?.clear?.();
  }
  return parsed;
}
