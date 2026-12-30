import { minsAgo, uid } from '../dates.js';
import { stripMarkdownCodeAndComments } from '../markdown/plain-text.js';
import { DomainError, MAX_SUMMARY_CHARS, nonZero, nonEmpty, notificationPreferences, hasText, rowsOf, optionalString } from './base.js';
import { isArchived, findMember, findProject, findTask, projectProgress, ensureTeams, requireProject, requireTask, validMemberId } from './lookups.js';
import { normalizeAgentName } from './validation.js';
/** @import { WorkspaceProject, WorkspaceTask, WorkspaceNotif, WorkspaceData, TaskRef, ProjectRef, MutationOptions, QueryFilters } from '../../../types/fork-domain.js' */

/* ---------- live inbox & notifications ---------- */
const NOTIF_TYPES = ['blocker', 'mention', 'assign', 'comment', 'update'];

/** @param {WorkspaceData} data @param {unknown} rawText */
export function mentionsWorkspaceOwner(data, rawText) {
  const np = notificationPreferences(data);
  if (np.mention_all === false && np.mention_ws !== true && np.mention_team === false) {
    return false;
  }
  const stripped = stripMarkdownCodeAndComments(rawText);
  const tokens = [...stripped.matchAll(/(?:^|[^\w/])@([a-z0-9._-]+)(?![a-z0-9._/-])/gi)]
    .map(m => (m[1] ?? '').replace(/[._-]+$/, '').toLowerCase())
    .filter(item => item !== '');
  if (tokens.length === 0) {
    return false;
  }
  const owner = findMember(data, data.me);
  const ownerTokens = new Set(['me', 'owner']);
  addOwnerTokens();
  if (np.mention_all !== false && tokens.some(tok => ownerTokens.has(tok))) {
    return true;
  }
  if (np.mention_ws === true && tokens.some(tok => tok === 'workspace' || tok === 'everyone' || tok === 'here')) {
    return true;
  }
  if (np.mention_team !== false && data.me !== '') {
    const myTeamTokens = new Set(
      ensureTeams(data)
        .filter(tm => (tm.members || []).includes(data.me))
        .map(tm => (typeof tm.name === 'string' ? tm.name : '').trim().toLowerCase().replace(/\s+/g, ''))
        .filter(item => item !== ''),
    );
    if (tokens.some(tok => myTeamTokens.has(tok.replace(/-/g, '')))) {
      return true;
    }
  }
  return false;
  function addOwnerTokens() {
    if (owner) {
      const nameParts = (typeof owner.name === 'string' ? owner.name : '')
        .toLowerCase()
        .split(/\s+/)
        .filter(item => item !== '');
      for (const part of nameParts) {
        ownerTokens.add(part);
      }
      if (nameParts.length > 1) {
        ownerTokens.add(nameParts.join(''));
        ownerTokens.add(nameParts.join('-'));
      }
      const emailLocal = (owner.email ?? '').split('@')[0]?.toLowerCase();
      if (hasText(emailLocal)) {
        ownerTokens.add(emailLocal);
      }
    }
  }
}

