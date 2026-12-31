import { setImmediate } from 'node:timers/promises';
import { isClosedStatus } from '../src/core/constants.js';
import {
  addComment,
  addSubtask,
  claimNextReadyTask,
  claimTask,
  deleteComment,
  promoteSubtask,
  releaseTask,
  removeSubtask,
  updateComment,
  updateSubtask,
} from '../src/core/domain/actions.js';
import { mentionsWorkspaceOwner } from '../src/core/domain/activity.js';
import { rowsOf, DomainError, createDefaultState, isPlainObject } from '../src/core/domain/base.js';
import { applyTaskPatch } from '../src/core/domain/edit-task.js';
import { childrenOfTask, commentsOfTask, openDepsOfTask, requireProject, requireTask, resolveMember, resolveTask } from '../src/core/domain/lookups.js';
import { formatTaskForApi, indexById, queryTasks, taskFormatter } from '../src/core/domain/query.js';
import { createTask, deleteTasks } from '../src/core/domain/tasks.js';
import {
  actorOpts,
  bool,
  enrichActivity,
  enrichComment,
  filterStr,
  nullStr,
  optStr,
  parseJsonBody,
  parseTtlMs,
  positiveInt,
  readNotifPrefs,
  readTz,
  requireAttachableBlob,
} from './api-input.js';
import { IdempotencyConflictError, StaleRevisionError } from './sqlite-deltas.js';
import { isValidAttachment, isValidTaskKey } from './sync-validation.js';
import { editWorkspace } from './workspace-draft.js';

/**
 * @import { QueryFilters, WorkspaceData, WorkspaceState, WorkspaceTask } from '../types/fork-domain.js';
 * @import { ApiCtx, ApiRequest, Body } from './api-input.js';
 */

/** @param {unknown} val @returns {string[] | undefined} */
function normalizeDepList(val) {
  if (Array.isArray(val)) {
    /** @type {readonly unknown[]} */
    const items = val;
    /** @type {string[]} */
    const out = [];
    for (const item of items) {
      if (typeof item === 'string') {
        out.push(item);
      } else if (isPlainObject(item) && typeof item['id'] === 'string') {
        out.push(item['id']);
      }
    }
    return out;
  }
  return typeof val === 'string'
    ? val
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : undefined;
}

/** @param {Body} body @param {{ mode?: 'create' | 'patch' }} [opts] @returns {Body} */
function mapApiTaskInput(body, { mode = 'patch' } = {}) {
  let mapped = body;
  if (mode === 'create') {
    const extraDeps = normalizeDepList(mapped['dep']) ?? normalizeDepList(mapped['addDeps']);
    if (extraDeps !== undefined && mapped['deps'] === undefined) {
      mapped = { ...mapped, deps: extraDeps };
    } else if (typeof mapped['deps'] === 'string') {
      mapped = { ...mapped, deps: normalizeDepList(mapped['deps']) };
    }
  } else if (mapped['dep'] !== undefined && mapped['addDeps'] === undefined && mapped['deps'] === undefined) {
    const depList = normalizeDepList(mapped['dep']);
    if (depList !== undefined) {
      mapped = { ...mapped, addDeps: depList };
    }
  }
  if (mapped['desc'] !== undefined && mapped['descMarkdown'] === undefined && mapped['descHtml'] === undefined) {
    const { desc, ...rest } = mapped;
    return { ...rest, descMarkdown: desc };
  }
  return mapped;
}

/** @param {WorkspaceData} data @param {string | null} taskAssignee @param {{ by: string; agent: string | null; needsOwner: boolean; text: string }} info */
function commentWillPushNotif(data, taskAssignee, { by, agent, needsOwner, text }) {
  if (needsOwner) {
    return true;
  }
  if (!(agent !== null || by !== data.me)) {
    return false;
  }
  if (mentionsWorkspaceOwner(data, text)) {
    return readNotifPrefs(data)?.push_mention !== false;
  }
  return agent === null && readNotifPrefs(data)?.push_comment !== false && taskAssignee === data.me;
}

/** @param {WorkspaceData} data @param {WorkspaceTask} targetBefore @param {boolean} closing @param {Map<string, WorkspaceTask> | null} tasks */
const findSoleBlockedTasks = (data, targetBefore, closing, tasks) =>
  closing
    ? queryTasks(data, { status: 'open' }).filter(t => {
        const deps = openDepsOfTask(data, t, tasks ?? undefined);
        return deps.length === 1 && deps[0]?.id === targetBefore.id;
      })
    : [];

