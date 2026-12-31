import { isClosedStatus } from '../constants.js';
import { uid } from '../dates.js';
import { stripHtml } from '../markdown/plain-text.js';
import { markdownToHtml } from '../markdown/to-html.js';
import {
  DomainError,
  isPlainObject,
  notificationPreferences,
  nonZero,
  nonEmpty,
  hasText,
  rowsOf,
  optionalBoolean,
  optionalString,
  validateNewRecordId,
} from './base.js';
import { visibleProjectsOf, requireProject, resolveTask, requireTask, resolveMember, validMemberId } from './lookups.js';
import {
  validateStatus,
  validatePriority,
  validateLabels,
  validateOptionalDate,
  validateRecur,
  resolveDepIds,
  activeProjectDeps,
  assertAcyclicDeps,
  resolveParentId,
  activeProjectParent,
  resolveDescInput,
  taskDescription,
  discoveredFromId,
  resolveTaskReceipt,
  normalizeAgentName,
  releasesClaim,
  setClaim,
} from './validation.js';
import { mentionsWorkspaceOwner, pushNotif, logActivity } from './activity.js';
import { normalizeTaskPrLinks, attachMentionedPullRequests } from './links.js';
/** @import { WorkspaceProject, Subtask, TaskPrLink, WorkspaceTask, WorkspaceData, TaskRef, SubtaskInput, MutationOptions, TaskInput } from '../../../types/fork-domain.js' */

/* ---------- tasks ---------- */
/** @param {WorkspaceData} data @param {WorkspaceProject} project */
export function nextTaskKey(data, project) {
  const prefix = project.key + '-';
  let maxSeq = nonZero(project.seq) ?? 200;
  for (const t of data.tasks) {
    if (t.project === project.id && typeof t.key === 'string' && t.key.startsWith(prefix)) {
      const n = Number(t.key.slice(prefix.length));
      if (Number.isInteger(n) && n > maxSeq) {
        maxSeq = n;
      }
    }
  }
  project.seq = maxSeq + 1;
  return prefix + String(project.seq);
}

/** @param {unknown} raw @returns {string} */
function coerceTitle(raw) {
  const text = String(raw).trim();
  return raw === null || raw === undefined ? '' : text;
}

/** @param {WorkspaceData} data @param {SubtaskInput|null|undefined} raw @returns {Subtask} */
export function normalizeSubtaskInput(data, raw) {
  if (typeof raw === 'string') {
    const title = raw.trim();
    if (title === '') {
      throw new DomainError('Subtask title cannot be empty');
    }
    return { id: uid('s'), title, done: false };
  }
  const title = coerceTitle(raw?.title);
  if (!raw || title === '') {
    throw new DomainError('Subtask title cannot be empty');
  }
  /** @type {Subtask} */
  const out = { id: nonEmpty(raw.id) ?? uid('s'), title, done: optionalBoolean(raw.done, 'done') ?? false };
  if (raw.assignee !== undefined) {
    out.assignee = resolveMember(data, raw.assignee);
  }
  if (raw.due !== undefined) {
    out.due = validateOptionalDate(raw.due, 'subtask.due');
  }
  if (raw.note !== undefined) {
    out.note = optionalString(raw.note, 'Subtask note must be a string') ?? '';
  }
  return out;
}

/** @param {WorkspaceData} data @param {SubtaskInput[]} inputs */
export function normalizeSubtasks(data, inputs) {
  /** @type {Set<string>} */
  const ids = new Set();
  return inputs.map(input => {
    const sub = normalizeSubtaskInput(data, input);
    validateNewRecordId(sub.id, ids, 'Subtask');
    ids.add(sub.id);
    return sub;
  });
}

