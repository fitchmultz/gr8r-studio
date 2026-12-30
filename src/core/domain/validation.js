import { PR, ST, isClosedStatus } from '../constants.js';
import { isIsoDate } from '../dates.js';
import { htmlToMarkdown, normalizeDescriptionMarkdown } from '../markdown/to-markdown.js';
import { DomainError, RECUR_DAYS, DEFAULT_CLAIM_TTL_MS, MAX_SUMMARY_CHARS, isPlainObject, nonEmpty, hasText, rowsOf, optionalString } from './base.js';
import { isArchived, findTask, ensureLabels, resolveLabel, requireTask } from './lookups.js';
/** @import { WorkspaceProject, WorkspaceTask, WorkspaceData, TaskRef, TaskInput } from '../../../types/fork-domain.js' */

/** @param {unknown} status */
export function validateStatus(status) {
  const normalized = typeof status === 'string' && status.trim().toLowerCase() === 'cancelled' ? 'canceled' : status;
  if (typeof normalized !== 'string' || !Object.hasOwn(ST, normalized)) {
    throw new DomainError(`Invalid status "${String(status)}". Expected one of: ${Object.keys(ST).join(', ')}`);
  }
  return normalized;
}
/** @param {string|null} priority */
export function validatePriority(priority) {
  if (typeof priority !== 'string' || !Object.hasOwn(PR, priority)) {
    throw new DomainError(`Invalid priority "${String(priority)}". Expected one of: ${Object.keys(PR).join(', ')}`);
  }
  return priority;
}
/** @param {WorkspaceData} data @param {string[]} labels */
export function validateLabels(data, labels) {
  if (!Array.isArray(labels)) {
    throw new DomainError('labels must be an array');
  }
  const list = ensureLabels(data);
  /** @type {string[]} */
  const out = [];
  for (const raw of labels) {
    const found = resolveLabel(data, raw);
    if (!found) {
      throw new DomainError(`Invalid label "${raw}". Expected one of: ${list.map(l => l.id).join(', ')}`);
    }
    if (!out.includes(found.id)) {
      out.push(found.id);
    }
  }
  return out;
}
/** @param {unknown} val @param {string} field */
export function validateOptionalDate(val, field) {
  const text = String(val);
  if (val === null || val === undefined || val === '') {
    return null;
  }
  if (!isIsoDate(val)) {
    throw new DomainError(`Invalid ${field} "${text}". Expected YYYY-MM-DD`);
  }
  return val;
}
/** @param {unknown} m */
export function validateMilestone(m) {
  if (!isPlainObject(m) || typeof m['name'] !== 'string') {
    throw new DomainError('Each milestone requires name and YYYY-MM-DD date');
  }
  const name = m['name'].trim();
  const date = validateOptionalDate(m['date'], 'milestone.date');
  if (name === '' || !hasText(date)) {
    throw new DomainError('Each milestone requires name and YYYY-MM-DD date');
  }
  return { name, date };
}
/** @param {unknown} val */
export function validateRecur(val) {
  const text = String(val);
  if (val === null || val === undefined || val === '' || val === 'Does not repeat' || val === 'none') {
    return null;
  }
  if (typeof val !== 'string' || !Object.hasOwn(RECUR_DAYS, val)) {
    throw new DomainError(`Invalid recur "${text}". Expected one of: ${Object.keys(RECUR_DAYS).join(', ')}`);
  }
  return val;
}
/** @param {WorkspaceData} data @param {string} projectId @param {(TaskRef|null)[]} deps @param {Pick<WorkspaceTask,"id"|"project"|"key">} [creating] */
export function resolveDepIds(data, projectId, deps, creating) {
  if (!Array.isArray(deps)) {
    throw new DomainError('deps must be an array');
  }
  /** @type {string[]} */
  const out = [];
  for (const ref of deps) {
    const key = String(typeof ref === 'object' && ref !== null ? ref.id : ref).trim();
    const dep =
      creating && (key === creating.id || key.toUpperCase() === creating.key.toUpperCase()) ? creating : requireTask(data, ref, { includeArchived: false });
    if (projectId !== '' && dep.project !== projectId) {
      throw new DomainError(`Dependency ${dep.key} belongs to a different project`);
    }
    if (!out.includes(dep.id)) {
      out.push(dep.id);
    }
  }
  return out;
}
/** @param {WorkspaceData} data @param {string} projectId @param {string[]} deps @param {string|null|undefined} selfId @param {Map<string,WorkspaceTask>} [tasks] */
export function activeProjectDeps(data, projectId, deps = [], selfId = null, tasks) {
  /** @type {string[]} */
  const out = [];
  for (const id of deps) {
    if (hasText(selfId) && id === selfId) {
      continue;
    }
    const dep = tasks ? tasks.get(id) : findTask(data, id);
    if (dep && !isArchived(dep) && dep.project === projectId && !out.includes(dep.id)) {
      out.push(dep.id);
    }
  }
  return out;
}

