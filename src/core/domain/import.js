import { PCOLORS, PR, PSTAT, ST, VIEW_FILTER_FIELD_KEYS, VIEW_GROUP_LABELS, VIEW_MODES, VIEW_SORT_LABELS } from '../constants.js';
import { rowsOf, DomainError, DEFAULT_PREFS, createDefaultState, UNSAFE_OBJECT_IDS, isPlainObject } from './base.js';
import { validateOptionalDate, validateRecur } from './validation.js';
import { normalizeTaskPrLinks } from './links.js';
/** @import { ViewFilter, WorkspaceData, WorkspaceState } from '../../../types/fork-domain.js' */

const KEYED_IMPORT_COLLECTIONS = [
  'projects',
  'tasks',
  'members',
  'teams',
  'labels',
  'comments',
  'docs',
  'files',
  'notifs',
  'activity',
  'savedViews',
  'events',
  'workspaces',
];
const SAFE_RECORD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_KEY_RE = /^[A-Za-z0-9_-]{1,32}$/;
const SAFE_CSS_COLOR_RE = /^(?:#[0-9a-f]{3}(?:[0-9a-f]{3})?|var\(--[a-z][a-z0-9-]*\))$/i;
const FILE_TYPES = new Set(['fig', 'pdf', 'zip', 'img', 'sheet', 'doc', 'code', 'other']);
const FILE_SIZE_RE = /^\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB)$/i;
const EVENT_TIME_RE = /^[0-9A-Za-z:., -]{1,32}$/;
const ICON_NAME_RE = /^[a-z0-9-]{1,40}$/;
const VIEW_FILTER_FIELDS = new Set(VIEW_FILTER_FIELD_KEYS);
const VIEW_MODE_SET = new Set(VIEW_MODES);

/** @param {unknown} id @returns {boolean} */
function isSafeRecordId(id) {
  return typeof id === 'string' && SAFE_RECORD_ID_RE.test(id) && !UNSAFE_OBJECT_IDS.has(id);
}

/** @param {unknown} raw @param {string} fallback @param {string} label */
function normalizeImportColor(raw, fallback, label) {
  const s = String(raw).trim();
  if (raw === null || raw === undefined || s === '') {
    return fallback;
  }
  const key = s.toLowerCase();
  if (Object.hasOwn(PCOLORS, key)) {
    return PCOLORS[key] ?? fallback;
  }
  if (SAFE_CSS_COLOR_RE.test(s)) {
    return s.startsWith('#') ? s.toUpperCase() : s;
  }
  throw new DomainError(`Invalid workspace export: invalid ${label} color.`, 400);
}

/** @param {unknown} values @returns {values is string[]} */
function isStringList(values) {
  return Array.isArray(values) && values.every(v => typeof v === 'string');
}
/** @param {unknown} raw @returns {ViewFilter[]} */
function validateImportedFilters(raw) {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new DomainError('Invalid workspace export: view filters must be an array.', 400);
  }
  /** @type {unknown[]} */
  const filters = raw;
  return filters.map(item => {
    if (
      !isPlainObject(item) ||
      typeof item['f'] !== 'string' ||
      !VIEW_FILTER_FIELDS.has(item['f']) ||
      (item['op'] !== 'is' && item['op'] !== 'not') ||
      !isStringList(item['v'])
    ) {
      throw new DomainError('Invalid workspace export: malformed view filter.', 400);
    }
    return { f: item['f'], op: item['op'], v: [...item['v']] };
  });
}

