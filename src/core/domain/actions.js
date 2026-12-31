import { isClosedStatus } from '../constants.js';
import { formatDateWith, todayDate, uid } from '../dates.js';
import {
  DomainError,
  DEFAULT_CLAIM_TTL_MS,
  UNSAFE_OBJECT_IDS,
  notificationPreferences,
  hasText,
  hasNumber,
  nonEmpty,
  optionalString,
  optionalBoolean,
  validateNewRecordId,
  rowsOf,
} from './base.js';
import { findMember, findProject, openDepsOfTask, isClaimActive, requireTask, resolveMember, validMemberId, requireSubtask } from './lookups.js';
import { validateStatus, validateOptionalDate, normalizeAgentName, releasesClaim, assertClaimNotArchived, clearClaim, setClaim } from './validation.js';
import { mentionsWorkspaceOwner, pushNotif, touchTask, logActivity } from './activity.js';
import { attachMentionedPullRequests } from './links.js';
import { normalizeSubtaskInput, createTask } from './tasks.js';
import { applyTaskPatch } from './edit-task.js';
import { queryTasks } from './query.js';
/** @import { Subtask, WorkspaceTask, WorkspaceComment, WorkspaceData, TaskRef, SubtaskInput, MutationOptions, QueryFilters } from '../../../types/fork-domain.js' */

/** @param {WorkspaceData} data @param {TaskRef} taskOrRef @param {MutationOptions} opts */
export function claimTask(data, taskOrRef, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const agent = normalizeAgentName(opts.agent);
  if (!hasText(agent)) {
    throw new DomainError('Agent identifier is required to claim a task');
  }
  const ttlMs = claimDuration();
  function claimDuration() {
    const duration = opts.ttlMs ?? DEFAULT_CLAIM_TTL_MS;
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(now + duration)) {
      throw new DomainError('ttlMs must be a positive number of milliseconds');
    }
    return duration;
  }
  const t = requireTask(data, taskOrRef);
  assertClaimable();
  const { prevClaim, sessionId, sameClaim } = claimIdentity();
  const patchRes = applyClaimChanges();
  const hasExplicitTtl = opts.ttlMs !== undefined && opts.ttlMs !== null;
  if (sameClaim && !patchRes.changed && hasNumber(t.claimExpiresAt) && !hasExplicitTtl) {
    return t;
  }
  setClaim(t, agent, now, sessionId, now + ttlMs);
  touchTask(data, t, now);
  if (prevClaim !== agent) {
    logActivity(data, hasText(prevClaim) ? 'reclaimed' : 'claimed', t, hasText(prevClaim) ? `from ${prevClaim}` : `(${agent})`, { by, agent, now });
  }
  return t;
  function applyClaimChanges() {
    /** @type {Partial<WorkspaceTask>} */
    const patch = {};
    if (opts.status !== undefined) {
      patch.status = opts.status;
    } else if (t.status === 'backlog' || t.status === 'todo' || (isClosedStatus(t.status) && opts.force === true)) {
      patch.status = 'progress';
    }
    const autoAssigned = opts.assignee === undefined && !hasText(t.assignee);
    if (opts.assignee !== undefined) {
      patch.assignee = opts.assignee;
    } else if (!hasText(t.assignee)) {
      patch.assignee = nonEmpty(validMemberId(data, by)) ?? data.me;
    }
    const nextPatchRes = Object.keys(patch).length > 0 ? applyTaskPatch(data, t, patch, { by, agent, now, skipAssignNotif: autoAssigned }) : { changed: false };

    return nextPatchRes;
  }

  function claimIdentity() {
    const rawSessionId = optionalString(opts.sessionId, 'sessionId must be a string');
    const nextPrevClaim = isClaimActive(t, now) ? t.claimedBy : null;
    const nextSessionId =
      opts.sessionId === undefined && nextPrevClaim === agent ? (t.claimedSessionId ?? null) : (nonEmpty((rawSessionId ?? '').trim()) ?? null);
    if (hasText(nextPrevClaim) && nextPrevClaim !== agent && !upgradesLegacyClaim(nextPrevClaim, nextSessionId) && opts.force !== true) {
      throw new DomainError(`Task ${t.key} is already claimed by ${nextPrevClaim}`, 409);
    }
    const nextSameClaim = nextPrevClaim === agent && nextSessionId === (t.claimedSessionId ?? null) && opts.force !== true;

    return { prevClaim: nextPrevClaim, sessionId: nextSessionId, sameClaim: nextSameClaim };
  }

  /** @param {string} previous @param {string | null} id */
  function upgradesLegacyClaim(previous, id) {
    return hasText(id) && t.claimedSessionId === id && previous === `pi:${id.slice(0, 8)}` && agent === `${previous}-${id.slice(-8)}`;
  }

  function assertClaimable() {
    assertClaimNotArchived(t.key, t.archived, findProject(data, t.project));
    if (opts.status !== undefined && releasesClaim(validateStatus(opts.status))) {
      throw new DomainError('Cannot claim a task into review or a closed status');
    }
    if (t.status === 'review' && opts.status === undefined) {
      throw new DomainError(`Cannot claim task ${t.key} in review without changing its status`, 409);
    }
    if (isClosedStatus(t.status) && opts.force !== true) {
      throw new DomainError(`Cannot claim closed task ${t.key} (${t.status})`, 409);
    }
    const openDeps = openDepsOfTask(data, t);
    if (openDeps.length > 0 && opts.force !== true) {
      throw new DomainError(`Task ${t.key} is blocked by ${openDeps.map(d => d.key).join(', ')}; pass --force to claim anyway`, 409);
    }
  }
}

