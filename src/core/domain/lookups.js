import { LABELS, PCOLORS, TEAMS_SEED, isClosedStatus } from '../constants.js';
import { diffD, parse, todayDate } from '../dates.js';
import { DomainError, DEFAULT_CLAIM_TTL_MS, UNSAFE_OBJECT_IDS, isPlainObject, rowsOf, hasText, nonEmpty, optionalString } from './base.js';
/** @import { WorkspaceLabel, WorkspaceMember, WorkspaceProject, Subtask, WorkspaceTask, WorkspaceData, WorkspaceState, TaskRef, ProjectRef } from '../../../types/fork-domain.js' */

/** @param {WorkspaceData} data @param {string|null|undefined} id */
export const findMember = (data, id) => rowsOf(data.members).find(m => m.id === id) || null;
/** @param {WorkspaceData} data @param {string|null|undefined} id */
export const findProject = (data, id) => rowsOf(data.projects).find(p => p.id === id) || null;
/** @param {WorkspaceData} data @param {string|null|undefined} id */
export const findTask = (data, id) => rowsOf(data.tasks).find(t => t.id === id) || null;
// Older snapshots can store numeric archive flags.
/** @param {{archived?:boolean|undefined}|null|undefined} record */
export function isArchived(record) {
  return Boolean(record?.archived);
}

/** @param {WorkspaceData} data @param {WorkspaceProject|null|undefined} p */
export const canSeeProject = (data, p, actor = data.me) => {
  if (!p) {
    return false;
  }
  const isPrivate = Boolean(p.private);
  return !isPrivate || (p.members || []).includes(actor);
};
/** @param {WorkspaceData} data */
export const visibleProjectsOf = (data, actor = data.me) =>
  rowsOf(data.projOrder)
    .map(id => findProject(data, id))
    .filter(item => item !== null)
    .filter(p => !isArchived(p) && canSeeProject(data, p, actor));
/** @param {WorkspaceData} data @param {string} pid */
export const tasksOfProject = (data, pid) => data.tasks.filter(t => t.project === pid && !isArchived(t));
/** @param {WorkspaceData} data */
export const allTasksOf = (data, actor = data.me) =>
  data.tasks.filter(t => {
    const p = findProject(data, t.project);
    return !isArchived(t) && p !== null && !isArchived(p) && canSeeProject(data, p, actor);
  });
/** @param {WorkspaceData} data @param {string} tid */
export const commentsOfTask = (data, tid) => rowsOf(data.comments).filter(c => c.task === tid);
/** @param {WorkspaceData} data @param {string} tid */
export const childrenOfTask = (data, tid) => data.tasks.filter(t => !isArchived(t) && t.parent === tid);
/** @param {WorkspaceTask} t @param {Date|number} [today] */
export const isTaskOverdue = (t, today = todayDate()) =>
  hasText(t.due) && !isClosedStatus(t.status) && diffD(parse(t.due) ?? 0, typeof today === 'number' ? new Date(today) : today) < 0;
/** @param {WorkspaceTask|null|undefined} d @returns {d is WorkspaceTask} */
export const isOpenDependency = d => d !== undefined && d !== null && !isArchived(d) && !isClosedStatus(d.status);
/** @param {WorkspaceData} data @param {WorkspaceTask} t @param {Map<string,WorkspaceTask>|null} [tasks] */
export const openDepsOfTask = (data, t, tasks) =>
  rowsOf(t.deps)
    .map(id => (tasks ? tasks.get(id) : findTask(data, id)))
    .filter(isOpenDependency);
/** @param {WorkspaceData} data @param {WorkspaceTask} t */
export const isTaskBlocked = (data, t) => openDepsOfTask(data, t).length > 0;
/** @param {WorkspaceTask|null|undefined} task */
export const isClaimActive = (task, now = Date.now()) => {
  if (!hasText(task?.claimedBy)) {
    return false;
  }
  const expiresAt = task.claimExpiresAt ?? (typeof task.claimedAt === 'number' ? task.claimedAt + DEFAULT_CLAIM_TTL_MS : 0);
  return expiresAt !== 0 ? expiresAt > now : true;
};
/** @param {WorkspaceTask} t @param {WorkspaceProject|null|undefined} project @param {number} now */
export const readyToClaim = (t, project, now) =>
  Boolean(t) && !isArchived(t) && !isArchived(project) && (t.status === 'backlog' || t.status === 'todo') && !isClaimActive(t, now);
