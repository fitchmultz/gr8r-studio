import { rowsOf, hasText, nonEmpty, nonZero } from './base.js';
import { PR, STATUSES, isClosedStatus } from '../constants.js';
import { diffD, isIsoDate, parse, todayDate } from '../dates.js';
import { stripHtml } from '../markdown/plain-text.js';
import {
  findMember,
  findProject,
  findTask,
  canSeeProject,
  visibleProjectsOf,
  tasksOfProject,
  allTasksOf,
  commentsOfTask,
  childrenOfTask,
  isArchived,
  isTaskOverdue,
  isOpenDependency,
  openDepsOfTask,
  isClaimActive,
  readyToClaim,
  projectProgress,
  resolveLabel,
  requireProject,
  requireTask,
  resolveMember,
} from './lookups.js';
import { taskDescription } from './validation.js';
import { projectLastAt } from './activity.js';
/** @import { WorkspaceProject, WorkspaceTask, WorkspaceData, WorkspaceState, QueryFilters } from '../../../types/fork-domain.js' */

/** @template { {id:string} } Row @param {readonly Row[]|undefined} rows @returns {Map<string,Row>} */
export function indexById(rows) {
  /** @type {Map<string,Row>} */
  const index = new Map();
  for (const row of rows ?? []) {
    if (!index.has(row.id)) {
      index.set(row.id, row);
    }
  }
  return index;
}

// Build reverse links once per list response, in workspace order. Never cache
// across edits: visibility, claims and links can all change between requests.
/** @param {WorkspaceData} data */
export function taskFormatter(data) {
  const index = taskIndex(data);
  return /** @param {WorkspaceTask} t */ t => formatTaskForApi(data, t, Date.now(), index);
}
/** @param {WorkspaceData} data */
function taskIndex(data) {
  /** @type {Map<string,string[]>} */
  const blocks = new Map();
  for (const task of data.tasks) {
    if (isArchived(task)) {
      continue;
    }
    for (const id of new Set(rowsOf(task.deps))) {
      if (!blocks.has(id)) {
        blocks.set(id, []);
      }
      blocks.get(id)?.push(task.key);
    }
  }
  const index = {
    projects: indexById(data.projects),
    members: indexById(data.members),
    tasks: indexById(data.tasks),
    children: Map.groupBy(
      data.tasks.filter(t => !isArchived(t) && hasText(t.parent)),
      t => t.parent,
    ),
    spawned: Map.groupBy(
      data.tasks.filter(t => hasText(t.discoveredFrom)),
      t => t.discoveredFrom,
    ),
    comments: Map.groupBy(rowsOf(data.comments), c => c.task),
    blocks,
  };
  return index;
}