/** @param {WorkspaceData} data @param {{type?:string,agent?:string|null,by?:string|null,task?:TaskRef|null,project?:ProjectRef|null,text?:string,snippet?:string,read?:boolean}} fields @param {MutationOptions} opts */
export function pushNotif(data, fields = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const rawType = optionalString(fields.type, `Invalid notification type. Expected one of: ${NOTIF_TYPES.join(', ')}`);
  const type = rawType !== undefined && rawType !== '' ? rawType : 'update';
  if (!NOTIF_TYPES.includes(type)) {
    throw new DomainError(`Invalid notification type "${type}". Expected one of: ${NOTIF_TYPES.join(', ')}`);
  }
  const agent = normalizeAgentName(fields.agent ?? opts.agent);
  if (hasText(opts.agent) && opts.source !== 'github' && type !== 'blocker' && type !== 'mention') {
    return null;
  }
  const by = fields.by !== undefined ? validMemberId(data, fields.by) : null;
  const taskObj = resolveNotificationTask();
  const projId = resolveNotificationProject();
  data.notifs = Array.isArray(data.notifs) ? data.notifs : [];
  const n = buildNotification();
  function buildNotification() {
    return {
      id: uid('n'),
      type,
      by,
      ...(hasText(agent) ? { agent } : {}),
      task: nonEmpty(taskObj?.id) ?? null,
      project: projId,
      text: fields.text ?? '',
      snippet: (fields.snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_SUMMARY_CHARS),
      at: now,
      read: Boolean(fields.read),
    };
  }
  data.notifs.unshift(n);
  return n;
  function resolveNotificationTask() {
    if (fields.task === undefined || fields.task === null || fields.task === '') {
      return null;
    }
    return typeof fields.task === 'object' ? fields.task : findTask(data, fields.task);
  }
  function resolveNotificationProject() {
    if (fields.project === undefined || fields.project === null || fields.project === '') {
      return taskObj?.project ?? null;
    }
    return typeof fields.project === 'object' ? fields.project.id : fields.project;
  }
}

/** @param {WorkspaceData} data @param {string|null|undefined} id */
export function memberName(data, id) {
  return hasText(id) ? (nonEmpty(findMember(data, id)?.name) ?? null) : null;
}

/** @param {WorkspaceData} data @param {WorkspaceNotif} n */
export function formatNotifForApi(data, n) {
  const t = hasText(n.task) ? findTask(data, n.task) : null;
  const p = notificationProject();
  function notificationProject() {
    const projectId = nonEmpty(n.project) ?? t?.project;
    return hasText(projectId) ? findProject(data, projectId) : null;
  }
  return {
    ...n,
    agent: nonEmpty(n.agent) ?? null,
    byName: memberName(data, n.by),
    taskKey: nonEmpty(t?.key) ?? null,
    taskTitle: nonEmpty(t?.title) ?? null,
    taskStatus: nonEmpty(t?.status) ?? null,
    projectKey: nonEmpty(p?.key) ?? null,
    projectName: nonEmpty(p?.name) ?? null,
  };
}

/** @param {WorkspaceData} data @param {QueryFilters} filters */
export function queryInbox(data, filters = {}) {
  let list = Array.isArray(data.notifs) ? data.notifs.slice() : [];
  const hasProject = Boolean(filters.project);
  if (hasProject) {
    const p = requireProject(data, filters.project);
    list = list.filter(n => n.project === p.id);
  }
  const hasTask = Boolean(filters.task);
  if (hasTask) {
    const t = requireTask(data, filters.task);
    list = list.filter(n => n.task === t.id);
  }
  if (hasText(filters.type) && filters.type !== 'all') {
    const types = filters.type
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(item => item !== '');
    for (const ty of types) {
      if (!NOTIF_TYPES.includes(ty)) {
        throw new DomainError(`Invalid inbox type "${ty}". Expected one of: ${NOTIF_TYPES.join(', ')}`);
      }
    }
    const allow = new Set(types);
    list = list.filter(n => allow.has(n.type ?? ''));
  }
  const unreadOnly = filters.unread === true || (typeof filters.unread === 'string' && ['1', 'true', 'yes'].includes(filters.unread.trim().toLowerCase()));
  if (unreadOnly) {
    list = list.filter(n => {
      const read = Boolean(n.read);
      return !read;
    });
  }
  list.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const lim = Number(filters.limit);
  if (Number.isFinite(lim) && lim > 0) {
    list = list.slice(0, lim);
  }
  return list;
}

/** @param {WorkspaceData} data @param {string} notifId */
export function setNotifRead(data, notifId, read = true) {
  const n = rowsOf(data.notifs).find(x => x.id === notifId);
  if (!n) {
    throw new DomainError(`Notification not found: ${notifId}`, 404);
  }
  n.read = read;
  return n;
}