/** @param {WorkspaceData} data @param {WorkspaceTask|null|undefined} t @param {number} now */
export const isTaskReady = (data, t, now = Date.now()) => {
  if (!t) {
    return false;
  }
  return readyToClaim(t, findProject(data, t.project), now) && !isTaskBlocked(data, t);
};

/** @param {WorkspaceData} data @param {string} pid */
export function projectProgress(data, pid) {
  const active = tasksOfProject(data, pid).filter(t => t.status !== 'canceled');
  if (active.length === 0) {
    return 0;
  }
  return Math.round((active.filter(t => t.status === 'done').length / active.length) * 100);
}

/** @param {Partial<WorkspaceData>} data */
export function ensureTeams(data) {
  return Array.isArray(data.teams) ? data.teams : Array.from(TEAMS_SEED, t => ({ ...t }));
}

/** @param {Partial<WorkspaceData>} data */
export function ensureLabels(data) {
  return Array.isArray(data.labels) ? data.labels : Array.from(LABELS, l => ({ ...l }));
}

/** @param {WorkspaceData} data */
export function mutableTeams(data) {
  if (!Array.isArray(data.teams)) {
    data.teams = Array.from(TEAMS_SEED, t => ({ ...t }));
  }
  return data.teams;
}

/** @param {Partial<WorkspaceData>} data */
export function mutableLabels(data) {
  if (!Array.isArray(data.labels)) {
    data.labels = Array.from(LABELS, l => ({ ...l }));
  }
  return data.labels;
}

