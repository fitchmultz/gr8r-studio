import { rowsOf, hasText, nonEmpty, nonZero } from './base.js';
import { PR, STATUSES, isClosedStatus } from '../constants.js';
import { diffD, isIsoDate, parse, todayDate } from '../dates.js';
import { stripHtml } from '../markdown.js';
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
      assigneeName: nonEmpty((index ? index.members.get(t.assignee ?? '') : findMember(data, t.assignee))?.name) ?? null,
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
  const readyFlag = filters.ready === true || (typeof filters.ready === 'string' && ['1', 'true', 'yes'].includes(filters.ready.trim().toLowerCase()));
  filterClaims();
  filterDatesAndSearch();

  sortResults();

  if (filters.limit !== null && filters.limit !== undefined && filters.limit !== '') {
    const lim = Math.max(1, nonZero(Number(filters.limit)) ?? 50);
    out = out.slice(0, lim);
  }
  return out;
  /** @param {WorkspaceTask} item */ function weight(item) {
    return PR[nonEmpty(item.priority) ?? 'none']?.w ?? 0;
  }
  function sortResults() {
    const sortField = nonEmpty(filters.sort) ?? (readyFlag ? 'ready' : 'manual');
    const dir = filters.dir === 'desc' || filters.dir === -1 || filters.dir === '-1' ? -1 : 1;
    /** @type {Record<string,(t:WorkspaceTask)=>string|number>} */
    const sortKeys = {
      manual: t => t.order ?? 0,
      title: t => t.title.toLowerCase(),
      due: t => nonEmpty(t.due) ?? '9999',
      start: t => nonEmpty(t.start) ?? '9999',
      priority: t => -(PR[nonEmpty(t.priority) ?? 'none']?.w ?? 0),
      status: t => STATUSES.findIndex(x => x.id === t.status),
      assignee: t => nonEmpty(findMember(data, t.assignee)?.name) ?? 'zzz',
      created: t => -Number(t.created),
      updated: t => -Number(t.updated),
      key: t => t.key,
    };
    const keyFn = sortKeys[sortField] ?? (t => t.order ?? 0);

    out = [...out].sort((a, b) => {
      if (sortField === 'ready') {
        const pw = weight(b) - weight(a);
        if (pw !== 0) {
          return pw * dir;
        }
        const da = nonEmpty(a.due) ?? '9999-99-99';
        const db = nonEmpty(b.due) ?? '9999-99-99';
        if (da !== db) {
          return (da > db ? 1 : -1) * dir;
        }
        const oa = a.order ?? 0;
        const ob = b.order ?? 0;
        return Math.sign(oa - ob) * dir;
      }
      const ka = keyFn(a);
      const kb = keyFn(b);
      if (ka > kb) {
        return dir;
      }
      return ka < kb ? -dir : 0;
    });
  }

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
        if (isIsoDate(filters.due?.trim().toLowerCase())) {
          return t.due === v;
        }
        return true;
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

  /** @param {string|undefined} value @param {string} [field] @param {string} [ref] */
  function text(value, field, ref) {
    if (!hasText(value)) {
      return null;
    }
    const lower = value.toLowerCase();
    const index = lower.indexOf(needle);
    if (index < 0) {
      return null;
    }
    const [from, to] = lower.length === value.length ? [index, index + needle.length] : originalRange(value, index, needle.length);
    return { value, from, to, field, ref };
  }

  /** @param {WorkspaceTask} t */
  function task(t) {
    const hit = text(t.key, 'key') || text(t.title, 'title') || text(stripHtml(t.desc), 'description');
    if (hit) {
      return hit;
    }
    for (const pr of t.prs || []) {
      const ref = `${pr.repo}#${pr.number}`;
      const match = text(ref, 'reference') || text(pr.title, 'prTitle', ref) || text(pr.headRef, 'headRef', ref);
      if (match) {
        return match;
      }
    }
    return null;
  }

  return { text, task };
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
  return {
    tasks: matches(allTasksOf(data, actor), search.task, 30),
    projects: matches(visibleProjectsOf(data, actor), p => has(p.name) || has(p.key) || has(p.desc)),
    people: matches(data.members, m => has(m.name) || has(m.email) || has(m.title)),
    files: matches(data.files, f => has(f.name) && canSeeProject(data, findProject(data, f.project), actor)),
    docs: matches(data.docs, doc => (has(doc.title) || has(doc.slug) || has(doc.body)) && canSeeProject(data, findProject(data, doc.project), actor)),
    comments: matches(data.comments, c => {
      if (!has(c.text)) {
        return false;
      }
      const t = findTask(data, c.task);
      return t !== null && canSeeProject(data, findProject(data, t.project), actor);
    }),
  };
}