/** @param {WorkspaceData} data @param {WorkspaceTask} t @param {number} now @param {ReturnType<typeof taskIndex>} [index] */
export function formatTaskForApi(data, t, now = Date.now(), index) {
  /** @param {string} id */
  const project = id => (index ? index.projects.get(id) : findProject(data, id));
  /** @param {string} id */
  const task = id => (index ? index.tasks.get(id) : findTask(data, id));
  /** @param {string|null|undefined} id */
  const assigneeName = id => nonEmpty((index ? index.members.get(id ?? '') : findMember(data, id))?.name) ?? null;
  const p = project(t.project);
  const parentTask = hasText(t.parent) ? task(t.parent) : null;
  const source = hasText(t.discoveredFrom) ? task(t.discoveredFrom) : null;
  const discoveredFrom = source && canSeeProject(data, project(source.project)) ? source : null;
  const children = index ? (index.children.get(t.id) ?? []) : childrenOfTask(data, t.id);
  const activeChildren = children.filter(c => c.status !== 'canceled');
  const deps = rowsOf(t.deps).map(task);
  const openDeps = deps.filter(isOpenDependency);
  const description = taskDescription(t);
  const activeClaim = isClaimActive(t, now);
  return {
    ...t,
    ...family(),
    ...claim(),
    ...dependenciesAndProject(),
    description,
    descMarkdown: description,
    ...relatedWork(),
  };
  function relatedWork() {
    return {
      discoveredFrom: discoveredFrom?.id ?? null,
      discoveredFromKey: discoveredFrom?.key ?? null,
      spawnedTasks: (index ? (index.spawned.get(t.id) ?? []) : data.tasks.filter(other => other.discoveredFrom === t.id))
        .filter(other => canSeeProject(data, project(other.project)))
        .map(({ id, key, title, status }) => ({ id, key, title, status })),
      receipt: t.receipt ?? null,
      subtaskDoneCount: rowsOf(t.subtasks).filter(s => s.done).length,
      subtaskCount: rowsOf(t.subtasks).length,
      commentCount: index ? (index.comments.get(t.id)?.length ?? 0) : commentsOfTask(data, t.id).length,
    };
  }

  function dependenciesAndProject() {
    return {
      blocked: openDeps.length > 0,
      ready: readyToClaim(t, p, now) && openDeps.length === 0,
      openDepKeys: openDeps.map(d => d.key),
      projectKey: nonEmpty(p?.key) ?? null,
      projectName: nonEmpty(p?.name) ?? null,
      projectArchived: isArchived(p),
      assigneeName: assigneeName(t.assignee),
      subtasks: rowsOf(t.subtasks).map(s => Object.assign({}, s, { assigneeName: assigneeName(s.assignee) })),
      depKeys: deps.map(d => d?.key).filter(item => item !== undefined && item !== ''),
      blocksKeys: index
        ? (index.blocks.get(t.id) ?? [])
        : data.tasks.filter(other => !isArchived(other) && rowsOf(other.deps).includes(t.id)).map(other => other.key),
    };
  }

  function claim() {
    return {
      claimedBy: activeClaim ? t.claimedBy : null,
      claimedAt: activeClaim ? (t.claimedAt ?? null) : null,
      claimedSessionId: activeClaim ? (t.claimedSessionId ?? null) : null,
      claimExpiresAt: activeClaim ? (t.claimExpiresAt ?? null) : null,
      claimExpired: hasText(t.claimedBy) && !activeClaim,
    };
  }

  function family() {
    return {
      parent: nonEmpty(t.parent) ?? null,
      parentKey: nonEmpty(parentTask?.key) ?? null,
      parentTitle: nonEmpty(parentTask?.title) ?? null,
      childKeys: children.map(c => c.key),
      childCount: activeChildren.length,
      childDoneCount: activeChildren.filter(c => c.status === 'done').length,
    };
  }
}

/** @param {Pick<WorkspaceState,"data"> & Partial<Pick<WorkspaceState,"prefs">>} state @param {WorkspaceProject} p */
export function formatProjectForApi({ data, prefs }, p, now = Date.now()) {
  const today = todayDate(now, prefs?.tz);
  const ts = tasksOfProject(data, p.id);
  const doneCount = ts.filter(t => t.status === 'done').length;
  const canceledCount = ts.filter(t => t.status === 'canceled').length;
  return {
    ...p,
    last: projectLastAt(data, p, now),
    leadName: nonEmpty(findMember(data, p.lead)?.name) ?? null,
    taskCount: ts.length,
    openCount: ts.filter(t => !isClosedStatus(t.status)).length,
    doneCount,
    canceledCount,
    docCount: rowsOf(data.docs).filter(d => d.project === p.id).length,
    overdueCount: ts.filter(t => isTaskOverdue(t, today)).length,
    progress: projectProgress(data, p.id),
  };
}

/** @param {WorkspaceTask} t */
export const completedTime = t => nonZero(t.completedAt) ?? t.updated ?? 0;