/** @param {WorkspaceData} data @param {TaskRef} taskOrRef @param {MutationOptions} opts */
export function releaseTask(data, taskOrRef, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const agent = normalizeAgentName(opts.agent);
  const t = requireTask(data, taskOrRef);
  const prevClaim = nonEmpty(t.claimedBy) ?? null;
  if (opts.status !== undefined) {
    applyTaskPatch(data, t, { status: opts.status }, { by, agent, now });
  }
  clearClaim(t);
  if (hasText(prevClaim)) {
    logActivity(data, 'released', t, `(${prevClaim})`, { by, agent, now });
  }
  return t;
}

/** @param {WorkspaceData} data @param {QueryFilters} filters @param {MutationOptions} opts */
export function claimNextReadyTask(data, filters = {}, opts = {}) {
  const ready = queryTasks(data, { ...filters, ready: true }, { now: opts.now, actor: opts.by ?? data.me });
  if (!ready[0]) {
    return null;
  }
  return claimTask(data, ready[0], opts);
}

/* ---------- subtasks ---------- */
/** @param {WorkspaceData} data @param {TaskRef} taskOrRef @param {SubtaskInput} fields @param {MutationOptions} opts */
export function addSubtask(data, taskOrRef, fields, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const agent = normalizeAgentName(opts.agent);
  const t = requireTask(data, taskOrRef);
  const sub = normalizeSubtaskInput(data, fields);
  validateNewRecordId(sub.id, t.subtasks, 'Subtask');
  t.subtasks = rowsOf(t.subtasks);
  t.subtasks.push(sub);
  logActivity(data, 'added subtask to', t, `“${sub.title}”`, { by, agent, now });
  return sub;
}