// An edge creates a cycle if its dependency already reaches the dependent task.
/** @typedef {Pick<WorkspaceTask,"id"|"project"|"key"|"deps"> & {archived?:boolean|undefined}} Dependency */
/** @param {Map<string,Dependency>} tasks @param {Dependency} task @param {string} dependencyId */
function dependencyCycle(tasks, task, dependencyId) {
  const pending = [dependencyId];
  /** @type {Map<string,string|null>} */
  const from = new Map([[dependencyId, null]]);
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === undefined) {
      break;
    }
    if (id === task.id) {
      const path = [task.key];
      for (let prev = from.get(id); prev !== null && prev !== undefined; prev = from.get(prev)) {
        path.push(nonEmpty(tasks.get(prev)?.key) ?? prev);
      }
      return [task.key, ...path.reverse()];
    }
    const dep = tasks.get(id);
    if (!dep || isArchived(dep) || dep.project !== task.project) {
      continue;
    }
    for (const next of rowsOf(dep.deps)) {
      if (from.has(next)) {
        continue;
      }
      from.set(next, id);
      pending.push(next);
    }
  }
  return null;
}

/** @param {WorkspaceData} data @param {Dependency} task */
export function assertAcyclicDeps(data, task) {
  const tasks = new Map(data.tasks.map(t => [t.id, t]));
  for (const dep of task.deps) {
    const cycle = dependencyCycle(tasks, task, dep);
    if (cycle) {
      throw new DomainError(`Dependency cycle detected: ${cycle.join(' -> ')}`);
    }
  }
}

/** @param {WorkspaceTask[]} tasks @param {Map<string,Set<string>>} previousDeps */
export function dropDependencyCycles(tasks, previousDeps) {
  /** @type {Map<string,Dependency>} */
  const graph = new Map(tasks.map(({ id, key, project, archived }) => [id, { id, key, project, archived, deps: [] }]));
  // Keep existing edges ahead of edges from the incoming patch.
  for (const existing of [true, false]) {
    for (const t of tasks) {
      const node = graph.get(t.id);
      if (!node) {
        continue;
      }
      for (const dep of t.deps) {
        if (Boolean(previousDeps.get(t.id)?.has(dep)) === existing && !dependencyCycle(graph, node, dep)) {
          node.deps.push(dep);
        }
      }
    }
  }
  let changed = false;
  for (const t of tasks) {
    const accepted = new Set(graph.get(t.id)?.deps);
    if (accepted.size === t.deps.length) {
      continue;
    }
    t.deps = t.deps.filter(dep => accepted.has(dep));
    changed = true;
  }
  return changed;
}