const MINUTES = new Map([
  ['m', 1],
  ['h', 60],
  ['d', 1440],
  ['w', 10080],
]);
/** @param {string|null|undefined} value */
function estimateMinutes(value) {
  const match = /^(\d+(?:\.\d+)?)(?:\s*([mhdw]))?$/i.exec(value?.trim() ?? '');
  return match ? Number(match[1]) * (MINUTES.get(match[2]?.toLowerCase() ?? '') ?? 1) : undefined;
}

/** @param {WorkspaceData} data @param {readonly WorkspaceTask[]} tasks @param {string} field @param {number|string} [direction] */
export function sortTasksBy(data, tasks, field, direction = 1) {
  const dir = direction === 'desc' || direction === -1 || direction === '-1' ? -1 : 1;
  /** @param {WorkspaceTask} t */
  const weight = t => PR[nonEmpty(t.priority) ?? 'none']?.w ?? 0;
  /** @type {Record<string,(t:WorkspaceTask)=>string|number|undefined>} */
  const sortKeys = {
    manual: t => t.order,
    title: t => t.title.toLowerCase(),
    due: t => nonEmpty(t.due),
    start: t => nonEmpty(t.start),
    priority: t => -weight(t),
    status: t => STATUSES.findIndex(x => x.id === t.status),
    assignee: t => nonEmpty(findMember(data, t.assignee)?.name),
    created: t => (t.created === undefined ? undefined : -t.created),
    updated: t => (t.updated === undefined ? undefined : -t.updated),
    completed: t => (t.status === 'done' ? -completedTime(t) : undefined),
    estimate: t => estimateMinutes(t.estimate),
    project: t => nonEmpty(findProject(data, t.project)?.name),
    key: t => t.key,
  };
  const key = (Object.hasOwn(sortKeys, field) ? sortKeys[field] : undefined) ?? (t => t.order);
  return tasks.toSorted((a, b) => {
    if (field === 'ready') {
      const pw = weight(b) - weight(a);
      if (pw !== 0) {
        return pw * dir;
      }
      const da = nonEmpty(a.due) ?? '9999-99-99';
      const db = nonEmpty(b.due) ?? '9999-99-99';
      if (da !== db) {
        return (da > db ? 1 : -1) * dir;
      }
      return ((a.order ?? 0) - (b.order ?? 0)) * dir;
    }
    const ka = key(a);
    const kb = key(b);
    if (ka === kb) {
      return 0;
    }
    if (ka === undefined || kb === undefined) {
      return ka === undefined ? 1 : -1;
    }
    return (ka > kb ? 1 : -1) * dir;
  });
}