const RESERVED_LABEL_IDS = new Set(['none', 'null', 'clear', 'all']);
/** @param {unknown} raw */
function slugifyLabelId(raw) {
  const text = String(raw);
  if (raw === null || raw === undefined) {
    return '';
  }
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** @param {unknown} raw */
function resolveLabelColor(raw, index = 0) {
  const palette = Object.values(PCOLORS);
  const color = String(raw);
  const s = color.trim();
  if (raw === null || raw === undefined || s === '') {
    return palette[index % palette.length] ?? '#5A67D8';
  }
  const key = s.toLowerCase();
  if (Object.hasOwn(PCOLORS, key) && typeof PCOLORS[key] === 'string') {
    return PCOLORS[key];
  }
  if (/^#[0-9a-f]{6}$/i.test(s)) {
    return s.toUpperCase();
  }
  throw new DomainError(`Invalid label color "${color}". Expected a #RRGGBB hex code or one of: ${Object.keys(PCOLORS).join(', ')}`);
}

/** @param {WorkspaceData} data @param {unknown} ref */
export function resolveLabel(data, ref) {
  const label = String(ref);
  if (ref === undefined || ref === null || ref === '') {
    return null;
  }
  if (isPlainObject(ref) && typeof ref['id'] === 'string' && ref['id'] !== '') {
    return ensureLabels(data).find(l => l.id === ref['id']) || null;
  }
  const q = label.trim().toLowerCase();
  if (q === '') {
    return null;
  }
  const list = ensureLabels(data);
  return list.find(l => l.id.toLowerCase() === q) || list.find(l => l.name.toLowerCase() === q) || null;
}

/** @param {WorkspaceData} data @param {unknown} ref */
function requireLabel(data, ref) {
  const lbl = resolveLabel(data, ref);
  if (!lbl) {
    throw new DomainError(`Label not found: ${String(ref)}`, 404);
  }
  return lbl;
}

/** @param {Partial<WorkspaceData>} data @param {Partial<WorkspaceLabel> & {color?:string}} fields */
export function createLabel(data, fields = {}) {
  const list = mutableLabels(data);
  const name = (optionalString(fields.name, 'Label name must be a string') ?? '').trim();
  if (name === '') {
    throw new DomainError('Label name is required');
  }
  const rawSlug = slugifyLabelId(fields.id ?? name);
  const id = fields.id === undefined && UNSAFE_OBJECT_IDS.has(rawSlug) ? `label-${rawSlug}` : rawSlug;
  if (id === '' || RESERVED_LABEL_IDS.has(id) || UNSAFE_OBJECT_IDS.has(id)) {
    throw new DomainError(`Invalid label id "${fields.id ?? name}"`);
  }
  if (list.some(l => l.id.toLowerCase() === id)) {
    throw new DomainError(`Label "${id}" already exists`, 409);
  }
  if (list.some(l => l.name.toLowerCase() === name.toLowerCase())) {
    throw new DomainError(`Label "${name}" already exists`, 409);
  }
  const c = resolveLabelColor(fields.color ?? fields.c, list.length);
  const created = { id, name, c };
  list.push(created);
  return created;
}

/** @param {WorkspaceData} data @param {unknown} ref @param {Partial<WorkspaceLabel> & {color?:string}} patch */
export function updateLabel(data, ref, patch = {}) {
  const list = mutableLabels(data);
  const lbl = requireLabel(data, ref);
  if (patch.name !== undefined) {
    if (typeof patch.name !== 'string') {
      throw new DomainError('Label name must be a string');
    }
    const name = patch.name.trim();
    if (name === '') {
      throw new DomainError('Label name cannot be empty');
    }
    if (list.some(l => l.id !== lbl.id && l.name.toLowerCase() === name.toLowerCase())) {
      throw new DomainError(`Label "${name}" already exists`, 409);
    }
    lbl.name = name;
  }
  if (patch.color !== undefined || patch.c !== undefined) {
    lbl.c = resolveLabelColor(patch.color ?? patch.c);
  }
  return lbl;
}

/** @template Filter @param {Filter[]} filters @param {string} field @param {Set<string>} validIds */
function scrubFiltersInList(filters, field, validIds) {
  if (!Array.isArray(filters)) {
    return { filters, changed: false };
  }
  let changed = false;
  const out = [];
  for (const f of filters) {
    if (isPlainObject(f) && f['f'] === field && Array.isArray(f['v']) && f['v'].length > 0) {
      /** @type {unknown[]} */ const ids = f['v'];
      const clean = ids.filter(id => typeof id === 'string' && validIds.has(id));
      if (clean.length !== f['v'].length) {
        changed = true;
        if (clean.length === 0) {
          continue;
        }
        out.push({ ...f, v: clean });
        continue;
      }
    }
    out.push(f);
  }
  return { filters: changed ? out : filters, changed };
}

/** @param {unknown[]} savedViews @param {WorkspaceState['views']|undefined} views @param {string} field @param {Set<string>} validIds */
export function scrubViewFilters(savedViews, views, field, validIds) {
  let changed = false;
  for (const v of [...rowsOf(savedViews), ...Object.values(views ?? {})]) {
    if (isPlainObject(v) && Array.isArray(v['filters'])) {
      const res = scrubFiltersInList(v['filters'], field, validIds);
      if (res.changed) {
        v['filters'] = res.filters;
        changed = true;
      }
    }
  }
  return changed;
}

/** @param {WorkspaceData} data @param {unknown} ref @param {{views?: WorkspaceState["views"]}} opts */
export function deleteLabel(data, ref, opts = {}) {
  const lbl = requireLabel(data, ref);
  data.labels = mutableLabels(data).filter(l => l.id !== lbl.id);
  const validIds = new Set(data.labels.map(l => l.id));
  for (const t of rowsOf(data.tasks)) {
    if (Array.isArray(t.labels) && t.labels.includes(lbl.id)) {
      t.labels = t.labels.filter(id => id !== lbl.id);
    }
  }
  scrubViewFilters(data.savedViews, opts.views, 'labels', validIds);
  return lbl;
}

/** @param {WorkspaceData} data @param {ProjectRef|null|undefined} ref @param {{includeArchived?:boolean}} [options] */
export function resolveProject(data, ref, { includeArchived = true } = {}) {
  if (ref === undefined || ref === null || ref === '') {
    return null;
  }
  if (typeof ref === 'object') {
    return typeof ref.id === 'string' && ref.id !== '' ? ref : null;
  }
  if (typeof ref !== 'string') {
    return null;
  }
  const s = ref.trim();
  const upper = s.toUpperCase();
  const p = data.projects.find(x => x.id === s) || data.projects.find(x => typeof x.key === 'string' && x.key.toUpperCase() === upper) || null;
  if (!p || (!includeArchived && isArchived(p))) {
    return null;
  }
  return p;
}

/** @param {WorkspaceData} data @param {ProjectRef|null|undefined} ref @param {{includeArchived?:boolean}} [opts] */
export function requireProject(data, ref, opts) {
  const p = resolveProject(data, ref, opts);
  if (!p) {
    throw new DomainError(`Project not found: ${String(typeof ref === 'object' ? ref?.id : ref)}`, 404);
  }
  return p;
}

/** @param {WorkspaceData} data @param {TaskRef|null|undefined} ref @param {{includeArchived?:boolean}} [options] */
export function resolveTask(data, ref, { includeArchived = true } = {}) {
  if (ref === undefined || ref === null || ref === '') {
    return null;
  }
  if (typeof ref === 'object') {
    return typeof ref.id === 'string' && ref.id !== '' ? ref : null;
  }
  if (typeof ref !== 'string') {
    return null;
  }
  const s = ref.trim();
  const upper = s.toUpperCase();
  const t = data.tasks.find(x => x.id === s) || data.tasks.find(x => typeof x.key === 'string' && x.key.toUpperCase() === upper) || null;
  if (!t || (!includeArchived && isArchived(t))) {
    return null;
  }
  return t;
}

/** @param {WorkspaceData} data @param {TaskRef|null|undefined} ref @param {{includeArchived?:boolean}} [opts] */
export function requireTask(data, ref, opts) {
  const t = resolveTask(data, ref, opts);
  if (!t) {
    throw new DomainError(`Task not found: ${String(typeof ref === 'object' ? ref?.id : ref)}`, 404);
  }
  return t;
}

/** @param {WorkspaceData} data @param {unknown} ref */
export function resolveMember(data, ref) {
  const raw = String(ref);
  if (ref === null || ref === undefined) {
    return null;
  }
  const s = raw.trim();
  if (s === '' || s.toLowerCase() === 'none' || s.toLowerCase() === 'unassigned') {
    return null;
  }
  if (s.toLowerCase() === 'me') {
    return nonEmpty(data.me) ?? null;
  }
  const lower = s.toLowerCase();
  const exact =
    data.members.find(m => m.id === s) ||
    data.members.find(m => m.email?.toLowerCase() === lower) ||
    data.members.find(m => typeof m.name === 'string' && m.name.toLowerCase() === lower);
  if (exact) {
    return exact.id;
  }
  const byFirst = data.members.filter(m => typeof m.name === 'string' && m.name.split(/\s+/)[0]?.toLowerCase() === lower);
  if (byFirst.length === 1 && byFirst[0]) {
    return byFirst[0].id;
  }
  throw new DomainError(`Member not found: ${raw}`, 400);
}

/** @param {WorkspaceData} data @param {string|null|undefined} id */
export function validMemberId(data, id) {
  return hasText(id) && findMember(data, id) ? id : null;
}

/** @param {WorkspaceData} data @param {string | WorkspaceMember|null|undefined} memberOrRef */
export function removeMember(data, memberOrRef) {
  let id;
  if (typeof memberOrRef === 'object') {
    id = memberOrRef?.id;
  } else if (typeof memberOrRef === 'string') {
    id = memberOrRef.trim();
  }
  const member = findMember(data, id);
  if (!member) {
    throw new DomainError(`Member not found: ${String(id)}`, 404);
  }
  const m = member;
  if (m.id === data.me) {
    throw new DomainError('Cannot remove workspace owner');
  }
  data.members = data.members.filter(x => x.id !== m.id);
  removeAssignments();
  reassignContent();
  return m;
  function reassignContent() {
    for (const n of rowsOf(data.notifs)) {
      if (n.by === m.id) {
        n.by = null;
      }
    }
    for (const f of rowsOf(data.files)) {
      if (f.by === m.id) {
        f.by = data.me;
      }
    }
    for (const doc of rowsOf(data.docs)) {
      if (doc.by === m.id) {
        doc.by = data.me;
      }
      if (doc.updatedBy === m.id) {
        doc.updatedBy = data.me;
      }
    }
  }

  function removeAssignments() {
    for (const t of data.tasks) {
      if (t.assignee === m.id) {
        t.assignee = null;
      }
      for (const s of rowsOf(t.subtasks)) {
        if (s.assignee === m.id) {
          s.assignee = null;
        }
      }
    }
    for (const p of data.projects) {
      p.members = (p.members || []).filter(memberId => memberId !== m.id);
      if (p.lead === m.id) {
        p.lead = data.me;
        if (data.me !== '' && !p.members.includes(data.me)) {
          p.members.push(data.me);
        }
      }
    }
  }
}

/** @param {WorkspaceTask|null|undefined} task @param {string | Subtask|null|undefined} ref */
export function resolveSubtask(task, ref) {
  if (!task || ref === null || ref === undefined || ref === '') {
    return null;
  }
  if (typeof ref === 'object') {
    return typeof ref.id === 'string' && ref.id !== '' ? ref : null;
  }
  if (typeof ref !== 'string') {
    return null;
  }
  const s = ref.trim();
  return task.subtasks.find(x => x.id === s) || null;
}

/** @param {WorkspaceTask} task @param {string | Subtask} ref */
export function requireSubtask(task, ref) {
  const sub = resolveSubtask(task, ref);
  if (!sub) {
    throw new DomainError(`Subtask not found: ${typeof ref === 'object' ? ref.id : ref}`, 404);
  }
  return sub;
}

/* ---------- validators ---------- */