/** @param {WorkspaceData} data @param {string|null|undefined} candidateId @param {string|null|undefined} ancestorId @param {Map<string,WorkspaceTask>} [tasks] */
export function isDescendantTask(data, candidateId, ancestorId, tasks) {
  if (!hasText(candidateId) || !hasText(ancestorId)) {
    return false;
  }
  if (candidateId === ancestorId) {
    return true;
  }
  const seen = new Set([ancestorId]);
  /** @param {string} id */
  const get = id => (tasks ? tasks.get(id) : findTask(data, id));
  let cur = get(candidateId);
  while (cur && hasText(cur.parent)) {
    if (cur.parent === ancestorId) {
      return true;
    }
    if (seen.has(cur.id)) {
      break;
    }
    seen.add(cur.id);
    cur = get(cur.parent);
  }
  return false;
}

/** @param {WorkspaceData} data @param {string} projectId @param {string|null|undefined} selfId @param {TaskRef|null|undefined} rawParent */
export function resolveParentId(data, projectId, selfId, rawParent) {
  if (rawParent === null || rawParent === undefined) {
    return null;
  }
  const s = typeof rawParent === 'string' ? rawParent.trim() : '';
  if (typeof rawParent === 'string' && (s === '' || ['none', 'null', 'clear'].includes(s.toLowerCase()))) {
    return null;
  }
  const pTask = requireTask(data, rawParent, { includeArchived: false });
  if (projectId !== '' && pTask.project !== projectId) {
    throw new DomainError(`Parent task ${pTask.key} belongs to a different project`);
  }
  if (hasText(selfId) && isDescendantTask(data, pTask.id, selfId)) {
    throw new DomainError('Cannot set parent: a task cannot be its own parent or descendant');
  }
  return pTask.id;
}

/** @param {WorkspaceData} data @param {string} projectId @param {string|null|undefined} rawParentId @param {string|null|undefined} selfId @param {Map<string,WorkspaceTask>} [tasks] */
export function activeProjectParent(data, projectId, rawParentId, selfId = null, tasks) {
  if (!hasText(rawParentId)) {
    return null;
  }
  const pTask = tasks ? tasks.get(rawParentId) : findTask(data, rawParentId);
  if (!pTask || isArchived(pTask) || (projectId !== '' && pTask.project !== projectId)) {
    return null;
  }
  if (hasText(selfId) && isDescendantTask(data, pTask.id, selfId, tasks)) {
    return null;
  }
  return pTask.id;
}

/** @param {TaskInput} fields */
export function resolveDescInput(fields) {
  if (fields.descMd !== undefined) {
    return optionalString(fields.descMd, 'descMd must be a string') ?? '';
  }
  if (fields.descHtml !== undefined) {
    return htmlToMarkdown(optionalString(fields.descHtml, 'descHtml must be a string') ?? '');
  }
  if (fields.descMarkdown !== undefined) {
    return optionalString(fields.descMarkdown, 'descMarkdown must be a string') ?? '';
  }
  if (fields.description !== undefined) {
    return normalizeDescriptionMarkdown(optionalString(fields.description, 'description must be a string') ?? '');
  }
  if (fields.desc !== undefined) {
    return normalizeDescriptionMarkdown(optionalString(fields.desc, 'desc must be a string') ?? '');
  }
  return;
}

/** @param {WorkspaceTask} task */
export const taskDescription = task => task.descMd ?? htmlToMarkdown(task.desc);
/** @param {WorkspaceData} data @param {TaskInput["discoveredFrom"]} ref */
export const discoveredFromId = (data, ref) => (ref === null || ref === undefined ? null : requireTask(data, typeof ref === 'object' ? ref.id : ref).id);
const RECEIPT_FIELDS = ['summary', 'commit', 'pr', 'verified', 'sessionId', 'agent', 'at'];
const RECEIPT_SHORTCUTS = /** @type {const} */ (['commit', 'pr', 'verified', 'sessionId']);