/** @param {WorkspaceData} data @param {QueryFilters} filters @param {{now?:number|undefined,actor?:string,tz?:string}} opts */
export function queryTasks(data, filters = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const actor = opts.actor ?? data.me;
  const today = todayDate(now, opts.tz);
  const archivedRaw = typeof filters.archived === 'string' ? filters.archived.trim().toLowerCase() : filters.archived;
  const includeArchived = archivedRaw === true || ['true', '1', 'all'].includes(String(archivedRaw));
  const hasProject = Boolean(filters.project);
  const targetProject = hasProject ? requireProject(data, filters.project) : null;
  let out = data.tasks.filter(t => {
    if (!includeArchived && isArchived(t)) {
      return false;
    }
    const p = findProject(data, t.project);
    if (targetProject) {
      if (t.project !== targetProject.id) {
        return false;
      }
    } else if (!includeArchived && isArchived(p)) {
      return false;
    }
    if (!canSeeProject(data, p, actor)) {
      return false;
    }
    return true;
  });

  filterAttributes();
  filterParent();
  const readyFlag = ['1', 'true', 'yes'].includes(String(filters.ready).trim().toLowerCase());
  filterClaims();
  filterDatesAndSearch();

  out = sortTasksBy(data, out, nonEmpty(filters.sort) ?? (readyFlag ? 'ready' : 'manual'), filters.dir);

  if (filters.limit !== null && filters.limit !== undefined && filters.limit !== '') {
    const lim = Math.max(1, nonZero(Number(filters.limit)) ?? 50);
    out = out.slice(0, lim);
  }
  return out;
  function filterDatesAndSearch() {
    if (hasText(filters.due)) {
      const v = filters.due.trim().toLowerCase();
      out = out.filter(t => {
        if (v === 'nodate' || v === 'none') {
          return !hasText(t.due);
        }
        if (!hasText(t.due)) {
          return false;
        }
        const n = diffD(parse(t.due) ?? 0, today);
        if (v === 'overdue') {
          return isTaskOverdue(t, today);
        }
        if (v === 'today') {
          return !isClosedStatus(t.status) && n === 0;
        }
        if (v === 'week') {
          return !isClosedStatus(t.status) && n >= 0 && n <= 7;
        }
        if (v === 'later') {
          return !isClosedStatus(t.status) && n > 7;
        }
        if (isIsoDate(filters.due?.trim().toLowerCase())) {
          return t.due === v;
        }
        return false;
      });
    }
    const search = searchMatcher(filters.q);
    if (search) {
      out = out.filter(search.task);
    }
  }

  function filterClaims() {
    if (readyFlag) {
      const tasks = indexById(data.tasks);
      out = out.filter(t => readyToClaim(t, findProject(data, t.project), now) && openDepsOfTask(data, t, tasks).length === 0);
    }
    if (filters.claimed !== undefined && filters.claimed !== '') {
      const raw = String(filters.claimed).trim();
      const lower = raw.toLowerCase();
      if (['none', 'null', 'false', '0', 'unclaimed'].includes(lower)) {
        out = out.filter(t => !isClaimActive(t, now));
      } else if (['true', '1', 'any', 'claimed'].includes(lower)) {
        out = out.filter(t => isClaimActive(t, now));
      } else {
        out = out.filter(t => isClaimActive(t, now) && (t.claimedBy ?? '').toLowerCase().includes(lower));
      }
    }
  }

  function filterParent() {
    if (filters.parent !== undefined && filters.parent !== '') {
      const raw = filters.parent.trim();
      if (['none', 'null', 'root', 'top'].includes(raw.toLowerCase())) {
        out = out.filter(t => !hasText(t.parent));
      } else {
        const pid = requireTask(data, raw).id;
        out = out.filter(t => t.parent === pid);
      }
    }
  }

  function filterAttributes() {
    if (hasText(filters.status)) {
      const vals = filters.status
        .split(',')
        .map(s => {
          const v = s.trim().toLowerCase();
          return v === 'cancelled' ? 'canceled' : v;
        })
        .filter(item => item !== '');
      out = out.filter(t => vals.some(v => (v === 'open' ? !isClosedStatus(t.status) : t.status === v)));
    }
    if (hasText(filters.priority)) {
      const vals = new Set(
        filters.priority
          .split(',')
          .map(s => s.trim().toLowerCase())
          .filter(item => item !== ''),
      );
      out = out.filter(t => vals.has(t.priority ?? ''));
    }
    if (hasText(filters.assignee)) {
      const raw = filters.assignee.trim();
      if (raw === 'none' || raw === 'unassigned') {
        out = out.filter(t => !hasText(t.assignee));
      } else {
        const mid = resolveMember(data, raw);
        out = out.filter(t => t.assignee === mid);
      }
    }
    if (hasText(filters.label)) {
      const vals = filters.label
        .split(',')
        .map(s => s.trim())
        .filter(item => item !== '')
        .map(s => nonEmpty(resolveLabel(data, s)?.id) ?? s.toLowerCase());
      out = out.filter(t => vals.some(v => rowsOf(t.labels).includes(v)));
    }
  }
}