/** @param {WorkspaceData} data @param {TaskRef} taskOrRef @param {Subtask|string} subRef @param {Partial<Subtask>} patch @param {MutationOptions} opts */
export function updateSubtask(data, taskOrRef, subRef, patch = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const agent = normalizeAgentName(opts.agent);
  const fmt = opts.fmtDate || (s => formatDateWith(s, 'MMM d', false, todayDate(now, opts.tz)));
  const t = requireTask(data, taskOrRef);
  const s = requireSubtask(t, subRef);
  const assignee = patch.assignee === undefined ? undefined : resolveMember(data, patch.assignee);
  const due = patch.due === undefined ? undefined : validateOptionalDate(patch.due, 'due');
  updateSubtaskStatus();
  updateSubtaskSchedule();
  if (patch.note !== undefined) {
    s.note = optionalString(patch.note, 'Subtask note must be a string') ?? '';
    touchTask(data, t, now);
  }
  return s;
  function updateSubtaskSchedule() {
    if (assignee !== undefined && assignee !== (nonEmpty(s.assignee) ?? null)) {
      s.assignee = assignee;
      logActivity(data, 'assigned a subtask on', t, hasText(assignee) ? `to ${String(findMember(data, assignee)?.name)}` : '(unassigned)', { by, agent, now });
    }
    if (due !== undefined && due !== (nonEmpty(s.due) ?? null)) {
      s.due = due;
      logActivity(data, 'set a subtask due date on', t, hasText(due) ? fmt(due) : '(cleared)', { by, agent, now });
    }
  }

  function updateSubtaskStatus() {
    if (patch.title !== undefined) {
      if (typeof patch.title !== 'string') {
        throw new DomainError('Subtask title must be a string', 400);
      }
      const v = patch.title.trim();
      if (v === '') {
        throw new DomainError('Subtask title cannot be empty');
      }
      if (v !== s.title) {
        s.title = v;
        touchTask(data, t, now);
      }
    }
    const done = optionalBoolean(patch.done, 'done');
    if (done !== undefined && done !== s.done) {
      s.done = done;
      logActivity(data, done ? 'completed subtask on' : 'reopened subtask on', t, `“${s.title}”`, { by, agent, now });
    }
  }
}

/** @param {WorkspaceData} data @param {TaskRef} taskOrRef @param {Subtask|string} subRef @param {MutationOptions} opts */
export function removeSubtask(data, taskOrRef, subRef, opts = {}) {
  const now = opts.now ?? Date.now();
  const t = requireTask(data, taskOrRef);
  const s = requireSubtask(t, subRef);
  t.subtasks = t.subtasks.filter(x => x.id !== s.id);
  touchTask(data, t, now);
  return s;
}

/** @param {WorkspaceData} data @param {TaskRef} taskOrRef @param {Subtask|string} subRef @param {MutationOptions} opts */
export function promoteSubtask(data, taskOrRef, subRef, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const agent = normalizeAgentName(opts.agent);
  const t = requireTask(data, taskOrRef);
  const s = requireSubtask(t, subRef);
  const promoted = createTask(
    data,
    {
      title: s.title,
      project: t.project,
      parent: t.id,
      status: s.done ? 'done' : 'todo',
      assignee: validMemberId(data, nonEmpty(s.assignee) ?? t.assignee),
      priority: t.priority,
      due: nonEmpty(s.due) ?? null,
      labels: [...t.labels],
      descMarkdown: s.note ?? '',
    },
    { by, agent, now },
  );
  t.subtasks = t.subtasks.filter(x => x.id !== s.id);
  logActivity(data, 'converted a subtask of', t, `into ${promoted.key}`, { by, agent, now });
  return promoted;
}

/* ---------- comments ---------- */
/** @param {unknown} raw */
function commentText(raw) {
  const text = String(raw).trim();
  if (raw === undefined || raw === null || text === '') {
    throw new DomainError('Comment text cannot be empty');
  }
  return text;
}

/** @param {WorkspaceData} data @param {TaskRef} taskOrRef @param {unknown} text @param {MutationOptions} opts @returns {WorkspaceComment} */
export function addComment(data, taskOrRef, text, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by !== undefined ? (nonEmpty(resolveMember(data, opts.by)) ?? data.me) : data.me;
  const agent = normalizeAgentName(opts.agent);
  const t = requireTask(data, taskOrRef);
  const txt = commentText(text);
  const needsOwner = Boolean(opts.needsOwner);
  const c = {
    id: uid('c'),
    task: t.id,
    by,
    ...(hasText(agent) ? { agent } : {}),
    ...(needsOwner ? { needsOwner: true } : {}),
    at: now,
    text: txt,
    re: {},
  };
  data.comments = rowsOf(data.comments);
  data.comments.push(c);
  attachMentionedPullRequests(t, txt);
  logActivity(data, 'commented on', t, '', { by, agent, now });
  notifyComment();
  return c;
  function notifyComment() {
    const isExternal = Boolean(agent) || by !== data.me;
    if (opts.skipNotif !== true) {
      if (needsOwner) {
        pushNotif(data, { type: 'blocker', by, task: t, text: 'needs your input on', snippet: txt }, { now, agent });
      } else if (isExternal && mentionsWorkspaceOwner(data, txt)) {
        if (notificationPreferences(data).push_mention !== false) {
          pushNotif(data, { type: 'mention', by, task: t, text: 'mentioned you in', snippet: txt }, { now, agent });
        }
      } else if (isExternal && notificationPreferences(data).push_comment !== false && (Boolean(agent) || t.assignee === data.me)) {
        pushNotif(data, { type: 'comment', by, task: t, text: 'commented on', snippet: txt }, { now, agent });
      }
    }
  }
}