/** @param {Record<string,unknown>|null|undefined} previous @param {TaskInput} input @param {{completed:boolean, comment:string|undefined,agent:string|null|undefined,sessionId:string|null|undefined,now:number}} context */
export function resolveTaskReceipt(previous, input, { completed, comment, agent, sessionId, now }) {
  const rawReceipt = input.receipt;
  if (rawReceipt !== null && rawReceipt !== undefined && !isPlainObject(rawReceipt)) {
    throw new DomainError('receipt must be an object');
  }
  const commentText = optionalString(comment, 'comment must be a string') ?? '';
  const receipt = rawReceipt;
  const shortcuts = RECEIPT_SHORTCUTS.filter(key => input[key] !== undefined);
  const summary = commentText.trim().split(/\r?\n/, 1)[0]?.slice(0, MAX_SUMMARY_CHARS) ?? '';
  if (!receipt && shortcuts.length === 0 && !(completed && summary !== '')) {
    return receipt === null ? null : undefined;
  }
  /** @type {Record<string,unknown>} */
  const next = { ...(receipt !== null ? previous : null) };
  copyReceiptFields();
  function copyReceiptFields() {
    for (const key of shortcuts) {
      next[key] = input[key];
    }
    for (const key of RECEIPT_FIELDS) {
      if (receipt?.[key] !== undefined) {
        next[key] = receipt[key];
      }
    }
  }
  if (completed) {
    addCompletion();
  }
  function addCompletion() {
    next['at'] = now;
    if (receipt?.['agent'] ?? agent) {
      next['agent'] = receipt?.['agent'] ?? agent;
    }
    if ((next['sessionId'] === null || next['sessionId'] === undefined) && hasText(sessionId)) {
      next['sessionId'] = sessionId;
    }
    if (receipt?.['summary'] === undefined && summary !== '') {
      next['summary'] = summary;
    }
  }
  return next;
}

/** @param {unknown} raw */
export function normalizeAgentName(raw) {
  const value = String(raw);
  if (raw === null || raw === undefined) {
    return null;
  }
  const s = value.trim().replace(/\s+/g, ' ');
  if (s === '' || ['none', 'null', 'clear'].includes(s.toLowerCase())) {
    return null;
  }
  return s;
}

/** @param {string} status */
export const releasesClaim = status => status === 'review' || isClosedStatus(status);

/** @param {string} key @param {boolean|undefined} archived @param {WorkspaceProject|null} project */
export function assertClaimNotArchived(key, archived, project) {
  const taskArchived = Boolean(archived);
  if (taskArchived) {
    const also = project && isArchived(project) ? `; project ${project.key} is also archived` : '';
    throw new DomainError(`Cannot claim archived task ${key}${also}`, 409);
  }
  if (project && isArchived(project)) {
    throw new DomainError(`Cannot claim task ${key} while project ${project.key} is archived`, 409);
  }
}

/** @param {WorkspaceTask} task @param {string|null|undefined} agent @param {string|null|undefined} previousClaim */
export function clearClaim(task, agent = null, previousClaim = task.claimedBy) {
  const hadClaim =
    hasText(task.claimedBy) ||
    (task.claimedAt !== null && task.claimedAt !== undefined) ||
    (task.claimedSessionId !== null && task.claimedSessionId !== undefined) ||
    (task.claimExpiresAt !== null && task.claimExpiresAt !== undefined);
  const lastAgent = nonEmpty(previousClaim) ?? nonEmpty(agent) ?? task.lastAgent;
  const changed = hadClaim || lastAgent !== task.lastAgent;
  if (hasText(lastAgent)) {
    task.lastAgent = lastAgent;
  }
  if (hadClaim) {
    Object.assign(task, { claimedBy: null, claimedAt: null, claimedSessionId: null, claimExpiresAt: null });
  }
  return changed;
}

/** @param {WorkspaceTask} task @param {string} agent @param {number} now @param {string|null|undefined} sessionId */
export function setClaim(task, agent, now, sessionId, expiresAt = now + DEFAULT_CLAIM_TTL_MS) {
  const normalizedSessionId = optionalString(sessionId, 'sessionId must be a string');
  Object.assign(task, {
    claimedBy: agent,
    claimedAt: now,
    claimedSessionId: normalizedSessionId === undefined ? null : (nonEmpty(normalizedSessionId.trim()) ?? null),
    claimExpiresAt: expiresAt,
  });
}
