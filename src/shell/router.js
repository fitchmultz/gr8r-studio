import { canSeeProject, findTask, resolveProject, resolveTask } from '../core/domain/lookups.js';

/**
 * @typedef {import('../../types/fork-domain.js').WorkspaceData} WorkspaceData
 * @typedef {import('../../types/fork-domain.js').WorkspacePrefs} WorkspacePrefs
 * @typedef {{ id?: string; tab?: string; doc?: string; file?: string; sec?: string; [key: string]: unknown }} RouteParams
 * @typedef {{ gr8rDrawerDepth: number; underlyingRoute: string; underlyingParams: Record<string, unknown> }} RouteHistoryState
 * @typedef {{
 *   empty?: boolean;
 *   route: string;
 *   params: RouteParams;
 *   drawer: string | null;
 *   unresolved?: boolean;
 *   preserveRoute?: boolean;
 * }} ParsedRoute
 * @typedef {{
 *   route: string;
 *   params: Record<string, unknown>;
 *   drawer?: string | null;
 *   drawerFull?: boolean;
 *   drawerHistoryDepth?: unknown;
 *   docSel?: unknown;
 *   specEdit?: unknown;
 *   subOpen?: unknown;
 *   mnav?: boolean;
 *   pop?: unknown;
 *   palette?: unknown;
 *   modals?: unknown[];
 *   sel?: { clear?: () => void };
 * }} RouterUiState
 * @typedef {{
 *   readonly state: unknown;
 *   pushState: (data: unknown, unused: string, url?: string) => void;
 *   replaceState: (data: unknown, unused: string, url?: string) => void;
 *   go: (delta?: number) => void;
 * }} HistoryLike
 * @typedef {{ initial?: boolean; fromHash?: boolean; historyState?: unknown; deferUnresolved?: boolean }} ApplyHashOptions
 */

/** @type {Record<string, string>} */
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

/**
 * @param {unknown} value
 * @returns {value is HistoryLike}
 */
function isHistoryLike(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    'state' in value &&
    'pushState' in value &&
    typeof value.pushState === 'function' &&
    'replaceState' in value &&
    typeof value.replaceState === 'function' &&
    'go' in value &&
    typeof value.go === 'function'
  );
}

/**
 * @param {unknown} root
 * @returns {HistoryLike | null}
 */
function readHistoryFrom(root) {
  if (typeof root === 'object' && root !== null && 'history' in root && isHistoryLike(root.history)) {
    return root.history;
  }
  return null;
}

/**
 * @param {unknown} root
 * @returns {string}
 */
function readLocationHashFrom(root) {
  if (typeof root === 'object' && root !== null && 'location' in root) {
    const loc = root.location;
    if (typeof loc === 'object' && loc !== null && 'hash' in loc && typeof loc.hash === 'string') {
      return loc.hash;
    }
  }
  return '';
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {Record<string, string> | null}
 */
function readStringRecord(value) {
  if (!isRecord(value)) {
    return null;
  }
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') {
      out[k] = v;
    }
  }
  return out;
}

/**
 * @param {string} s
 * @returns {string}
 */
const safeSeg = s => encodeURIComponent(s).replace(/%3A/gi, ':');

/**
 * @param {string} seg
 * @returns {string}
 */