/** @param {WorkspaceData} data @param {TaskRef} taskOrRef @param {string} commentId @param {{text?:string,needsOwner?:boolean}} patch @param {MutationOptions} opts */
export function updateComment(data, taskOrRef, commentId, patch = {}, opts = {}) {
  const t = requireTask(data, taskOrRef);
  const existing = data.comments.find(comment => comment.id === commentId && comment.task === t.id);
  if (!existing) {
    throw new DomainError(`Comment not found: ${commentId}`, 404);
  }
  const c = existing;
  const text = patch.text !== undefined ? commentText(patch.text) : c.text;
  const needsOwner = patch.needsOwner !== undefined ? patch.needsOwner : Boolean(c.needsOwner);
  if (text === c.text && needsOwner === Boolean(c.needsOwner)) {
    return c;
  }
  const now = opts.now ?? Date.now();
  const by = opts.by !== undefined ? (nonEmpty(resolveMember(data, opts.by)) ?? data.me) : data.me;
  const agent = normalizeAgentName(opts.agent);
  const { newMention, newBlocker } = notificationChanges();
  c.text = text;
  c.needsOwner = needsOwner;
  c.editedAt = now;
  attachMentionedPullRequests(t, text);
  logActivity(data, 'edited a comment on', t, '', { by, agent, now });
  notifyEdit();
  return c;
  function notifyEdit() {
    if (opts.skipNotif !== true && (newBlocker || newMention)) {
      const type = newBlocker ? 'blocker' : 'mention';
      pushNotif(data, { type, by, task: t, text: newBlocker ? 'needs your input on' : 'mentioned you in', snippet: text }, { now, agent });
    }
  }

  function notificationChanges() {
    const nextNewBlocker = needsOwner && c.needsOwner !== true;
    const nextNewMention =
      !needsOwner &&
      (hasText(agent) || by !== data.me) &&
      notificationPreferences(data).push_mention !== false &&
      !mentionsWorkspaceOwner(data, c.text) &&
      mentionsWorkspaceOwner(data, text);

    return { newMention: nextNewMention, newBlocker: nextNewBlocker };
  }
}

/** @param {WorkspaceData} data @param {string} commentId */
export function deleteComment(data, commentId) {
  const c = data.comments.find(x => x.id === commentId);
  if (!c) {
    throw new DomainError(`Comment not found: ${commentId}`, 404);
  }
  data.comments = data.comments.filter(x => x.id !== commentId);
  return c;
}

/** @param {WorkspaceData} data @param {string} commentId @param {string} emoji */
export function toggleReaction(data, commentId, emoji, actor = data.me) {
  if (typeof emoji !== 'string' || emoji === '' || UNSAFE_OBJECT_IDS.has(emoji)) {
    throw new DomainError('Invalid reaction emoji', 400);
  }
  const c = data.comments.find(x => x.id === commentId);
  if (!c) {
    throw new DomainError(`Comment not found: ${commentId}`, 404);
  }
  c.re = c.re || {};
  const list = Object.hasOwn(c.re, emoji) && Array.isArray(c.re[emoji]) ? c.re[emoji] : [];
  c.re[emoji] = list.includes(actor) ? list.filter(x => x !== actor) : [...list, actor];
  return c;
}

/* ---------- queries & search ---------- */