/** @param {WorkspaceData} data @param {TaskInput} fields @param {MutationOptions} opts @returns {WorkspaceTask & {prs: TaskPrLink[]}} */
export function createTask(data, fields = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const agent = normalizeAgentName(opts.agent);
  const hasProject = Boolean(fields.project);
  const project = hasProject ? requireProject(data, fields.project) : visibleProjectsOf(data, by)[0] || rowsOf(data.projects)[0];
  if (!project) {
    throw new DomainError('No project available for new task');
  }
  const p = project;
  const { rawTitle, status, priority, assignee } = taskIdentity();
  const { due, start, labels, recur, subtasks, prs } = taskDetails();
  const { id, deps, parent, discoveredFrom } = taskLinks();
  const descMd = resolveDescInput(fields) ?? '';
  const receipt = resolveTaskReceipt(null, fields, {
    completed: status === 'done',
    comment: fields.comment ?? opts.comment,
    agent,
    sessionId: opts.sessionId,
    now,
  });
  const t = buildTask();
  initializeStatus();
  data.tasks.push(t);
  logActivity(data, 'created', t, '', { by, agent, now });
  notifyCreation();
  return t;
  function notifyCreation() {
    const isExternalCreate = Boolean(agent) || by !== data.me;
    if (opts.skipNotifs !== true) {
      if (opts.needsOwner === true) {
        pushNotif(data, { type: 'blocker', by, task: t, text: 'needs your input on', snippet: nonEmpty(stripHtml(t.desc)) ?? t.title }, { now, agent });
      } else if (isExternalCreate && !isClosedStatus(status)) {
        if (notificationPreferences(data).push_mention !== false && descMd !== '' && mentionsWorkspaceOwner(data, descMd)) {
          pushNotif(data, { type: 'mention', by, task: t, text: 'mentioned you in', snippet: nonEmpty(stripHtml(t.desc)) ?? t.title }, { now, agent });
        } else if (
          hasText(assignee) &&
          assignee === data.me &&
          notificationPreferences(data).assign_self !== false &&
          notificationPreferences(data).push_assign !== false
        ) {
          pushNotif(data, { type: 'assign', by, task: t, text: 'assigned you', snippet: '' }, { now, agent });
        }
      }
    }
  }

  function initializeStatus() {
    if (status === 'done') {
      t.completedAt = fields.completedAt ?? now;
    }
    if (fields.completedAt === null) {
      t.completedAt = null;
    }
    if (status === 'canceled') {
      t.canceledAt = fields.canceledAt ?? now;
    }
    if (fields.canceledAt === null) {
      t.canceledAt = null;
    }
    const initClaim = normalizeAgentName(fields.claimedBy);
    if (hasText(initClaim) && !releasesClaim(status)) {
      setClaim(t, initClaim, fields.claimedAt ?? now, fields.claimedSessionId, fields.claimExpiresAt ?? undefined);
    }
    attachMentionedPullRequests(t, descMd);
    attachMentionedPullRequests(t, fields.comment ?? opts.comment);
  }

  function buildTask() {
    const maxO = Math.max(0, ...data.tasks.map(task => task.order ?? 0));
    /** @type {WorkspaceTask & {prs: TaskPrLink[]}} */
    const nextT = {
      id,
      key: nonEmpty(fields.key) ?? nextTaskKey(data, p),
      project: p.id,
      parent,
      title: rawTitle,
      status,
      assignee,
      priority,
      due,
      start,
      labels,
      subtasks,
      prs,
      attachments: Array.isArray(fields.attachments) ? fields.attachments : [],
      deps,
      descMd,
      desc: markdownToHtml(descMd),
      ...(fields.discoveredFrom !== undefined ? { discoveredFrom } : {}),
      ...(receipt !== undefined ? { receipt } : {}),
      estimate: fields.estimate !== null && fields.estimate !== undefined && fields.estimate !== '' ? String(fields.estimate) : null,
      created: fields.created ?? now,
      updated: fields.updated ?? now,
      order: fields.order ?? maxO + 1,
      fav: Boolean(fields.fav),
      recur,
    };

    return nextT;
  }

  function taskLinks() {
    const nextId = validateNewRecordId(nonEmpty(fields.id), data.tasks, 'Task') ?? uid('t');
    const candidate = { id: nextId, key: fields.key ?? nextId, project: p.id };
    const nextDeps = fields.deps !== undefined ? resolveDepIds(data, p.id, fields.deps, candidate) : [];
    if (nextDeps.length > 0) {
      assertAcyclicDeps(data, { ...candidate, deps: nextDeps });
    }
    const nextParent = fields.parent !== undefined ? resolveParentId(data, p.id, fields.id, fields.parent) : null;
    const nextDiscoveredFrom = discoveredFromId(data, fields.discoveredFrom);

    return { id: nextId, deps: nextDeps, parent: nextParent, discoveredFrom: nextDiscoveredFrom };
  }

  function taskDetails() {
    const nextDue = validateOptionalDate(fields.due, 'due');
    let nextStart = validateOptionalDate(fields.start, 'start');
    if (hasText(nextStart) && hasText(nextDue) && nextStart > nextDue) {
      nextStart = nextDue;
    }
    const nextLabels = fields.labels ? validateLabels(data, fields.labels) : [];
    const nextRecur = validateRecur(fields.recur);
    const nextSubtasks = normalizeSubtasks(data, rowsOf(fields.subtasks));
    const nextPrs = normalizeTaskPrLinks(fields.prs);

    return { due: nextDue, start: nextStart, labels: nextLabels, recur: nextRecur, subtasks: nextSubtasks, prs: nextPrs };
  }

  function taskIdentity() {
    const nextRawTitle = fields.title === undefined && opts.allowUntitled === true ? 'Untitled' : coerceTitle(fields.title);
    if (nextRawTitle === '') {
      throw new DomainError('Task title is required');
    }
    const nextStatus = validateStatus(fields.status ?? 'todo');
    const nextPriority = validatePriority(fields.priority ?? 'none');
    const nextAssignee = fields.assignee !== undefined ? resolveMember(data, fields.assignee) : null;

    return { rawTitle: nextRawTitle, status: nextStatus, priority: nextPriority, assignee: nextAssignee };
  }
}