/** @param {WorkspaceData} data @param {Body} patchBody @param {WorkspaceTask} targetBefore @param {boolean} hasComment */
const resolveEffectiveAssignee = (data, patchBody, targetBefore, hasComment) =>
  !hasComment || patchBody['assignee'] === undefined
    ? (targetBefore.assignee ?? null)
    : resolveMember(data, typeof patchBody['assignee'] === 'string' ? patchBody['assignee'] : null);

/** @param {WorkspaceData} data @param {Body} body @param {WorkspaceTask} target @param {string} rawComment @param {{ by: string; agent: string | null; notifsBefore: number; trimmed: string }} info */
function addPatchComment(data, body, target, rawComment, { by, agent, notifsBefore, trimmed }) {
  const normalizedSnippet = trimmed.replace(/\s+/g, ' ').trim();
  const notifs = rowsOf(data.notifs);
  const addedNotifs = notifs.slice(0, notifs.length - notifsBefore);
  const statusFolded = addedNotifs.some(n => n.task === target.id && n.type === 'update' && n.snippet === normalizedSnippet);
  const needsOwner = bool(body['needsOwner'], 'needsOwner');
  return enrichComment(
    data,
    addComment(data, target, rawComment, {
      by,
      agent,
      needsOwner,
      skipNotif: statusFolded && !needsOwner && !mentionsWorkspaceOwner(data, rawComment),
    }),
  );
}

/** @param {WorkspaceData} data @param {Body} body @param {WorkspaceTask} targetBefore @param {boolean} hasComment @param {{ by: string; agent: string | null; trimmed: string; tz?: string | undefined }} info */
function buildPatchOpts(data, body, targetBefore, hasComment, { by, agent, trimmed, tz }) {
  const needsOwner = bool(body['needsOwner'], 'needsOwner');
  const skipNeedsOwnerNotif = bool(body['skipNeedsOwnerNotif'], 'skipNeedsOwnerNotif');
  const skipStatusNotif = bool(body['skipStatusNotif'], 'skipStatusNotif');
  const willCommentNotify =
    hasComment && commentWillPushNotif(data, resolveEffectiveAssignee(data, body, targetBefore, hasComment), { by, agent, needsOwner, text: trimmed });
  return {
    ...(tz !== undefined ? { tz } : {}),
    by,
    agent,
    needsOwner,
    sessionId: nullStr(body['sessionId']),
    skipNeedsOwnerNotif: hasComment || skipNeedsOwnerNotif,
    skipStatusNotif: hasComment ? skipStatusNotif || willCommentNotify : skipStatusNotif,
    ...(hasComment ? { comment: trimmed, snippet: trimmed } : {}),
  };
}

/** @param {ApiRequest} req @param {WorkspaceState} state @param {WorkspaceTask} targetBefore @param {Body} body */
function patchTask(req, { data, prefs }, targetBefore, body) {
  const { comment: rawComment, sessionId: reqSessionId, ...patchBody } = body;
  if (reqSessionId !== undefined && ['commit', 'pr', 'verified', 'receipt'].some(k => patchBody[k] !== undefined)) {
    patchBody['sessionId'] = reqSessionId;
  }
  const hasComment = rawComment !== undefined;
  if (hasComment && (typeof rawComment !== 'string' || rawComment.trim() === '')) {
    throw new DomainError('Comment text cannot be empty', 400);
  }
  const { by, agent } = actorOpts(data, body, req);
  const notifsBefore = rowsOf(data.notifs).length;
  const trimmed = typeof rawComment === 'string' ? rawComment.trim() : '';
  const closing = isClosedStatus(patchBody['status']) && !isClosedStatus(targetBefore.status);
  const tasks = closing ? indexById(data.tasks) : null;
  const blockedBefore = findSoleBlockedTasks(data, targetBefore, closing, tasks);
  const opts = buildPatchOpts(data, { ...body, ...patchBody }, targetBefore, hasComment, { by, agent, trimmed, tz: readTz(prefs) });
  const out = applyTaskPatch(data, targetBefore, mapApiTaskInput(patchBody), opts);
  const comment = hasComment
    ? addPatchComment(data, body, out.task, typeof rawComment === 'string' ? rawComment : '', { by, agent, notifsBefore, trimmed })
    : undefined;
  const unblocked = blockedBefore
    .filter(t => t.archived !== true && !isClosedStatus(t.status) && openDepsOfTask(data, t, tasks ?? undefined).length === 0)
    .map(({ key, title }) => ({ key, title }));
  return {
    taskId: out.task.id,
    spawnedId: out.spawned?.id,
    ...(comment ? { comment } : {}),
    ...(unblocked.length > 0 ? { unblocked } : {}),
  };
}