/** @param {WorkspaceData} data @param {QueryFilters} filters */
export function markAllNotifsRead(data, filters = {}) {
  const targets = queryInbox(data, { ...filters, unread: true, limit: undefined });
  for (const n of targets) {
    n.read = true;
  }
  return targets.length;
}

/** @param {WorkspaceData} data @param {string} notifId */
export function deleteNotif(data, notifId) {
  const list = rowsOf(data.notifs);
  const idx = list.findIndex(x => x.id === notifId);
  if (idx < 0) {
    throw new DomainError(`Notification not found: ${notifId}`, 404);
  }
  const [removed] = list.splice(idx, 1);
  if (!removed) {
    throw new DomainError('Removal failed', 500);
  }
  return removed;
}

/* ---------- activity ---------- */
// Early releases stored minutes ago for project.last; real workspace timestamps are epoch milliseconds.
/** @param {number|undefined} last @returns {boolean} */
const hasProjectTimestamp = last => typeof last === 'number' && Number.isFinite(last) && last >= 1e12;

/** @param {WorkspaceData} data @param {string} projectId @param {unknown} now */
export function touchProject(data, projectId, now) {
  const project = findProject(data, projectId);
  if (!project || typeof now !== 'number' || !Number.isFinite(now)) {
    return false;
  }
  const next = project.last !== undefined && hasProjectTimestamp(project.last) ? Math.max(project.last, now) : now;
  if (project.last === next) {
    return false;
  }
  project.last = next;
  return true;
}

/** @param {WorkspaceData} data @param {WorkspaceProject} project */
export function projectLastAt(data, project, now = Date.now()) {
  if (project.last !== undefined && hasProjectTimestamp(project.last)) {
    return project.last;
  }
  let last = 0;
  scanUpdates();
  return nonZero(last) ?? (project.last !== undefined && Number.isFinite(project.last) && project.last > 0 ? Math.max(0, minsAgo(project.last, now)) : 0);
  function scanUpdates() {
    for (const t of data.tasks) {
      if (t.project === project.id && !isArchived(t)) {
        last = Math.max(last, nonZero(t.updated) ?? t.created ?? 0);
      }
    }
    for (const doc of rowsOf(data.docs)) {
      if (doc.project === project.id) {
        last = Math.max(last, nonZero(doc.updated) ?? doc.created ?? 0);
      }
    }
  }
}

/** @param {WorkspaceData} data @param {WorkspaceProject[]} projects */
export function sortProjects(data, projects, sort = 'recent', now = Date.now()) {
  /** @param {WorkspaceProject} p */
  function key(p) {
    switch (sort) {
      case 'name':
        return p.name;
      case 'due':
        return nonEmpty(p.due) ?? '9999-12-31';
      case 'progress':
        return -projectProgress(data, p.id);
      default:
        return -projectLastAt(data, p, now);
    }
  }
  return [...projects].sort((a, b) => {
    const ka = key(a),
      kb = key(b);
    if (ka > kb) {
      return 1;
    }
    return ka < kb ? -1 : 0;
  });
}

/** @param {WorkspaceData} data @param {WorkspaceTask} task @param {number} now */
export function touchTask(data, task, now) {
  task.updated = now;
  touchProject(data, task.project, now);
}

/** @param {WorkspaceData} data @param {string} verb @param {WorkspaceTask|null} task @param {string} extra @param {MutationOptions} opts */
export function logActivity(data, verb, task = null, extra = '', opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const agent = normalizeAgentName(opts.agent);
  const project = opts.projectId ?? task?.project ?? null;
  const entry = {
    id: uid('a'),
    by,
    ...(hasText(agent) ? { agent } : {}),
    verb,
    task: nonEmpty(task?.id) ?? null,
    project,
    at: now,
    extra,
  };
  data.activity.unshift(entry);
  if (task) {
    touchTask(data, task, now);
  } else if (hasText(project)) {
    touchProject(data, project, now);
  }
}