/** @param {unknown} input */
function validateImportedView(input) {
  if (!isPlainObject(input)) {
    throw new DomainError('Invalid workspace export: malformed view state.', 400);
  }
  const raw = input;
  const filters = validateImportedFilters(raw['filters']);
  const sort = validatedSort();
  const group = raw['group'] ?? 'status';
  if (typeof group !== 'string' || !Object.hasOwn(VIEW_GROUP_LABELS, group)) {
    throw new DomainError('Invalid workspace export: view has an invalid group.', 400);
  }
  if (raw['q'] !== undefined && typeof raw['q'] !== 'string') {
    throw new DomainError('Invalid workspace export: view search query must be a string.', 400);
  }
  const hidden = hiddenColumns();
  const colW = columnWidths();
  /** @type {Record<string,unknown>} */
  const out = { filters, sort, group, q: raw['q'] ?? '', hidden, colW, showDone: raw['showDone'] === undefined ? true : Boolean(raw['showDone']) };
  if (raw['mode'] !== undefined) {
    if (typeof raw['mode'] !== 'string' || !VIEW_MODE_SET.has(raw['mode'])) {
      throw new DomainError('Invalid workspace export: view has an invalid mode.', 400);
    }
    out['mode'] = raw['mode'];
  }
  if (raw['_projHidden'] !== undefined) {
    out['_projHidden'] = Boolean(raw['_projHidden']);
  }
  return out;
  function columnWidths() {
    /** @type {Record<string,number>} */
    const nextColW = {};
    if (raw['colW'] !== undefined) {
      if (!isPlainObject(raw['colW'])) {
        throw new DomainError('Invalid workspace export: view has an invalid column width.', 400);
      }
      for (const [col, width] of Object.entries(raw['colW'])) {
        if (UNSAFE_OBJECT_IDS.has(col) || !SAFE_KEY_RE.test(col) || typeof width !== 'number' || !Number.isFinite(width) || width <= 0) {
          throw new DomainError('Invalid workspace export: view has an invalid column width.', 400);
        }
        nextColW[col] = Math.min(4000, Math.max(64, Math.round(width)));
      }
    }

    return nextColW;
  }

  function hiddenColumns() {
    let nextHidden = ['start', 'created', 'deps'];
    if (raw['hidden'] !== undefined) {
      if (!isStringList(raw['hidden']) || raw['hidden'].some(col => !SAFE_KEY_RE.test(col))) {
        throw new DomainError('Invalid workspace export: view has invalid hidden columns.', 400);
      }
      nextHidden = [...raw['hidden']];
    }

    return nextHidden;
  }

  function validatedSort() {
    let nextSort = { f: 'manual', dir: 1 };
    if (raw['sort'] !== undefined) {
      const rawSort = raw['sort'];
      if (
        !isPlainObject(rawSort) ||
        typeof rawSort['f'] !== 'string' ||
        !Object.hasOwn(VIEW_SORT_LABELS, rawSort['f']) ||
        (rawSort['dir'] !== undefined && rawSort['dir'] !== 1 && rawSort['dir'] !== -1)
      ) {
        throw new DomainError('Invalid workspace export: view has an invalid sort.', 400);
      }
      nextSort = { f: rawSort['f'], dir: rawSort['dir'] === -1 ? -1 : 1 };
    }

    return nextSort;
  }
}