/** @param {WorkspaceData} data @param {ReturnType<typeof patchTask>} item @param {ReturnType<typeof taskFormatter>} [format] */
function formatTaskPatch(data, { taskId, spawnedId, ...metadata }, format = task => formatTaskForApi(data, task)) {
  return {
    task: format(requireTask(data, taskId)),
    spawned: spawnedId === undefined ? null : format(requireTask(data, spawnedId)),
    ...metadata,
  };
}

/** @param {ApiCtx} ctx @returns {void} */
function handleTasksGet(ctx) {
  const { rev, state } = ctx.readView();
  const d = state.data;
  const filters = Object.fromEntries(ctx.url.searchParams.entries());
  const rawLimit = ctx.url.searchParams.get('limit');
  const validatedLimit = rawLimit !== null && rawLimit.trim() !== '' ? positiveInt(rawLimit, 50, 'limit') : undefined;
  const projectFilter = filters['project'];
  const projects =
    projectFilter
      ?.split(',')
      .map(ref => ref.trim())
      .filter(Boolean) ?? [];
  const tz = readTz(state.prefs);
  const opts = tz !== undefined ? { tz } : {};
  let matches;
  if (projects.length > 1) {
    const ids = new Set(projects.map(ref => requireProject(d, ref).id));
    const includeArchived = ['true', '1', 'all'].includes((filters['archived'] ?? '').trim().toLowerCase());
    matches = queryTasks(d, { ...filters, project: undefined, limit: undefined, archived: true }, opts).filter(
      t => ids.has(t.project) && (includeArchived || t.archived !== true),
    );
    if (validatedLimit !== undefined) {
      matches = matches.slice(0, validatedLimit);
    }
  } else {
    matches = queryTasks(d, { ...filters, project: projects[0] ?? projectFilter, ...(validatedLimit !== undefined ? { limit: validatedLimit } : {}) }, opts);
  }
  const format = taskFormatter(d);
  const tasks = matches.map(t => {
    if (filters['view'] !== 'summary') {
      return format(t);
    }
    /** @type {Body} */
    const item = format({ ...t, desc: '', descMd: '' });
    delete item['desc'];
    delete item['descMd'];
    delete item['descMarkdown'];
    delete item['description'];
    return item;
  });
  ctx.send(200, { rev, tasks });
}

/** @param {Body} body @param {ApiCtx['hasAttachableBlob']} hasAttachableBlob @returns {Body} */
function taskCreateInput(body, hasAttachableBlob) {
  const order = body['order'];
  const key = body['key'];
  if (order !== undefined && order !== null && (typeof order !== 'number' || !Number.isFinite(order))) {
    throw new DomainError('order must be a number');
  }
  if (key !== undefined && key !== null && key !== '' && !isValidTaskKey(key)) {
    throw new DomainError('Invalid task key');
  }
  const input = mapApiTaskInput(body, { mode: 'create' });
  const attachments = input['attachments'];
  if (!Array.isArray(attachments)) {
    return input;
  }
  /** @type {readonly unknown[]} */
  const items = attachments;
  const normalized = [];
  for (const item of items) {
    if (!isValidAttachment(item)) {
      throw new DomainError('Invalid task attachment');
    }
    const id = requireAttachableBlob(item['blobId'], hasAttachableBlob);
    normalized.push(id !== null && id !== item['blobId'] ? { ...item, blobId: id } : item);
  }
  return { ...input, attachments: normalized };
}