// Search the original fields before any one-line display formatting. Ranges are in the original text.
/** @param {unknown} query */
export function searchMatcher(query) {
  const needle = String(query).trim().toLowerCase();
  if (query === null || query === undefined || needle === '') {
    return null;
  }

  const tokens = needle.split(/\s+/);
  /** @typedef {readonly [string|undefined, (string|undefined)?, (string|undefined)?]} Field */
  /** @param {readonly Field[]} fields */
  function matchFields(fields) {
    const missing = new Set(tokens);
    let first = null;
    for (const [value, field, ref] of fields) {
      if (!hasText(value)) {
        continue;
      }
      const lower = value.toLowerCase();
      /** @param {number} start @param {number} length */
      const hit = (start, length) => {
        const [from, to] = lower.length === value.length ? [start, start + length] : originalRange(value, start, length);
        return { value, from, to, field, ref };
      };
      const index = lower.indexOf(needle);
      if (index >= 0) {
        return hit(index, needle.length);
      }
      if (tokens.length > 1) {
        for (const token of missing) {
          const at = lower.indexOf(token);
          if (at >= 0) {
            missing.delete(token);
            first ??= hit(at, token.length);
          }
        }
      }
    }
    return missing.size === 0 ? first : null;
  }
  /** @param {string|undefined} value @param {string} [field] @param {string} [ref] */
  function text(value, field, ref) {
    return matchFields([[value, field, ref]]);
  }
  /** @param {WorkspaceTask} t */
  function task(t) {
    /** @type {Field[]} */
    const fields = [
      [t.key, 'key'],
      [t.title, 'title'],
      [stripHtml(t.desc), 'description'],
    ];
    for (const pr of t.prs || []) {
      const ref = `${pr.repo}#${pr.number}`;
      fields.push([ref, 'reference'], [pr.title, 'prTitle', ref], [pr.headRef, 'headRef', ref]);
    }
    return matchFields(fields);
  }

  return { text, task, matchFields };
}

// Lowercasing can expand a character (İ → i plus combining dot). Recover both original boundaries.
/** @param {string} text @param {number} index @param {number} length @returns {[number,number]} */
function originalRange(text, index, length) {
  let from = 0;
  let to = 0;
  let folded = 0;
  for (const char of text) {
    folded += char.toLowerCase().length;
    to += char.length;
    if (folded <= index) {
      from = to;
    }
    if (folded >= index + length) {
      break;
    }
  }
  return [from, to];
}

/** @param {WorkspaceData} data @param {unknown} query @param {{actor?:string,limit?:number|null}} opts */
export function searchWorkspace(data, query, opts = {}) {
  const actor = opts.actor ?? data.me;
  const search = searchMatcher(query);
  if (!search) {
    return { tasks: [], projects: [], people: [], files: [], docs: [], comments: [] };
  }
  const has = search.text;
  /** @template Row @param {Row[]} rows @param {(row:Row)=>unknown} predicate @returns {Row[]} */
  function matches(rows, predicate, defaultLimit = Infinity) {
    const limit = opts.limit === null ? Infinity : (opts.limit ?? defaultLimit);
    const found = [];
    for (const row of rowsOf(rows)) {
      if (found.length >= limit) {
        break;
      }
      const matched = Boolean(predicate(row));
      if (matched) {
        found.push(row);
      }
    }
    return found;
  }
  /** @param {string|null|undefined} pid */
  const canSeeActiveProject = pid => {
    const p = findProject(data, pid);
    return p !== null && !isArchived(p) && canSeeProject(data, p, actor);
  };
  return {
    tasks: matches(allTasksOf(data, actor), search.task, 30),
    projects: matches(visibleProjectsOf(data, actor), p => search.matchFields([[p.name], [p.key], [p.desc]])),
    people: matches(data.members, m => search.matchFields([[m.name], [m.email], [m.title]])),
    files: matches(data.files, f => has(f.name) && canSeeActiveProject(f.project)),
    docs: matches(data.docs, doc => search.matchFields([[doc.title], [doc.slug], [doc.body]]) && canSeeActiveProject(doc.project)),
    comments: matches(data.comments, c => {
      if (!has(c.text)) {
        return false;
      }
      const t = findTask(data, c.task);
      return t !== null && !isArchived(t) && canSeeActiveProject(t.project);
    }),
  };
}