/** @param {WorkspaceData} data @param {TaskRef} taskOrRef @param {MutationOptions} opts */
export function duplicateTask(data, taskOrRef, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const agent = normalizeAgentName(opts.agent);
  const src = requireTask(data, taskOrRef);
  const targetProject = requireProject(data, opts.project ?? src.project);
  const status = opts.status ?? src.status;
  function copyParent() {
    if (opts.parent !== undefined) {
      return opts.parent;
    }
    return targetProject.id === src.project ? activeProjectParent(data, targetProject.id, src.parent, null) : null;
  }
  const sourceAttachments = rowsOf(src.attachments);
  const sourceFiles = new Map(rowsOf(data.files).map(f => [f.id, f]));
  const clonedAttachments = Array.from(sourceAttachments, a => ({
    ...structuredClone(a),
    id: uid('f'),
    by,
    ...(hasText(agent) ? { agent } : {}),
    at: now,
  }));
  const copy = createTask(
    data,
    {
      ...structuredClone(src),
      id: undefined,
      key: undefined,
      project: targetProject.id,
      title: opts.title ?? `${src.title} (copy)`,
      status,
      assignee: opts.assignee !== undefined ? opts.assignee : validMemberId(data, src.assignee),
      subtasks: Array.from(rowsOf(src.subtasks), s => ({
        ...structuredClone(s),
        id: uid('s'),
        assignee: validMemberId(data, s.assignee),
      })),
      attachments: clonedAttachments,
      prs: [],
      receipt: undefined,
      discoveredFrom: undefined,
      descMd: taskDescription(src),
      deps: opts.deps !== undefined ? opts.deps : activeProjectDeps(data, targetProject.id, src.deps, src.id),
      parent: copyParent(),
      created: now,
      updated: now,
      fav: false,
      claimedBy: null,
      claimedAt: null,
      completedAt: status === 'done' ? now : null,
      canceledAt: status === 'canceled' ? now : null,
    },
    { by, agent, now },
  );
  finishCopy();
  function finishCopy() {
    if (status !== 'done') {
      delete copy.completedAt;
    }
    if (status !== 'canceled') {
      delete copy.canceledAt;
    }
    if (!isClosedStatus(status)) {
      delete copy.prevStatus;
    }
    delete copy.claimedBy;
    delete copy.claimedAt;
    if (clonedAttachments.length > 0) {
      data.files = rowsOf(data.files);
      for (let i = clonedAttachments.length - 1; i >= 0; i -= 1) {
        const cloned = clonedAttachments[i];
        const sourceId = sourceAttachments[i]?.id;
        const sourceFile = sourceId !== undefined ? sourceFiles.get(sourceId) : undefined;
        if (cloned === undefined) {
          continue;
        }
        data.files.unshift({
          ...structuredClone(cloned),
          ...(sourceFile?.['file'] !== undefined ? { file: sourceFile['file'] } : {}),
          project: targetProject.id,
          task: copy.id,
        });
      }
    }
  }
  return copy;
}

/** @param {WorkspaceData} data @param {TaskRef[]} idsOrRefs */
export function deleteTasks(data, idsOrRefs) {
  const ids = idsOrRefs.map(r => nonEmpty(resolveTask(data, r)?.id) ?? (typeof r === 'string' ? r : r.id));
  const set = new Set(ids);
  const removed = data.tasks.filter(t => set.has(t.id));
  data.tasks = data.tasks.filter(t => !set.has(t.id));
  data.tasks.forEach(t => {
    const deps = rowsOf(t.deps);
    if (t.deps !== deps || deps.some(id => set.has(id))) {
      t.deps = deps.filter(d => !set.has(d));
    }
    if (hasText(t.parent) && set.has(t.parent)) {
      t.parent = null;
    }
    if (hasText(t.discoveredFrom) && set.has(t.discoveredFrom)) {
      t.discoveredFrom = null;
    }
  });
  data.comments = rowsOf(data.comments).filter(c => !set.has(c.task));
  if (rowsOf(data.files).length > 0) {
    data.files = data.files.filter(isPlainObject).filter(f => !hasText(f.task) || !set.has(f.task));
  }
  if (rowsOf(data.notifs).length > 0) {
    data.notifs = data.notifs.filter(isPlainObject).filter(n => !hasText(n.task) || !set.has(n.task));
  }
  return removed;
}