/** @param {ApiCtx} ctx @returns {Promise<void>} */
async function handleTasksPost(ctx) {
  await ctx.replyMutate(201, (data, body) => {
    const actor = actorOpts(data, body, ctx.req);
    const batch = body['tasks'];
    if (Array.isArray(batch)) {
      if (batch.length === 0) {
        throw new DomainError('tasks array cannot be empty');
      }
      /** @type {readonly unknown[]} */
      const items = batch;
      const created = items.map((item, idx) => {
        if (!isPlainObject(item)) {
          throw new DomainError(`tasks[${idx}] must be an object`, 400);
        }
        const merged = { ...(body['project'] !== undefined && body['project'] !== '' ? { project: body['project'] } : {}), ...item };
        const needsOwnerRaw = item['needsOwner'] !== undefined ? item['needsOwner'] : body['needsOwner'];
        return createTask(data, taskCreateInput(merged, ctx.hasAttachableBlob), {
          ...actor,
          needsOwner: bool(needsOwnerRaw, 'needsOwner'),
          sessionId: nullStr(item['sessionId'] ?? body['sessionId']),
        });
      });
      return { tasks: created.map(taskFormatter(data)) };
    }
    return {
      task: formatTaskForApi(
        data,
        createTask(data, taskCreateInput(body, ctx.hasAttachableBlob), {
          ...actor,
          needsOwner: bool(body['needsOwner'], 'needsOwner'),
          sessionId: nullStr(body['sessionId']),
        }),
      ),
    };
  });
}

/** @param {ApiRequest} req @param {WorkspaceState} state @param {unknown} ref @param {Body} patch @param {Set<string>} seen @param {Set<string>} moved */
function applyBatchItem(req, state, ref, patch, seen, moved) {
  if (typeof ref !== 'string' || ref.trim() === '') {
    throw new DomainError('Task reference must be a non-empty string');
  }
  if (moved.has(ref.trim().toUpperCase()) && !resolveTask(state.data, ref)) {
    return null;
  }
  const task = requireTask(state.data, ref);
  if (seen.has(task.id)) {
    return null;
  }
  const prevKey = task.key;
  const result = patchTask(req, state, task, patch);
  if (task.key !== prevKey) {
    moved.add(prevKey.toUpperCase());
  }
  seen.add(task.id);
  return result;
}

/** @param {ApiCtx} ctx @param {unknown[]} refs @param {Body} patch @param {Set<string>} seen @param {Set<string>} moved @param {Body[]} results */
function commitBatchGroup(ctx, refs, patch, seen, moved, results) {
  /** @type {unknown} */
  let failedRef = refs[0];
  try {
    const cur = ctx.mutationBase(patch, { failedRef, results });
    if (!cur) {
      return false;
    }
    const { state, result } = editWorkspace(cur.state ?? createDefaultState(), draft =>
      refs.flatMap(ref => {
        failedRef = ref;
        const item = applyBatchItem(ctx.req, draft, ref, patch, seen, moved);
        return item ? [item] : [];
      }),
    );
    if (ctx.keyed) {
      ctx.replyCommit(state, 200, ({ rev, state: { data } }) => {
        const format = taskFormatter(data);
        return { rev, results: result.map(item => ({ rev, ...formatTaskPatch(data, item, format) })) };
      });
    } else if (result[0]) {
      const { rev, state: committed } = ctx.commitState(state);
      results.push({ rev, ...formatTaskPatch(committed.data, result[0]) });
      if (patch['ifRev'] !== undefined) {
        patch['ifRev'] = rev;
      }
    }
    return true;
  } catch (err) {
    // Only keyed batches are atomic. Preserve the completed prefix of an unkeyed batch.
    if (err instanceof IdempotencyConflictError || (ctx.keyed && err instanceof StaleRevisionError)) {
      throw err;
    }
    const known = err instanceof DomainError || err instanceof StaleRevisionError;
    if (!known) {
      console.error(err);
    }
    ctx.send(known ? err.status : 500, { error: known ? err.message : 'internal', failedRef, rev: ctx.getStore().rev, results });
    return false;
  }
}

/** @param {ApiCtx} ctx @returns {Promise<void>} */
async function handleTasksBatchPatch(ctx) {
  const { refs, patch } = parseJsonBody(await ctx.readBody());
  if (!Array.isArray(refs) || refs.length === 0) {
    throw new DomainError('refs must be a non-empty array');
  }
  if (!isPlainObject(patch)) {
    throw new DomainError('patch object is required');
  }
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Set<string>} */
  const moved = new Set();
  if (ctx.keyed) {
    commitBatchGroup(ctx, refs, patch, seen, moved, []);
    return;
  }
  /** @type {Body[]} */
  const results = [];
  for (const [index, ref] of refs.entries()) {
    if (index > 0) {
      await setImmediate();
    }
    if (ctx.res.destroyed === true || ctx.req.socket?.destroyed === true || !commitBatchGroup(ctx, [ref], patch, seen, moved, results)) {
      return;
    }
  }
  ctx.send(200, { rev: ctx.getStore().rev, results });
}