/** @param {unknown} raw @returns {WorkspaceState} */
export function validateWorkspaceImport(raw) {
  const candidate = isPlainObject(raw) && isPlainObject(raw['state']) ? raw['state'] : raw;
  if (!isPlainObject(candidate) || !isPlainObject(candidate['data']) || 'activityTotal' in candidate['data']) {
    throw new DomainError('Choose a full Gr8r workspace JSON export.', 400);
  }
  const root = candidate;
  assertCollections(candidate['data']);
  const data = candidate['data'];

  if (typeof data.me !== 'string' || !data.members.some(m => m.id === data.me)) {
    throw new DomainError('Invalid workspace export: active member "me" is missing.', 400);
  }
  /** @type {Set<string>} */
  const projIds = new Set();
  validateProjects();
  validateTasks();
  /** @type {WorkspaceState["views"]} */
  const emptyViews = {};
  const prefs = { ...DEFAULT_PREFS, hiddenProjects: [...DEFAULT_PREFS.hiddenProjects], ...(isPlainObject(root['prefs']) ? root['prefs'] : {}) };
  const normalized = structuredClone({ ...root, data, prefs, views: emptyViews, collapsed: false });
  normalizeColors();
  normalizeProjectsAndTasks();
  normalizeFiles();
  normalizeEvents();
  normalizeSavedViews();
  normalized.data.projOrder = normalized.data.projOrder.filter(id => typeof id === 'string' && projIds.has(id));
  normalizeViews();
  normalized.collapsed = Boolean(root['collapsed']);
  return normalized;
  function normalizeViews() {
    if (root['views'] !== undefined && !isPlainObject(root['views'])) {
      throw new DomainError('Invalid workspace export: views must be an object.', 400);
    }
    /** @type {WorkspaceState["views"]} */
    const cleanViews = {};
    for (const [key, view] of Object.entries(root['views'] || {})) {
      if (!isSafeRecordId(key)) {
        throw new DomainError('Invalid workspace export: invalid view key.', 400);
      }
      if (key === 'sidebar') {
        if (!isPlainObject(view)) {
          throw new DomainError('Invalid workspace export: malformed sidebar view.', 400);
        }
        cleanViews['sidebar'] = { idleOpen: Boolean(view['idleOpen']) };
      } else {
        cleanViews[key] = validateImportedView(view);
      }
    }
    normalized.views = cleanViews;
  }

  function normalizeSavedViews() {
    for (const sv of normalized.data.savedViews) {
      if (typeof sv.name !== 'string' || sv.name.trim() === '') {
        throw new DomainError('Invalid workspace export: every saved view needs a name.', 400);
      }
      if (sv.project !== undefined && sv.project !== null && !projIds.has(sv.project)) {
        throw new DomainError('Invalid workspace export: saved view references an unknown project.', 400);
      }
      sv.filters = validateImportedFilters(sv.filters);
    }
  }

  function normalizeEvents() {
    for (const e of normalized.data.events) {
      if (e.project !== undefined && e.project !== null && !projIds.has(e.project)) {
        throw new DomainError('Invalid workspace export: event references an unknown project.', 400);
      }
      if (e.date !== undefined && e.date !== '') {
        validateOptionalDate(e.date, 'event.date');
      }
      if (e.time !== undefined && e.time !== '' && (typeof e.time !== 'string' || !EVENT_TIME_RE.test(e.time))) {
        throw new DomainError('Invalid workspace export: event has an invalid time.', 400);
      }
      e.title = typeof e.title === 'string' ? e.title : '';
      e.time = e.time ?? '';
    }
  }

  function normalizeFiles() {
    for (const f of normalized.data.files) {
      if (f.type !== undefined && !FILE_TYPES.has(f.type)) {
        throw new DomainError('Invalid workspace export: file has an invalid type.', 400);
      }
      if (f.size !== undefined && f.size !== '' && (typeof f.size !== 'string' || !FILE_SIZE_RE.test(f.size.trim()))) {
        throw new DomainError('Invalid workspace export: file has an invalid size.', 400);
      }
      f.type = f.type ?? 'other';
      f.size = typeof f.size === 'string' ? f.size.trim() : '';
    }
  }

  function normalizeProjectsAndTasks() {
    for (const p of normalized.data.projects) {
      p.status = p.status ?? 'active';
      p.color = p.color ?? 'indigo';
      p.icon = p.icon ?? 'folder';
      p.desc = typeof p.desc === 'string' ? p.desc : '';
    }
    for (const t of normalized.data.tasks) {
      t.priority = t.priority ?? 'none';
      t.recur = validateRecur(t.recur);
      t.subtasks = rowsOf(t.subtasks);
      t.labels = rowsOf(t.labels);
      t.deps = rowsOf(t.deps);
      t.attachments = rowsOf(t.attachments);
      t.prs = normalizeTaskPrLinks(t.prs);
    }
  }

  function normalizeColors() {
    normalized.data.ws.c = normalizeImportColor(normalized.data.ws.c, '#1D1C1A', 'workspace');
    for (const w of normalized.data.workspaces) {
      w.c = normalizeImportColor(w.c, '#1D1C1A', 'workspace');
    }
    for (const m of normalized.data.members) {
      if (typeof m.name !== 'string' || m.name.trim() === '') {
        throw new DomainError('Invalid workspace export: every member needs a name.', 400);
      }
      m.c = normalizeImportColor(m.c, '#5A67D8', 'member');
    }
    for (const l of normalized.data.labels) {
      if (typeof l.name !== 'string' || l.name.trim() === '') {
        throw new DomainError('Invalid workspace export: every label needs a name.', 400);
      }
      l.c = normalizeImportColor(l.c, PCOLORS['indigo'] ?? '#5A67D8', 'label');
    }
    for (const team of normalized.data.teams) {
      team.c = normalizeImportColor(team.c, PCOLORS['indigo'] ?? '#5A67D8', 'team');
    }
  }

  function validateTasks() {
    for (const t of data.tasks) {
      if (!projIds.has(t.project) || typeof t.title !== 'string' || !Object.hasOwn(ST, t.status)) {
        throw new DomainError('Invalid workspace export: every task needs a valid project, title, and status.', 400);
      }
      if (typeof t.key !== 'string' || !SAFE_KEY_RE.test(t.key)) {
        throw new DomainError('Invalid workspace export: every task needs a valid key.', 400);
      }
      if (t.priority !== undefined && t.priority !== null && !Object.hasOwn(PR, t.priority)) {
        throw new DomainError('Invalid workspace export: task has an invalid priority.', 400);
      }
      validateRecur(t.recur);
      if ('subtasks' in t && !validSubtasks(t.subtasks)) {
        throw new DomainError('Invalid workspace export: malformed task subtasks.', 400);
      }
    }
  }

  function validateProjects() {
    for (const p of data.projects) {
      if (typeof p.name !== 'string' || p.name.trim() === '' || typeof p.key !== 'string' || !SAFE_KEY_RE.test(p.key)) {
        throw new DomainError('Invalid workspace export: every project needs a valid name and key.', 400);
      }
      if (p.status !== undefined && !Object.hasOwn(PSTAT, p.status)) {
        throw new DomainError('Invalid workspace export: project has an invalid status.', 400);
      }
      if (p.color !== undefined && !Object.hasOwn(PCOLORS, p.color)) {
        throw new DomainError('Invalid workspace export: project has an invalid color.', 400);
      }
      if (p.icon !== undefined && (typeof p.icon !== 'string' || !ICON_NAME_RE.test(p.icon))) {
        throw new DomainError('Invalid workspace export: project has an invalid icon.', 400);
      }
      projIds.add(p.id);
    }
  }
}
/** @param {unknown} value */
function validSubtasks(value) {
  return Array.isArray(value) && value.every((/** @type {unknown} */ item) => isPlainObject(item) && isSafeRecordId(item['id']));
}

/** @param {Record<string,unknown>} data @returns {asserts data is WorkspaceData} */
function assertCollections(data) {
  const template = createDefaultState().data;

  if (!isPlainObject(data['ws']) || typeof data['ws']['name'] !== 'string' || data['ws']['name'].trim() === '') {
    throw new DomainError('Choose a full Gr8r workspace JSON export.', 400);
  }
  for (const k of Object.keys(template)) {
    if (Array.isArray(template[k]) && !Array.isArray(data[k])) {
      throw new DomainError(`Invalid workspace export: "${k}" must be an array.`, 400);
    }
  }
  for (const k of KEYED_IMPORT_COLLECTIONS) {
    if (!Array.isArray(data[k])) {
      continue;
    }
    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {unknown[]} */
    const rows = data[k];
    for (const row of rows) {
      if (!isPlainObject(row) || typeof row['id'] !== 'string' || !isSafeRecordId(row['id']) || seen.has(row['id'])) {
        throw new DomainError(`Invalid workspace export: malformed or duplicate record in "${k}".`, 400);
      }
      seen.add(row['id']);
    }
  }
}

/* ---------- lookups & resolvers ---------- */