function decodeSeg(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/**
 * @param {unknown} route
 * @param {unknown} [params]
 * @returns {boolean}
 */
export function isValidUnderlyingRoute(route, params) {
  if (route === 'project') {
    return isRecord(params) && typeof params['id'] === 'string' && params['id'].length > 0;
  }
  return typeof route === 'string' && Object.hasOwn(ROUTE_NAMES, route);
}

/**
 * @param {string} route
 * @param {Record<string, unknown> | null} [params]
 * @param {number} [drawerDepth]
 * @returns {RouteHistoryState}
 */
export function buildHistoryState(route, params = {}, drawerDepth = 0) {
  /** @type {Record<string, unknown>} */
  const safeParams = params && typeof params === 'object' ? { ...params } : {};
  return { gr8rDrawerDepth: drawerDepth, underlyingRoute: route, underlyingParams: safeParams };
}

/**
 * @param {string} projRef
 * @param {string} pid
 * @param {Record<string, unknown> | null | undefined} params
 * @param {WorkspaceData | null | undefined} data
 * @param {Record<string, string> | null | undefined} docSel
 * @returns {string}
 */
function buildProjectDocsHash(projRef, pid, params, data, docSel) {
  const paramDoc = typeof params?.['doc'] === 'string' ? params['doc'] : '';
  const docRef = paramDoc.length > 0 ? paramDoc : (docSel?.[pid] ?? '');
  if (docRef.length === 0) {
    return `#/project/${safeSeg(projRef)}/docs`;
  }
  const docObj = (data?.docs ?? []).find(d => d.project === pid && (d.id === docRef || d.slug === docRef));
  const slug = docObj?.slug ?? '';
  const docSeg = slug.length > 0 ? slug : (docObj?.id ?? docRef);
  return `#/project/${safeSeg(projRef)}/docs/${safeSeg(docSeg)}`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function readNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : '';
}

/**
 * @param {Record<string, unknown> | null | undefined} params
 * @param {WorkspaceData | null | undefined} data
 * @param {Record<string, string> | null | undefined} docSel
 * @param {string} [defaultTab]
 * @returns {string}
 */
function buildProjectHash(params, data, docSel, defaultTab = 'board') {
  const paramId = readNonEmptyString(params?.['id']);
  if (paramId.length === 0) {
    return '#/projects';
  }
  const p = data ? resolveProject(data, paramId) : null;
  const projRef = p ? p.key.toLowerCase() : paramId;
  const fallbackTab = defaultTab.length > 0 ? defaultTab : 'board';
  const rawTab = readNonEmptyString(params?.['tab']);
  const tab = rawTab.length > 0 ? rawTab : fallbackTab;
  if (tab === 'docs') {
    return buildProjectDocsHash(projRef, p ? p.id : paramId, params, data, docSel);
  }
  const rawFile = readNonEmptyString(params?.['file']);
  if (tab === 'files' && rawFile.length > 0) {
    return `#/project/${safeSeg(projRef)}/files/${safeSeg(rawFile)}`;
  }
  return tab === fallbackTab ? `#/project/${safeSeg(projRef)}` : `#/project/${safeSeg(projRef)}/${safeSeg(tab)}`;
}

/**
 * @param {string | { id?: string; key?: string }} drawerRef
 * @param {WorkspaceData | null | undefined} data
 * @returns {string}
 */
function resolveDrawerSegment(drawerRef, data) {
  if (typeof drawerRef === 'object') {
    if (typeof drawerRef.key === 'string' && drawerRef.key.length > 0) {
      return drawerRef.key;
    }
    return typeof drawerRef.id === 'string' ? drawerRef.id : '';
  }
  const resolvedKey = data ? resolveTask(data, drawerRef)?.key : undefined;
  return resolvedKey !== undefined && resolvedKey.length > 0 ? resolvedKey : drawerRef;
}

/**
 * @param {string | null | undefined} route
 * @param {Record<string, unknown> | null} [params]
 * @param {string | { id?: string; key?: string } | null} [drawerRef]
 * @param {WorkspaceData | null} [data]
 * @param {Record<string, string> | null} [docSel]
 * @param {string} [defaultTab]
 * @returns {string}
 */
export function buildRouteHash(route, params = {}, drawerRef = null, data = null, docSel = null, defaultTab = 'board') {
  if (drawerRef !== null && (typeof drawerRef !== 'string' || drawerRef.length > 0)) {
    return `#/task/${safeSeg(resolveDrawerSegment(drawerRef, data))}`;
  }
  const targetRoute = readNonEmptyString(route);
  if (targetRoute === 'project') {
    return buildProjectHash(params, data, docSel, defaultTab);
  }
  const sec = readNonEmptyString(params?.['sec']);
  if (targetRoute === 'settings' && sec.length > 0) {
    return `#/settings/${safeSeg(sec)}`;
  }
  if (Object.hasOwn(ROUTE_NAMES, targetRoute)) {
    return `#/${targetRoute}`;
  }
  return '#/home';
}

/**
 * @param {string | undefined} arg1
 * @param {string | undefined} arg2
 * @param {string | undefined} arg3
 * @param {WorkspaceData | null | undefined} data
 * @param {string} defaultTab
 * @returns {ParsedRoute}
 */
function parseProjectRoute(arg1, arg2, arg3, data, defaultTab) {
  if (arg1 === undefined || arg1.length === 0) {
    return { route: 'projects', params: {}, drawer: null };
  }
  const p = data ? resolveProject(data, arg1) : null;
  if (!p) {
    return { route: '404', params: {}, drawer: null, unresolved: true };
  }
  const tab = arg2 !== undefined && arg2.length > 0 ? arg2 : defaultTab;
  /** @type {RouteParams} */
  const params = { id: p.id, tab };
  if (arg3 !== undefined) {
    if (tab === 'docs') {
      const doc = data?.docs.find(d => d.project === p.id && (d.id === arg3 || d.slug === arg3));
      if (!doc) {
        return { route: '404', params: {}, drawer: null, unresolved: true };
      }
      params.doc = doc.id;
    } else if (tab === 'files') {
      if (data?.files.some(f => f.project === p.id && f.id === arg3) !== true) {
        return { route: '404', params: {}, drawer: null, unresolved: true };
      }
      params.file = arg3;
    }
  }
  return { route: 'project', params, drawer: null };
}

/**
 * @param {string | undefined} arg1
 * @param {WorkspaceData | null | undefined} data
 * @param {string} defaultTab
 * @returns {ParsedRoute}
 */
function parseTaskRoute(arg1, data, defaultTab) {
  if (arg1 === undefined || arg1.length === 0) {
    return { route: 'tasks', params: {}, drawer: null };
  }
  const t = data ? resolveTask(data, arg1) : null;
  if (!t) {
    return { route: '404', params: {}, drawer: null, unresolved: true };
  }
  const p = data ? resolveProject(data, t.project) : null;
  const allowed = !p || (data !== null && data !== undefined && canSeeProject(data, p, data.me));
  return { route: 'project', params: { id: t.project, tab: defaultTab }, drawer: allowed ? t.id : null, preserveRoute: true };
}

/**
 * @param {string | null | undefined} hash
 * @param {WorkspaceData | null} [data]
 * @param {string} [defaultTab]
 * @returns {ParsedRoute}
 */
export function parseRouteHash(hash, data = null, defaultTab = 'board') {
  const raw = (hash ?? '').replace(/^#/, '');
  if (raw.length === 0 || raw === '/') {
    return { empty: true, route: 'home', params: {}, drawer: null };
  }
  const parts = raw
    .replace(/^\/+/, '')
    .split('/')
    .filter(seg => seg.length > 0)
    .map(decodeSeg);
  const headRaw = parts[0];
  if (headRaw === undefined) {
    return { empty: true, route: 'home', params: {}, drawer: null };
  }
  const [, arg1, arg2, arg3] = parts;
  const head = headRaw.toLowerCase();

  if (head === 'project') {
    return parseProjectRoute(arg1, arg2, arg3, data, defaultTab);
  }
  if (head === 'task') {
    return parseTaskRoute(arg1, data, defaultTab);
  }
  if (head === 'settings') {
    return { route: 'settings', params: arg1 !== undefined && arg1.length > 0 ? { sec: arg1 } : {}, drawer: null };
  }
  if (Object.hasOwn(ROUTE_NAMES, head)) {
    return { route: head, params: {}, drawer: null };
  }
  return { route: '404', params: {}, drawer: null, unresolved: true };
}

/** @param {RouterUiState} ui */
function clearDrawer(ui) {
  ui.drawer = null;
  ui.drawerFull = false;
  ui.specEdit = null;
  ui.subOpen = null;
  ui.drawerHistoryDepth = 0;
}

/**
 * @param {unknown} state
 * @returns {{ underlyingRoute?: unknown; underlyingParams?: Record<string, unknown>; gr8rDrawerDepth?: unknown }}
 */
function readHistoryMeta(state) {
  if (!isRecord(state)) {
    return {};
  }
  const rawParams = state['underlyingParams'];
  const underlyingParams = isRecord(rawParams) ? rawParams : undefined;
  return {
    underlyingRoute: state['underlyingRoute'],
    ...(underlyingParams ? { underlyingParams } : {}),
    gr8rDrawerDepth: state['gr8rDrawerDepth'],
  };
}

/**
 * @param {HistoryLike} hist
 * @param {string} route
 * @param {Record<string, unknown>} params
 * @param {WorkspaceData} data
 * @param {string} [defaultTab]
 * @returns {boolean}
 */
function hasUnderlyingPageChanged(hist, route, params, data, defaultTab = 'board') {
  const { underlyingRoute, underlyingParams } = readHistoryMeta(hist.state);
  // Compare explicit route params: the live document selection may already have changed.
  return (
    typeof underlyingRoute === 'string' &&
    isValidUnderlyingRoute(underlyingRoute, underlyingParams) &&
    buildRouteHash(route, params, null, data, null, defaultTab) !== buildRouteHash(underlyingRoute, underlyingParams, null, data, null, defaultTab)
  );
}

/**
 * @param {HistoryLike} hist
 * @param {RouterUiState} ui
 * @param {WorkspaceData} data
 * @param {boolean} pageChanged
 * @param {number} depth
 * @param {boolean} replace
 * @param {string} defaultTab
 * @returns {boolean}
 */
function maybeSeedPageEntry(hist, ui, data, pageChanged, depth, replace, defaultTab) {
  const coldTaskUrl = depth === 0 && (replace || parseRouteHash(readLocationHashFrom(globalThis), data).preserveRoute === true);
  if (!pageChanged && !coldTaskUrl) {
    return false;
  }
  // Keep a real page entry below the drawer. A cold task URL already occupies
  // the current entry; an in-app desktop navigation instead adds a new page.
  const pageHash = buildRouteHash(ui.route, ui.params, null, data, readStringRecord(ui.docSel), defaultTab);
  const pageState = buildHistoryState(ui.route, ui.params);
  if (pageChanged) {
    hist.pushState(pageState, '', pageHash);
  } else {
    hist.replaceState(pageState, '', pageHash);
  }
  return true;
}

/**
 * @param {HistoryLike} hist
 * @param {string} route
 * @param {Record<string, unknown>} params
 * @param {number} depth
 * @param {string} nextHash
 * @param {boolean} replace
 * @param {boolean} hasDrawer
 * @returns {number}
 */
function commitHistoryEntry(hist, route, params, depth, nextHash, replace, hasDrawer) {
  if (replace || readLocationHashFrom(globalThis) === nextHash) {
    hist.replaceState(buildHistoryState(route, params, depth), '', nextHash);
    return depth;
  }
  const nextDepth = hasDrawer ? depth + 1 : depth;
  hist.pushState(buildHistoryState(route, params, nextDepth), '', nextHash);
  return nextDepth;
}

/**
 * @param {RouterUiState} ui
 * @param {WorkspaceData} data
 * @param {{ replace?: boolean; pageChanged?: boolean; defaultTab?: string }} [options]
 */
export function syncRouteHistory(ui, data, { replace = false, pageChanged = false, defaultTab = 'board' } = {}) {
  const hist = readHistoryFrom(globalThis);
  if (!hist) {
    return;
  }
  const { route, params, drawer } = ui;
  const docSel = readStringRecord(ui.docSel);
  const hasDrawer = typeof drawer === 'string' && drawer.length > 0;
  const nextHash = buildRouteHash(route, params, hasDrawer ? drawer : null, data, docSel, defaultTab);
  let depth = hasDrawer && typeof ui.drawerHistoryDepth === 'number' ? ui.drawerHistoryDepth : 0;
  const nextPageChanged = pageChanged || (depth > 0 && hasUnderlyingPageChanged(hist, route, params, data, defaultTab));
  let nextReplace = replace;

  if (hasDrawer && maybeSeedPageEntry(hist, ui, data, nextPageChanged, depth, nextReplace, defaultTab)) {
    depth = 0;
    nextReplace = false;
  }

  ui.drawerHistoryDepth = commitHistoryEntry(hist, route, params, depth, nextHash, nextReplace, hasDrawer);
}

/**
 * Consecutive navigations can request the same one-shot CSS animation.
 * @param {Record<string, unknown>} fx
 * @returns {boolean}
 */
export const shouldReplayShellTransition = fx => Boolean(fx['route']) || Boolean(fx['tab']) || Boolean(fx['tabs']);

/**
 * @param {RouterUiState} ui
 * @param {WorkspaceData} data
 * @param {string} route
 * @param {Record<string, unknown>} params
 * @param {{ mobile: boolean; changed: boolean; defaultTab?: string }} options
 */
export function navigatePageRoute(ui, data, route, params, { mobile, changed, defaultTab = 'board' }) {
  ui.route = route;
  ui.params = params;
  if (typeof ui.drawer === 'string' && ui.drawer.length > 0 && (mobile || !findTask(data, ui.drawer))) {
    clearDrawer(ui);
  }
  syncRouteHistory(ui, data, { pageChanged: changed, defaultTab });
}

/**
 * @param {RouterUiState} ui
 * @param {WorkspaceData} data
 * @param {string} [defaultTab]
 * @returns {boolean}
 */
export function dismissDrawerInHistory(ui, data, defaultTab = 'board') {
  const depth = typeof ui.drawerHistoryDepth === 'number' ? ui.drawerHistoryDepth : 0;
  clearDrawer(ui);
  const hist = readHistoryFrom(globalThis);
  if (depth > 0 && hist) {
    hist.go(-depth);
    return true;
  }
  syncRouteHistory(ui, data, { replace: true, defaultTab });
  return false;
}

/**
 * @param {RouterUiState} ui
 * @param {ParsedRoute} parsed
 * @param {ApplyHashOptions} opt
 * @param {{ underlyingRoute?: unknown; underlyingParams?: Record<string, unknown>; gr8rDrawerDepth?: unknown }} histMeta
 * @returns {{ route: string; params: Record<string, unknown>; nextDepth: number }}
 */
function resolveTargetRoute(ui, parsed, opt, histMeta) {
  const rawDepth = histMeta.gr8rDrawerDepth;
  const validUnderlying = typeof histMeta.underlyingRoute === 'string' && isValidUnderlyingRoute(histMeta.underlyingRoute, histMeta.underlyingParams);
  const nextDepth = validUnderlying && typeof rawDepth === 'number' && Number.isInteger(rawDepth) && rawDepth > 0 ? rawDepth : 0;
  if (parsed.preserveRoute === true) {
    if (typeof histMeta.underlyingRoute === 'string' && isValidUnderlyingRoute(histMeta.underlyingRoute, histMeta.underlyingParams)) {
      return { route: histMeta.underlyingRoute, params: { ...histMeta.underlyingParams }, nextDepth };
    }
    if (opt.fromHash === true && isValidUnderlyingRoute(ui.route, ui.params)) {
      return { route: ui.route, params: ui.params, nextDepth };
    }
  }
  return { route: parsed.route, params: parsed.params, nextDepth };
}

/**
 * @param {RouterUiState} ui
 * @param {WorkspacePrefs} prefs
 * @param {ParsedRoute} parsed
 * @param {number} nextDepth
 * @param {boolean} fromHash
 */
function applyDrawerAndOverlayState(ui, prefs, parsed, nextDepth, fromHash) {
  if (parsed.drawer !== null && parsed.drawer.length > 0) {
    if (ui.drawer !== parsed.drawer) {
      ui.specEdit = null;
      ui.subOpen = null;
    }
    ui.drawer = parsed.drawer;
    ui.drawerFull = prefs.openTasks === 'full';
    ui.drawerHistoryDepth = nextDepth;
  } else {
    ui.drawerHistoryDepth = 0;
    if (fromHash) {
      clearDrawer(ui);
    }
  }
  if (fromHash) {
    ui.mnav = false;
    ui.pop = null;
    ui.palette = null;
    ui.modals = [];
    ui.sel?.clear?.();
  }
}

/**
 * @param {WorkspacePrefs} prefs
 * @returns {string}
 */
function defaultProjectTab(prefs) {
  const raw = prefs['defaultTab'];
  return typeof raw === 'string' && raw.length > 0 ? raw : 'board';
}

/**
 * @param {RouterUiState} ui
 * @param {WorkspacePrefs} prefs
 * @param {WorkspaceData} data
 * @param {string | null | undefined} hash
 * @param {ApplyHashOptions} [opt]
 * @returns {ParsedRoute}
 */
export function applyParsedHashToUi(ui, prefs, data, hash, opt = {}) {
  const parsed = parseRouteHash(hash, data, defaultProjectTab(prefs));
  if (opt.deferUnresolved === true && parsed.unresolved === true) {
    return parsed;
  }
  const fromHash = opt.fromHash === true;
  if (parsed.empty === true) {
    const home = typeof prefs.home === 'string' && prefs.home.length > 0 ? prefs.home : 'home';
    ui.route = opt.initial === true ? home : 'home';
    ui.params = {};
    ui.drawerHistoryDepth = 0;
    if (fromHash) {
      clearDrawer(ui);
    }
    return parsed;
  }
  const target = resolveTargetRoute(ui, parsed, opt, readHistoryMeta(opt.historyState));
  ui.route = target.route;
  ui.params = target.params;
  if (
    target.route === 'project' &&
    target.params['tab'] === 'docs' &&
    typeof target.params['doc'] === 'string' &&
    target.params['doc'].length > 0 &&
    typeof target.params['id'] === 'string'
  ) {
    const docSel = isRecord(ui.docSel) ? ui.docSel : {};
    docSel[target.params['id']] = target.params['doc'];
    ui.docSel = docSel;
  }
  applyDrawerAndOverlayState(ui, prefs, parsed, target.nextDepth, fromHash);
  return parsed;
}