/** @param {Body} body @returns {QueryFilters} */
function claimNextFilters(body) {
  const proj = body['project'];
  if (proj !== undefined && proj !== null && proj !== '' && typeof proj !== 'string') {
    throw new DomainError(`Project not found: ${filterStr(proj) ?? ''}`, 404);
  }
  /** @type {QueryFilters} */
  const filters = {};
  for (const k of /** @type {const} */ (['project', 'parent', 'label', 'priority', 'assignee', 'status'])) {
    const v = k === 'parent' && body[k] === null ? 'null' : filterStr(body[k]);
    if (v !== undefined) {
      filters[k] = v;
    }
  }
  return filters;
}

/** @param {ApiCtx} ctx @returns {Promise<true>} */
function handleClaimNext(ctx) {
  return ctx.replyMutate(200, (data, body) => {
    const actor = actorOpts(data, body, ctx.req);
    const filters = claimNextFilters(body);
    const claimStatus = body['claimStatus'] === undefined ? undefined : (filterStr(body['claimStatus']) ?? '');
    const ttlMs = parseTtlMs(body['ttlMs']);
    const claimed = claimNextReadyTask(data, filters, {
      ...actor,
      ...(claimStatus !== undefined ? { status: claimStatus } : {}),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(body['sessionId'] !== undefined ? { sessionId: nullStr(body['sessionId']) } : {}),
    });
    return { task: claimed ? formatTaskForApi(data, claimed) : null };
  });
}

/** @param {ApiCtx} ctx @param {string} ref @returns {Promise<boolean>} */
async function handleTaskItem(ctx, ref) {
  if (ctx.method === 'GET') {
    return ctx.replyGet(({ rev, state }) => {
      const d = state.data;
      const t = requireTask(d, ref);
      const children = childrenOfTask(d, t.id);
      const format = children.length > 0 ? taskFormatter(d) : (/** @type {WorkspaceTask} */ task) => formatTaskForApi(d, task);
      const activity = rowsOf(d.activity);
      return {
        rev,
        task: format(t),
        subIssues: children.map(format),
        comments: commentsOfTask(d, t.id).map(c => enrichComment(d, c)),
        activity: activity
          .filter(a => a.task === t.id)
          .slice(0, 50)
          .map(a => enrichActivity(d, a)),
      };
    });
  }
  if (ctx.method === 'PATCH') {
    return ctx.replyMutate(200, (data, body, state) => formatTaskPatch(data, patchTask(ctx.req, state, requireTask(data, ref), body)));
  }
  if (ctx.method === 'DELETE') {
    return ctx.replyMutate(200, data => {
      const t = requireTask(data, ref);
      deleteTasks(data, [t.id]);
      return { deleted: t.id, key: t.key };
    });
  }
  return false;
}

/** @param {ApiCtx} ctx @param {string} taskRef @param {'claim' | 'release'} action @returns {Promise<true>} */
function handleTaskClaim(ctx, taskRef, action) {
  return ctx.replyMutate(200, (data, body) => {
    const actor = actorOpts(data, body, ctx.req);
    const status = optStr(body['status']);
    if (action === 'release') {
      return { task: formatTaskForApi(data, releaseTask(data, taskRef, { ...actor, ...(status !== undefined ? { status } : {}) })) };
    }
    const assignee = body['assignee'] === null ? null : optStr(body['assignee']);
    const ttlMs = parseTtlMs(body['ttlMs']);
    const t = claimTask(data, taskRef, {
      ...actor,
      force: bool(body['force'], 'force'),
      ...(status !== undefined ? { status } : {}),
      ...(assignee !== undefined ? { assignee } : {}),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(body['sessionId'] !== undefined ? { sessionId: nullStr(body['sessionId']) } : {}),
    });
    return { task: formatTaskForApi(data, t) };
  });
}

/** @param {ApiCtx} ctx @param {string} taskRef @param {string[]} segments @returns {Promise<boolean>} */
async function handleTaskSubtasks(ctx, taskRef, segments) {
  if (segments.length === 3 && ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body) => ({
      subtask: addSubtask(data, taskRef, body, actorOpts(data, body, ctx.req)),
      task: formatTaskForApi(data, requireTask(data, taskRef)),
    }));
  }
  const subRef = segments[3];
  if (segments.length === 4 && subRef !== undefined && ctx.method === 'PATCH') {
    return ctx.replyMutate(200, (data, body, state) => ({
      subtask: updateSubtask(data, taskRef, subRef, body, { tz: readTz(state.prefs), ...actorOpts(data, body, ctx.req) }),
      task: formatTaskForApi(data, requireTask(data, taskRef)),
    }));
  }
  if (segments.length === 4 && subRef !== undefined && ctx.method === 'DELETE') {
    return ctx.replyMutate(200, data => ({
      deleted: removeSubtask(data, taskRef, subRef).id,
      task: formatTaskForApi(data, requireTask(data, taskRef)),
    }));
  }
  if (segments.length === 5 && subRef !== undefined && segments[4] === 'promote' && ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body) => ({
      task: formatTaskForApi(data, promoteSubtask(data, taskRef, subRef, actorOpts(data, body, ctx.req))),
      parentTask: formatTaskForApi(data, requireTask(data, taskRef)),
    }));
  }
  return false;
}

/** @param {ApiCtx} ctx @param {string} taskRef @param {string[]} segments @returns {Promise<boolean>} */
async function handleTaskComments(ctx, taskRef, segments) {
  if (segments.length === 3 && ctx.method === 'GET') {
    return ctx.replyGet(({ rev, state }) => ({
      rev,
      comments: commentsOfTask(state.data, requireTask(state.data, taskRef).id).map(c => enrichComment(state.data, c)),
    }));
  }
  if (segments.length === 3 && ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body) => ({
      comment: enrichComment(
        data,
        addComment(data, taskRef, body['text'], { ...actorOpts(data, body, ctx.req), needsOwner: bool(body['needsOwner'], 'needsOwner') }),
      ),
      task: formatTaskForApi(data, requireTask(data, taskRef)),
    }));
  }
  const commentId = segments[3];
  if (segments.length === 4 && commentId !== undefined && ctx.method === 'PATCH') {
    return ctx.replyMutate(200, (data, body) => {
      /** @type {string | undefined} */
      let text;
      const rawText = body['text'];
      if (typeof rawText === 'string') {
        text = rawText;
      } else if (rawText === null) {
        text = '';
      } else if (rawText !== undefined) {
        throw new DomainError('Comment text must be a string', 400);
      }
      const patch = {
        ...(text !== undefined ? { text } : {}),
        ...(body['needsOwner'] !== undefined ? { needsOwner: bool(body['needsOwner'], 'needsOwner') } : {}),
      };
      return { comment: enrichComment(data, updateComment(data, taskRef, commentId, patch, actorOpts(data, body, ctx.req))) };
    });
  }
  if (segments.length === 4 && commentId !== undefined && ctx.method === 'DELETE') {
    return ctx.replyMutate(200, data => {
      const t = requireTask(data, taskRef);
      if (!commentsOfTask(data, t.id).some(c => c.id === commentId)) {
        throw new DomainError(`Comment not found on ${t.key}: ${commentId}`, 404);
      }
      deleteComment(data, commentId);
      return { deleted: commentId };
    });
  }
  return false;
}

/** @param {ApiCtx} ctx @returns {Promise<boolean>} */
async function handleTasksRoot(ctx) {
  /** @type {Readonly<Record<string, (c: ApiCtx) => Promise<void> | void>>} */
  const handlers = { GET: handleTasksGet, POST: handleTasksPost, PATCH: handleTasksBatchPatch };
  const fn = Object.hasOwn(handlers, ctx.method) ? handlers[ctx.method] : undefined;
  if (!fn) {
    return false;
  }
  await fn(ctx);
  return true;
}

/** @param {ApiCtx} ctx @param {string[]} segments @returns {Promise<boolean>} */
export async function handleTasks(ctx, segments) {
  if (segments.length === 1) {
    return handleTasksRoot(ctx);
  }
  const second = segments[1];
  if (second === undefined) {
    return false;
  }
  if (segments.length === 2) {
    return second === 'claim-next' && ctx.method === 'POST' ? handleClaimNext(ctx) : handleTaskItem(ctx, second);
  }
  if (segments.length === 3 && (segments[2] === 'claim' || segments[2] === 'release') && ctx.method === 'POST') {
    return handleTaskClaim(ctx, second, segments[2]);
  }
  if (segments[2] === 'subtasks') {
    return handleTaskSubtasks(ctx, second, segments);
  }
  return segments[2] === 'comments' ? handleTaskComments(ctx, second, segments) : false;
}
