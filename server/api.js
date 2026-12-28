/* Domain REST API for Gr8r Studio: atomic project, task, subtask, comment,
   activity, and search operations backed by src/core/domain.js. */
import { setImmediate } from 'node:timers/promises';
import { isClosedStatus, PRIOS, PSTAT, STATUSES } from '../src/core/constants.js';
import { blobRefCounts, normalizeBlobRef, sanitizeStateBlobs } from './blobs.js';
import { FEED_PAGE_SIZE, IdempotencyConflictError, MAX_FEED_PAGE_SIZE, StaleRevisionError, compareFeedRows, liteState, retryStale } from './store-sqlite.js';
import { editWorkspace } from './workspace-draft.js';
import * as domain from '../src/core/domain.js';

/**
 * @import { WorkspaceActivity, WorkspaceComment, WorkspaceData, WorkspaceProject, WorkspaceState, WorkspaceTask } from '../types/fork-domain.js';
 * @import { ChangesResult, CommitState, CommittedSnapshot, IdempotentWrite, Replay, StoreSnapshot } from './store-sqlite.js';
 */

/**
 * @typedef {Record<string, unknown>} Body
 * @typedef {{ method?: string | undefined; headers?: Record<string, string | string[] | undefined> | undefined; socket?: { destroyed?: boolean | undefined } | undefined }} ApiRequest
 * @typedef {{ destroyed?: boolean | undefined }} ApiResponse
 * @typedef {{ rev: number; initialized: boolean; state: WorkspaceState }} ViewSnapshot
 * @typedef {{ __unchanged?: boolean; [key: string]: unknown }} MutationOutput
 * @typedef {(data: WorkspaceData, body: Body, draft: WorkspaceState) => MutationOutput} MutateFn
 * @typedef {{
 *   req: ApiRequest;
 *   res: ApiResponse;
 *   url: URL;
 *   method: string;
 *   inboxRev: number;
 *   hasAttachableBlob?: ((blobId: string) => boolean) | undefined;
 *   hasBlob?: ((blobId: string) => boolean) | undefined;
 *   getStore: () => StoreSnapshot;
 *   changesSince: (since: number, rev: number) => ChangesResult;
 *   commitState: CommitState;
 *   keyed: boolean;
 *   readBody: () => Promise<string>;
 *   send: (code: number, body: unknown) => void;
 *   replyUnchanged: (code: number, body: Body & { rev: number }) => void;
 *   readView: () => ViewSnapshot;
 *   mutationBase: (body: Body, progress?: Body) => StoreSnapshot | null;
 *   replyCommit: (state: WorkspaceState, status: number, format: (snapshot: CommittedSnapshot) => Body) => void;
 *   replyMutate: (status: number | ((result: MutationOutput) => number), fn: MutateFn) => Promise<true>;
 *   replyGet: (fn: (view: ViewSnapshot) => unknown) => true;
 * }} ApiCtx
 */

/** @param {unknown} v @returns {v is Body} */
const isRecord = v => v !== null && typeof v === 'object' && !Array.isArray(v);
/** @param {unknown} v @returns {string | undefined} */
const optStr = v => (typeof v === 'string' ? v : undefined);
/** @param {unknown} v @returns {string | null} */
const nullStr = v => (typeof v === 'string' ? v : null);
/** @param {unknown} v @returns {boolean} */
const bool = v => Boolean(v);
/** @param {unknown} v @returns {number | null | undefined} */
function parseTtlMs(v) {
  if (v !== undefined && v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) {
    throw new domain.DomainError('ttlMs must be a positive number of milliseconds');
  }
  return v;
}
/** @param {unknown} v @returns {string | undefined} */
function filterStr(v) {
  if (v === undefined || v === null) {
    return;
  }
  if (typeof v === 'string') {
    return v;
  }
  return typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' ? String(v) : JSON.stringify(v);
}
/** @param {string | null} raw @param {number} fallback @returns {number} */
const positiveInt = (raw, fallback) => (Number.isFinite(Number(raw)) && Number(raw) > 0 ? Math.max(1, Number(raw)) : fallback);
/** @param {string | null} raw @returns {number} */
const nonNegInt = raw => (Number.isFinite(Number(raw)) && Number(raw) > 0 ? Math.trunc(Number(raw)) : 0);
/** @param {WorkspaceData} d @returns {number} */
const countUnread = d => (Array.isArray(d.notifs) ? d.notifs.filter(n => n.read !== true).length : 0);
/** @param {WorkspaceState['prefs'] | null | undefined} prefs @returns {string | undefined} */
const readTz = prefs => (prefs ? prefs.tz : undefined);
/** @param {WorkspaceData} data @returns {WorkspaceData['notifPrefs'] | undefined} */
const readNotifPrefs = data => (isRecord(data.notifPrefs) ? data.notifPrefs : undefined);
/** @param {WorkspaceData} data @param {Body} body @param {ApiRequest} req */
const actorOpts = (data, body, req) => ({ by: resolveActor(data, body.by), agent: resolveRequestAgent(req, body) });

/** @param {WorkspaceData} data @param {unknown} id @returns {string | null} */
const memberName = (data, id) => (typeof id === 'string' ? (domain.findMember(data, id)?.name ?? null) : null);
/** @param {WorkspaceData} data @param {WorkspaceComment} c */
const enrichComment = (data, c) => ({ ...c, byName: memberName(data, c.by), taskKey: domain.findTask(data, c.task)?.key ?? null });

/** @param {WorkspaceData} data @param {WorkspaceActivity} a */
function enrichActivity(data, a) {
  const t = typeof a.task === 'string' && a.task !== '' ? domain.findTask(data, a.task) : null;
  const projectId = typeof a.project === 'string' && a.project !== '' ? a.project : t?.project;
  const p = projectId !== undefined ? domain.findProject(data, projectId) : null;
  return {
    ...a,
    byName: memberName(data, a.by),
    taskKey: t?.key ?? null,
    taskTitle: t?.title ?? null,
    projectKey: p?.key ?? null,
    projectName: p?.name ?? null,
  };
}

/** @param {WorkspaceData} data @param {unknown} rawBy @returns {string} */
const resolveActor = (data, rawBy) =>
  rawBy === undefined || rawBy === null || rawBy === '' ? data.me : (domain.resolveMember(data, typeof rawBy === 'string' ? rawBy : null) ?? data.me);

/** @param {ApiRequest} req @param {Body | null} [body] @returns {string | null} */
export function resolveRequestAgent(req, body) {
  if (body && body.agent !== undefined) {
    return domain.normalizeAgentName(body.agent);
  }
  const hdr = req.headers?.['x-gr8r-agent'];
  const raw = (Array.isArray(hdr) ? hdr[0] : hdr) ?? '';
  try {
    return domain.normalizeAgentName(decodeURIComponent(raw));
  } catch {
    return domain.normalizeAgentName(raw);
  }
}

/** @param {unknown} val @returns {string[] | undefined} */
function normalizeDepList(val) {
  if (Array.isArray(val)) {
    /** @type {string[]} */
    const out = [];
    for (const item of val) {
      if (typeof item === 'string') {
        out.push(item);
      } else if (isRecord(item) && typeof item.id === 'string') {
        out.push(item.id);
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
    const extraDeps = normalizeDepList(mapped.dep) ?? normalizeDepList(mapped.addDeps);
    if (extraDeps !== undefined && mapped.deps === undefined) {
      mapped = { ...mapped, deps: extraDeps };
    } else if (typeof mapped.deps === 'string') {
      mapped = { ...mapped, deps: normalizeDepList(mapped.deps) };
    }
  } else if (mapped.dep !== undefined && mapped.addDeps === undefined && mapped.deps === undefined) {
    const depList = normalizeDepList(mapped.dep);
    if (depList !== undefined) {
      mapped = { ...mapped, addDeps: depList };
    }
  }
  if (mapped.desc !== undefined && mapped.descMarkdown === undefined && mapped.descHtml === undefined) {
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
  if (domain.mentionsWorkspaceOwner(data, text)) {
    return readNotifPrefs(data)?.push_mention !== false;
  }
  return agent === null && readNotifPrefs(data)?.push_comment !== false && taskAssignee === data.me;
}

/** @param {WorkspaceData} data @param {WorkspaceTask} targetBefore @param {boolean} closing @param {Map<string, WorkspaceTask> | null} tasks */
const findSoleBlockedTasks = (data, targetBefore, closing, tasks) =>
  closing
    ? domain.queryTasks(data, { status: 'open' }).filter(t => {
        const deps = domain.openDepsOfTask(data, t, tasks ?? undefined);
        return deps.length === 1 && deps[0]?.id === targetBefore.id;
      })
    : [];

/** @param {WorkspaceData} data @param {Body} patchBody @param {WorkspaceTask} targetBefore @param {boolean} hasComment */
const resolveEffectiveAssignee = (data, patchBody, targetBefore, hasComment) =>
  !hasComment || patchBody.assignee === undefined
    ? (targetBefore.assignee ?? null)
    : domain.resolveMember(data, typeof patchBody.assignee === 'string' ? patchBody.assignee : null);

/** @param {WorkspaceData} data @param {Body} body @param {WorkspaceTask} target @param {string} rawComment @param {{ by: string; agent: string | null; notifsBefore: number; trimmed: string }} info */
function addPatchComment(data, body, target, rawComment, { by, agent, notifsBefore, trimmed }) {
  const normalizedSnippet = trimmed.replace(/\s+/g, ' ').trim();
  const notifs = Array.isArray(data.notifs) ? data.notifs : [];
  const addedNotifs = notifs.slice(0, notifs.length - notifsBefore);
  const statusFolded = addedNotifs.some(n => n.task === target.id && n.type === 'update' && n.snippet === normalizedSnippet);
  const needsOwner = bool(body.needsOwner);
  return enrichComment(
    data,
    domain.addComment(data, target, rawComment, {
      by,
      agent,
      needsOwner,
      skipNotif: statusFolded && !needsOwner && !domain.mentionsWorkspaceOwner(data, rawComment),
    }),
  );
}

/** @param {WorkspaceData} data @param {Body} body @param {WorkspaceTask} targetBefore @param {boolean} hasComment @param {{ by: string; agent: string | null; trimmed: string; tz?: string | undefined }} info */
function buildPatchOpts(data, body, targetBefore, hasComment, { by, agent, trimmed, tz }) {
  const needsOwner = bool(body.needsOwner);
  const willCommentNotify =
    hasComment && commentWillPushNotif(data, resolveEffectiveAssignee(data, body, targetBefore, hasComment), { by, agent, needsOwner, text: trimmed });
  return {
    ...(tz !== undefined ? { tz } : {}),
    by,
    agent,
    needsOwner,
    sessionId: nullStr(body.sessionId),
    skipNeedsOwnerNotif: hasComment || bool(body.skipNeedsOwnerNotif),
    skipStatusNotif: hasComment ? bool(body.skipStatusNotif) || willCommentNotify : bool(body.skipStatusNotif),
    ...(hasComment ? { comment: trimmed, snippet: trimmed } : {}),
  };
}

/** @param {ApiRequest} req @param {WorkspaceState} state @param {WorkspaceTask} targetBefore @param {Body} body */
function patchTask(req, { data, prefs }, targetBefore, body) {
  const { comment: rawComment, sessionId: reqSessionId, ...patchBody } = body;
  if (reqSessionId !== undefined && ['commit', 'pr', 'verified', 'receipt'].some(k => patchBody[k] !== undefined)) {
    patchBody.sessionId = reqSessionId;
  }
  const hasComment = rawComment !== undefined;
  if (hasComment && (typeof rawComment !== 'string' || rawComment.trim() === '')) {
    throw new domain.DomainError('Comment text cannot be empty', 400);
  }
  const { by, agent } = actorOpts(data, body, req);
  const notifsBefore = Array.isArray(data.notifs) ? data.notifs.length : 0;
  const trimmed = typeof rawComment === 'string' ? rawComment.trim() : '';
  const closing = isClosedStatus(patchBody.status) && !isClosedStatus(targetBefore.status);
  const tasks = closing ? domain.indexById(data.tasks) : null;
  const blockedBefore = findSoleBlockedTasks(data, targetBefore, closing, tasks);
  const opts = buildPatchOpts(data, { ...body, ...patchBody }, targetBefore, hasComment, { by, agent, trimmed, tz: readTz(prefs) });
  const out = domain.applyTaskPatch(data, targetBefore, mapApiTaskInput(patchBody), opts);
  const comment = hasComment
    ? addPatchComment(data, body, out.task, typeof rawComment === 'string' ? rawComment : '', { by, agent, notifsBefore, trimmed })
    : undefined;
  const unblocked = blockedBefore
    .filter(t => t.archived !== true && !isClosedStatus(t.status) && domain.openDepsOfTask(data, t, tasks ?? undefined).length === 0)
    .map(({ key, title }) => ({ key, title }));
  return {
    taskId: out.task.id,
    spawnedId: out.spawned?.id,
    ...(comment ? { comment } : {}),
    ...(unblocked.length > 0 ? { unblocked } : {}),
  };
}

/** @param {WorkspaceData} data @param {ReturnType<typeof patchTask>} item @param {ReturnType<typeof domain.taskFormatter>} [format] */
function formatTaskPatch(data, { taskId, spawnedId, ...metadata }, format = task => domain.formatTaskForApi(data, task)) {
  return {
    task: format(domain.requireTask(data, taskId)),
    spawned: spawnedId === undefined ? null : format(domain.requireTask(data, spawnedId)),
    ...metadata,
  };
}

/** @param {string} raw @returns {Body} */
function parseJsonBody(raw) {
  if (raw.trim() === '') {
    return {};
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new domain.DomainError('invalid body', 400);
  }
  if (!isRecord(parsed)) {
    throw new domain.DomainError('Request body must be a JSON object', 400);
  }
  return parsed;
}

/** @param {WorkspaceData} d @returns {WorkspaceProject[]} */
function orderedProjects(d) {
  const projOrder = Array.isArray(d.projOrder) ? d.projOrder : [];
  const projects = Array.isArray(d.projects) ? d.projects : [];
  const orderedIds = new Set(projOrder);
  const ordered = projOrder.map(id => domain.findProject(d, id)).filter(p => p !== null);
  return [...ordered, ...projects.filter(p => !orderedIds.has(p.id))];
}

/** @param {ApiCtx} ctx @param {number} baseRev @param {number} curRev @param {CommittedSnapshot} committed @param {{ rekeyed: boolean; reconciled: boolean; changed: boolean; droppedFiles: string[] }} result */
function patchResult(ctx, baseRev, curRev, committed, result) {
  const lite = ctx.url.searchParams.get('lite') === '1';
  const merged = baseRev !== curRev || result.rekeyed || result.changed || (!lite && result.reconciled);
  const changes = lite && !merged ? ctx.changesSince(baseRev, committed.rev) : null;
  const deltas = changes && 'deltas' in changes ? changes.deltas : undefined;
  /** @type {Body} */
  const payload = { rev: committed.rev, merged: merged || (lite && !deltas) };
  if (deltas) {
    payload.deltas = deltas;
  } else if (lite) {
    payload.state = liteState(committed.state);
  } else if (merged) {
    payload.state = committed.state;
  }
  if (result.droppedFiles.length > 0) {
    payload.droppedFiles = result.droppedFiles;
  }
  return payload;
}

/** @param {ApiCtx} ctx @returns {Promise<void>} */
async function handleWorkspacePatch(ctx) {
  const body = parseJsonBody(await ctx.readBody());
  if (!isRecord(body.patch)) {
    throw new domain.DomainError('patch object is required', 400);
  }
  const cur = ctx.getStore();
  if (!cur.state) {
    ctx.send(409, { error: 'uninitialized', rev: cur.rev, state: null });
    return;
  }
  if (body.baseRev !== undefined && (typeof body.baseRev !== 'number' || !Number.isInteger(body.baseRev))) {
    throw new domain.DomainError('baseRev must be an integer', 400);
  }
  const baseRev = typeof body.baseRev === 'number' ? body.baseRev : cur.rev;
  if (domain.isWorkspacePatchEmpty(body.patch)) {
    const merged = baseRev !== cur.rev;
    ctx.replyUnchanged(200, { rev: cur.rev, merged, ...(merged ? { state: cur.state } : {}) });
    return;
  }
  const patchObj = body.patch;
  const prevCounts = blobRefCounts(cur.state.data);
  const { state, result } = editWorkspace(cur.state, draft => {
    const { rekeyed, reconciled } = domain.applyWorkspacePatch(draft, patchObj);
    return { rekeyed, reconciled, ...sanitizeStateBlobs(draft.data, prevCounts, ctx.hasBlob) };
  });
  ctx.replyCommit(state, 200, committed => patchResult(ctx, baseRev, cur.rev, committed, result));
}

/** @param {ApiCtx} ctx @param {string[]} segments @returns {Promise<boolean>} */
async function handleWorkspace(ctx, segments) {
  if (segments.length !== 1) {
    return false;
  }
  if (ctx.method === 'GET') {
    return ctx.replyGet(({ rev, initialized, state }) => {
      const d = state.data;
      return {
        rev,
        initialized,
        ws: d.ws,
        me: d.me,
        unreadInboxCount: countUnread(d),
        members: d.members,
        teams: domain.ensureTeams(d),
        projects: orderedProjects(d)
          .filter(p => p.archived !== true)
          .map(p => domain.formatProjectForApi(state, p)),
        vocab: {
          statuses: STATUSES,
          priorities: PRIOS,
          labels: domain.ensureLabels(d).map(l => ({ id: l.id, name: l.name, color: l.c })),
          projectStatuses: Object.entries(PSTAT).map(([id, v]) => ({ id, name: v.name })),
        },
      };
    });
  }
  if (ctx.method === 'PATCH') {
    await handleWorkspacePatch(ctx);
    return true;
  }
  return false;
}

/** @param {ApiCtx} ctx @param {string[]} segments @returns {Promise<boolean>} */
async function handleLabels(ctx, segments) {
  const ref = segments[1];
  if (segments.length === 1) {
    if (ctx.method === 'GET') {
      return ctx.replyGet(({ rev, state }) => ({ rev, labels: domain.ensureLabels(state.data) }));
    }
    return ctx.method === 'POST' ? ctx.replyMutate(201, (d, b) => ({ label: domain.createLabel(d, b), labels: domain.ensureLabels(d) })) : false;
  }
  if (segments.length !== 2 || ref === undefined) {
    return false;
  }
  if (ctx.method === 'PATCH') {
    return ctx.replyMutate(200, (d, b) => ({ label: domain.updateLabel(d, ref, b), labels: domain.ensureLabels(d) }));
  }
  return ctx.method === 'DELETE'
    ? ctx.replyMutate(200, (d, _b, s) => ({ deleted: domain.deleteLabel(d, ref, { views: s.views }).id, labels: domain.ensureLabels(d) }))
    : false;
}

/** @param {ApiCtx} ctx @returns {Promise<true>} */
async function handleGitHubPullRequests(ctx) {
  const body = parseJsonBody(await ctx.readBody());
  const rawList = Array.isArray(body.pullRequests) ? body.pullRequests : [body.pullRequest ?? body];
  const cur = ctx.getStore();
  if (rawList.length === 0) {
    ctx.replyUnchanged(200, { rev: cur.rev, changed: false, updated: [] });
    return true;
  }
  if (!cur.state) {
    ctx.send(409, { error: 'uninitialized', rev: cur.rev });
    return true;
  }
  const { state, result } = editWorkspace(cur.state, draft => domain.syncGitHubPullRequests(draft.data, rawList, actorOpts(draft.data, body, ctx.req)));
  const updated = result.updatedTasks.map(domain.taskFormatter(state.data));
  if (result.changed) {
    ctx.replyCommit(state, 200, ({ rev }) => ({ rev, changed: true, updated }));
  } else {
    ctx.replyUnchanged(200, { rev: cur.rev, changed: false, updated });
  }
  return true;
}

/** @param {ApiCtx} ctx @returns {true} */
function handleSearch(ctx) {
  return ctx.replyGet(({ rev, state }) => {
    const q = ctx.url.searchParams.get('q') ?? '';
    const limit = ctx.url.searchParams.has('limit') ? Math.max(1, Math.trunc(positiveInt(ctx.url.searchParams.get('limit'), 30))) : null;
    const r = domain.searchWorkspace(state.data, q, { limit });
    return {
      rev,
      query: q,
      tasks: r.tasks.map(domain.taskFormatter(state.data)),
      projects: r.projects.map(p => domain.formatProjectForApi(state, p)),
      people: r.people,
      files: r.files.map(f => domain.formatFileForApi(state.data, f)),
      docs: r.docs.map(doc => domain.formatDocForApi(state.data, doc)),
      comments: r.comments.map(c => enrichComment(state.data, c)),
    };
  });
}

/** @param {ApiCtx} ctx @returns {true} */
function handleActivity(ctx) {
  return ctx.replyGet(({ rev, state }) => {
    const d = state.data;
    const projFilter = ctx.url.searchParams.get('project');
    const taskFilter = ctx.url.searchParams.get('task');
    const limit = Math.min(MAX_FEED_PAGE_SIZE, positiveInt(ctx.url.searchParams.get('limit'), 50));
    const offset = nonNegInt(ctx.url.searchParams.get('offset'));
    const agent = ctx.url.searchParams.get('agent');
    const pid = projFilter !== null && projFilter !== '' ? domain.requireProject(d, projFilter).id : null;
    const tid = taskFilter !== null && taskFilter !== '' ? domain.requireTask(d, taskFilter).id : null;
    const allMatched = [...(Array.isArray(d.activity) ? d.activity : [])]
      .sort(compareFeedRows)
      .filter(a => (pid === null || a.project === pid) && (tid === null || a.task === tid) && (agent === null || agent === '' || a.agent === agent));
    return { rev, total: allMatched.length, activity: allMatched.slice(offset, offset + limit).map(a => enrichActivity(d, a)) };
  });
}

/** @param {ApiCtx} ctx @param {string[]} segments @returns {Promise<boolean>} */
async function handleInbox(ctx, segments) {
  if (segments.length === 1 && ctx.method === 'GET') {
    return ctx.replyGet(({ rev, state }) => {
      const d = state.data;
      const filters = Object.fromEntries(ctx.url.searchParams.entries());
      const offset = nonNegInt(ctx.url.searchParams.get('offset'));
      const limit = Math.min(MAX_FEED_PAGE_SIZE, positiveInt(ctx.url.searchParams.get('limit'), FEED_PAGE_SIZE));
      const allMatched = domain.queryInbox(d, { ...filters, limit: undefined });
      return {
        rev,
        inboxRev: ctx.inboxRev,
        total: allMatched.length,
        unreadCount: countUnread(d),
        notifications: allMatched.slice(offset, offset + limit).map(n => domain.formatNotifForApi(d, n)),
      };
    });
  }
  if (segments.length === 1 && ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body) => {
      const taskRef = optStr(body.task);
      const projRef = optStr(body.project);
      const n = domain.pushNotif(data, {
        type: optStr(body.type) ?? (bool(body.needsOwner) ? 'blocker' : 'update'),
        ...actorOpts(data, body, ctx.req),
        task: taskRef !== undefined && taskRef !== '' ? domain.requireTask(data, taskRef) : null,
        project: projRef !== undefined && projRef !== '' ? domain.requireProject(data, projRef) : null,
        text: optStr(body.text) ?? (bool(body.needsOwner) ? 'needs your input on' : 'updated'),
        snippet: optStr(body.snippet) ?? '',
      });
      return { notification: n ? domain.formatNotifForApi(data, n) : null };
    });
  }
  const second = segments[1];
  if (segments.length === 2 && second === 'read-all' && ctx.method === 'POST') {
    return ctx.replyMutate(200, (data, body) => ({
      marked: domain.markAllNotifsRead(data, Object.fromEntries(['project', 'task', 'type'].flatMap(k => (typeof body[k] === 'string' ? [[k, body[k]]] : [])))),
      unreadCount: countUnread(data),
    }));
  }
  if (segments.length === 2 && second !== undefined && ctx.method === 'PATCH') {
    return ctx.replyMutate(200, (data, body) => ({
      notification: domain.formatNotifForApi(data, domain.setNotifRead(data, second, body.read === undefined || bool(body.read))),
      unreadCount: countUnread(data),
    }));
  }
  if (segments.length === 2 && second !== undefined && ctx.method === 'DELETE') {
    return ctx.replyMutate(200, data => ({ deleted: domain.deleteNotif(data, second).id, unreadCount: countUnread(data) }));
  }
  return false;
}

/** @param {ApiCtx} ctx @param {string[]} segments @returns {Promise<boolean>} */
async function handleProjects(ctx, segments) {
  if (segments.length === 1 && ctx.method === 'GET') {
    return ctx.replyGet(({ rev, state }) => {
      const incArch = ['1', 'true', 'all'].includes((ctx.url.searchParams.get('archived') ?? '').toLowerCase());
      const all = orderedProjects(state.data);
      return { rev, projects: (incArch ? all : all.filter(p => p.archived !== true)).map(p => domain.formatProjectForApi(state, p)) };
    });
  }
  if (segments.length === 1 && ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body, state) => ({
      project: domain.formatProjectForApi(state, domain.createProject(data, body, { by: resolveActor(data, body.by), tz: readTz(state.prefs) })),
    }));
  }
  const ref = segments[1];
  if (segments.length === 2 && ref !== undefined) {
    if (ctx.method === 'GET') {
      return ctx.replyGet(({ rev, state }) => {
        const d = state.data;
        const p = domain.requireProject(d, ref);
        const archived = ctx.url.searchParams.get('archived');
        return {
          rev,
          project: domain.formatProjectForApi(state, p),
          tasks: domain.queryTasks(d, { project: p.id, ...(archived !== null ? { archived } : {}) }).map(domain.taskFormatter(d)),
          docs: domain.docsOfProject(d, p.id).map(doc => domain.formatDocForApi(d, doc)),
        };
      });
    }
    if (ctx.method === 'PATCH') {
      return ctx.replyMutate(200, (data, body, state) => ({
        project: domain.formatProjectForApi(state, domain.updateProject(data, ref, body, { by: resolveActor(data, body.by) })),
      }));
    }
    if (ctx.method === 'DELETE') {
      return ctx.replyMutate(200, data => {
        const p = domain.deleteProject(data, ref);
        return { deleted: p.id, key: p.key };
      });
    }
  }
  return false;
}

/** @param {ApiCtx} ctx @param {string[]} segments @returns {Promise<boolean>} */
async function handleFiles(ctx, segments) {
  if (segments.length === 1 && ctx.method === 'GET') {
    return ctx.replyGet(({ rev, state }) => ({
      rev,
      files: domain.queryFiles(state.data, Object.fromEntries(ctx.url.searchParams.entries())).map(f => domain.formatFileForApi(state.data, f)),
    }));
  }
  if (segments.length === 1 && ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body) => {
      if (body.blobId !== undefined && body.blobId !== null && body.blobId !== '') {
        const bid = normalizeBlobRef(body.blobId);
        if (bid === 'invalid') {
          throw new domain.DomainError('Invalid blobId: expected 64-char sha256 hex', 400);
        }
        if (bid !== null && ctx.hasAttachableBlob && !ctx.hasAttachableBlob(bid)) {
          throw new domain.DomainError('Blob not found on server; upload via POST /api/blobs first', 409);
        }
      }
      const rec = domain.attachFileRecord(data, body, actorOpts(data, body, ctx.req));
      const t = typeof rec.task === 'string' && rec.task !== '' ? domain.findTask(data, rec.task) : null;
      return { file: domain.formatFileForApi(data, rec), task: t ? domain.formatTaskForApi(data, t) : null };
    });
  }
  const fileId = segments[1];
  if (segments.length === 2 && fileId !== undefined && ctx.method === 'DELETE') {
    return ctx.replyMutate(200, (data, body) => ({ deleted: domain.deleteWorkspaceFile(data, fileId, actorOpts(data, body, ctx.req)).id }));
  }
  return false;
}

/** @param {Body} body @param {string | null} projParam @param {WorkspaceData} data @param {ApiRequest} req */
const docActorOpts = (body, projParam, data, req) => {
  const project = optStr(body.project) ?? (projParam !== null && projParam !== '' ? projParam : undefined);
  return { ...(project !== undefined ? { project } : {}), ...actorOpts(data, body, req) };
};

/** @param {ApiCtx} ctx @param {string} ref @returns {Promise<boolean>} */
async function handleDocItem(ctx, ref) {
  const projParam = ctx.url.searchParams.get('project');
  if (ctx.method === 'GET') {
    return ctx.replyGet(({ rev, state }) => ({ rev, doc: domain.formatDocForApi(state.data, domain.requireDoc(state.data, ref, projParam)) }));
  }
  if (ctx.method === 'PATCH') {
    return ctx.replyMutate(200, (data, body) => ({
      doc: domain.formatDocForApi(data, domain.updateDoc(data, ref, body, docActorOpts(body, projParam, data, ctx.req))),
    }));
  }
  if (ctx.method === 'DELETE') {
    return ctx.replyMutate(200, (data, body) => {
      const removed = domain.deleteDoc(data, ref, docActorOpts(body, projParam, data, ctx.req));
      return { deleted: removed.id, slug: removed.slug };
    });
  }
  return false;
}

/** @param {ApiCtx} ctx @param {string[]} segments @returns {Promise<boolean>} */
async function handleDocs(ctx, segments) {
  const ref = segments[1];
  if (segments.length === 2 && ref !== undefined) {
    return handleDocItem(ctx, ref);
  }
  if (segments.length !== 1) {
    return false;
  }
  if (ctx.method === 'GET') {
    return ctx.replyGet(({ rev, state }) => {
      const d = state.data;
      const projParam = ctx.url.searchParams.get('project');
      const docs = Array.isArray(d.docs) ? d.docs : [];
      const list =
        projParam !== null && projParam !== ''
          ? domain.docsOfProject(d, domain.requireProject(d, projParam).id)
          : docs.slice().sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
      return { rev, docs: list.map(doc => domain.formatDocForApi(d, doc)) };
    });
  }
  if (ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body) => ({ doc: domain.formatDocForApi(data, domain.createDoc(data, body, actorOpts(data, body, ctx.req))) }));
  }
  if (ctx.method === 'PUT') {
    return ctx.replyMutate(
      result => (result.created === true ? 201 : 200),
      (data, input) => {
        const { created, doc } = domain.upsertDoc(data, input, actorOpts(data, input, ctx.req));
        return { created, doc: domain.formatDocForApi(data, doc) };
      },
    );
  }
  return false;
}

/** @param {ApiCtx} ctx @returns {void} */
function handleTasksGet(ctx) {
  const { rev, state } = ctx.readView();
  const d = state.data;
  const filters = Object.fromEntries(ctx.url.searchParams.entries());
  const projects =
    filters.project
      ?.split(',')
      .map(ref => ref.trim())
      .filter(Boolean) ?? [];
  const tz = readTz(state.prefs);
  const opts = tz !== undefined ? { tz } : {};
  let matches;
  if (projects.length > 1) {
    const ids = new Set(projects.map(ref => domain.requireProject(d, ref).id));
    const includeArchived = ['true', '1', 'all'].includes((filters.archived ?? '').trim().toLowerCase());
    matches = domain
      .queryTasks(d, { ...filters, project: undefined, limit: undefined, archived: true }, opts)
      .filter(t => ids.has(t.project) && (includeArchived || t.archived !== true));
    if (filters.limit !== undefined && filters.limit !== '') {
      matches = matches.slice(0, positiveInt(filters.limit, 50));
    }
  } else {
    matches = domain.queryTasks(d, { ...filters, project: projects[0] ?? filters.project }, opts);
  }
  const format = domain.taskFormatter(d);
  const tasks = matches.map(t => {
    if (filters.view !== 'summary') {
      return format(t);
    }
    /** @type {Body} */
    const item = format({ ...t, desc: '' });
    delete item.desc;
    delete item.descMarkdown;
    delete item.description;
    return item;
  });
  ctx.send(200, { rev, tasks });
}

/** @param {ApiCtx} ctx @returns {Promise<void>} */
async function handleTasksPost(ctx) {
  await ctx.replyMutate(201, (data, body) => {
    const actor = actorOpts(data, body, ctx.req);
    if (Array.isArray(body.tasks)) {
      if (body.tasks.length === 0) {
        throw new domain.DomainError('tasks array cannot be empty');
      }
      const created = body.tasks.map((item, idx) => {
        if (!isRecord(item)) {
          throw new domain.DomainError(`tasks[${idx}] must be an object`, 400);
        }
        const merged = { ...(body.project !== undefined && body.project !== '' ? { project: body.project } : {}), ...item };
        return domain.createTask(data, mapApiTaskInput(merged, { mode: 'create' }), {
          ...actor,
          needsOwner: bool(item.needsOwner ?? body.needsOwner),
          sessionId: nullStr(item.sessionId ?? body.sessionId),
        });
      });
      return { tasks: created.map(domain.taskFormatter(data)) };
    }
    return {
      task: domain.formatTaskForApi(
        data,
        domain.createTask(data, mapApiTaskInput(body, { mode: 'create' }), { ...actor, needsOwner: bool(body.needsOwner), sessionId: nullStr(body.sessionId) }),
      ),
    };
  });
}

/** @param {ApiRequest} req @param {WorkspaceState} state @param {unknown} ref @param {Body} patch @param {Set<string>} seen @param {Set<string>} moved */
function applyBatchItem(req, state, ref, patch, seen, moved) {
  if (typeof ref !== 'string' || ref.trim() === '') {
    throw new domain.DomainError('Task reference must be a non-empty string');
  }
  if (moved.has(ref.trim().toUpperCase()) && !domain.resolveTask(state.data, ref)) {
    return null;
  }
  const task = domain.requireTask(state.data, ref);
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
    const { state, result } = editWorkspace(cur.state ?? domain.createDefaultState(), draft =>
      refs.flatMap(ref => {
        failedRef = ref;
        const item = applyBatchItem(ctx.req, draft, ref, patch, seen, moved);
        return item ? [item] : [];
      }),
    );
    if (ctx.keyed) {
      ctx.replyCommit(state, 200, ({ rev, state: { data } }) => {
        const format = domain.taskFormatter(data);
        return { rev, results: result.map(item => ({ rev, ...formatTaskPatch(data, item, format) })) };
      });
    } else if (result[0]) {
      const { rev, state: committed } = ctx.commitState(state);
      results.push({ rev, ...formatTaskPatch(committed.data, result[0]) });
      if (patch.ifRev !== undefined) {
        patch.ifRev = rev;
      }
    }
    return true;
  } catch (err) {
    // Only keyed batches are atomic. Preserve the completed prefix of an unkeyed batch.
    if (err instanceof IdempotencyConflictError || (ctx.keyed && err instanceof StaleRevisionError)) {
      throw err;
    }
    const known = err instanceof domain.DomainError || err instanceof StaleRevisionError;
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
    throw new domain.DomainError('refs must be a non-empty array');
  }
  if (!isRecord(patch)) {
    throw new domain.DomainError('patch object is required');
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

/** @param {Body} body @returns {import('../types/fork-domain.js').QueryFilters} */
function claimNextFilters(body) {
  if (body.project !== undefined && body.project !== null && body.project !== '' && typeof body.project !== 'string') {
    throw new domain.DomainError(`Project not found: ${filterStr(body.project) ?? ''}`, 404);
  }
  /** @type {import('../types/fork-domain.js').QueryFilters} */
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
    const claimStatus = body.claimStatus === undefined ? undefined : (filterStr(body.claimStatus) ?? '');
    const ttlMs = parseTtlMs(body.ttlMs);
    const claimed = domain.claimNextReadyTask(data, filters, {
      ...actor,
      ...(claimStatus !== undefined ? { status: claimStatus } : {}),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(body.sessionId !== undefined ? { sessionId: nullStr(body.sessionId) } : {}),
    });
    return claimed ? { task: domain.formatTaskForApi(data, claimed) } : { __unchanged: true, task: null };
  });
}

/** @param {ApiCtx} ctx @param {string} ref @returns {Promise<boolean>} */
async function handleTaskItem(ctx, ref) {
  if (ctx.method === 'GET') {
    return ctx.replyGet(({ rev, state }) => {
      const d = state.data;
      const t = domain.requireTask(d, ref);
      const children = domain.childrenOfTask(d, t.id);
      const format = children.length > 0 ? domain.taskFormatter(d) : (/** @type {WorkspaceTask} */ task) => domain.formatTaskForApi(d, task);
      const activity = Array.isArray(d.activity) ? d.activity : [];
      return {
        rev,
        task: format(t),
        subIssues: children.map(format),
        comments: domain.commentsOfTask(d, t.id).map(c => enrichComment(d, c)),
        activity: activity
          .filter(a => a.task === t.id)
          .slice(0, 50)
          .map(a => enrichActivity(d, a)),
      };
    });
  }
  if (ctx.method === 'PATCH') {
    return ctx.replyMutate(200, (data, body, state) => formatTaskPatch(data, patchTask(ctx.req, state, domain.requireTask(data, ref), body)));
  }
  if (ctx.method === 'DELETE') {
    return ctx.replyMutate(200, data => {
      const t = domain.requireTask(data, ref);
      domain.deleteTasks(data, [t.id]);
      return { deleted: t.id, key: t.key };
    });
  }
  return false;
}

/** @param {ApiCtx} ctx @param {string} taskRef @param {'claim' | 'release'} action @returns {Promise<true>} */
function handleTaskClaim(ctx, taskRef, action) {
  return ctx.replyMutate(200, (data, body) => {
    const actor = actorOpts(data, body, ctx.req);
    const status = optStr(body.status);
    if (action === 'release') {
      return { task: domain.formatTaskForApi(data, domain.releaseTask(data, taskRef, { ...actor, ...(status !== undefined ? { status } : {}) })) };
    }
    const before = domain.resolveTask(data, taskRef);
    const beforeSnap = before ? JSON.stringify(before) : null;
    const assignee = body.assignee === null ? null : optStr(body.assignee);
    const ttlMs = parseTtlMs(body.ttlMs);
    const t = domain.claimTask(data, taskRef, {
      ...actor,
      force: bool(body.force),
      ...(status !== undefined ? { status } : {}),
      ...(assignee !== undefined ? { assignee } : {}),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(body.sessionId !== undefined ? { sessionId: nullStr(body.sessionId) } : {}),
    });
    const unchanged = beforeSnap !== null && beforeSnap === JSON.stringify(t);
    return { ...(unchanged ? { __unchanged: true } : {}), task: domain.formatTaskForApi(data, t) };
  });
}

/** @param {ApiCtx} ctx @param {string} taskRef @param {string[]} segments @returns {Promise<boolean>} */
async function handleTaskSubtasks(ctx, taskRef, segments) {
  if (segments.length === 3 && ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body) => ({
      subtask: domain.addSubtask(data, taskRef, body, actorOpts(data, body, ctx.req)),
      task: domain.formatTaskForApi(data, domain.requireTask(data, taskRef)),
    }));
  }
  const subRef = segments[3];
  if (segments.length === 4 && subRef !== undefined && ctx.method === 'PATCH') {
    return ctx.replyMutate(200, (data, body, state) => ({
      subtask: domain.updateSubtask(data, taskRef, subRef, body, { tz: readTz(state.prefs), ...actorOpts(data, body, ctx.req) }),
      task: domain.formatTaskForApi(data, domain.requireTask(data, taskRef)),
    }));
  }
  if (segments.length === 4 && subRef !== undefined && ctx.method === 'DELETE') {
    return ctx.replyMutate(200, data => ({
      deleted: domain.removeSubtask(data, taskRef, subRef).id,
      task: domain.formatTaskForApi(data, domain.requireTask(data, taskRef)),
    }));
  }
  if (segments.length === 5 && subRef !== undefined && segments[4] === 'promote' && ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body) => ({
      task: domain.formatTaskForApi(data, domain.promoteSubtask(data, taskRef, subRef, actorOpts(data, body, ctx.req))),
      parentTask: domain.formatTaskForApi(data, domain.requireTask(data, taskRef)),
    }));
  }
  return false;
}

/** @param {ApiCtx} ctx @param {string} taskRef @param {string[]} segments @returns {Promise<boolean>} */
async function handleTaskComments(ctx, taskRef, segments) {
  if (segments.length === 3 && ctx.method === 'GET') {
    return ctx.replyGet(({ rev, state }) => ({
      rev,
      comments: domain.commentsOfTask(state.data, domain.requireTask(state.data, taskRef).id).map(c => enrichComment(state.data, c)),
    }));
  }
  if (segments.length === 3 && ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body) => ({
      comment: enrichComment(data, domain.addComment(data, taskRef, body.text, { ...actorOpts(data, body, ctx.req), needsOwner: bool(body.needsOwner) })),
      task: domain.formatTaskForApi(data, domain.requireTask(data, taskRef)),
    }));
  }
  const commentId = segments[3];
  if (segments.length === 4 && commentId !== undefined && ctx.method === 'PATCH') {
    return ctx.replyMutate(200, (data, body) => {
      /** @type {string | undefined} */
      let text;
      if (typeof body.text === 'string') {
        text = body.text;
      } else if (body.text === null) {
        text = '';
      } else if (body.text !== undefined) {
        throw new domain.DomainError('Comment text must be a string', 400);
      }
      const patch = { ...(text !== undefined ? { text } : {}), ...(body.needsOwner !== undefined ? { needsOwner: bool(body.needsOwner) } : {}) };
      return { comment: enrichComment(data, domain.updateComment(data, taskRef, commentId, patch, actorOpts(data, body, ctx.req))) };
    });
  }
  if (segments.length === 4 && commentId !== undefined && ctx.method === 'DELETE') {
    return ctx.replyMutate(200, data => {
      const t = domain.requireTask(data, taskRef);
      if (!domain.commentsOfTask(data, t.id).some(c => c.id === commentId)) {
        throw new domain.DomainError(`Comment not found on ${t.key}: ${commentId}`, 404);
      }
      domain.deleteComment(data, commentId);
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
async function handleTasks(ctx, segments) {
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

/** @param {ApiCtx} ctx @param {string[]} segments @returns {true | false} */
function handleResolve(ctx, segments) {
  const ref = segments[1];
  if (segments.length !== 2 || ref === undefined || ctx.method !== 'GET') {
    return false;
  }
  const { rev, state } = ctx.readView();
  const t = domain.resolveTask(state.data, ref);
  if (t) {
    ctx.send(200, { rev, kind: 'task', task: domain.formatTaskForApi(state.data, t) });
    return true;
  }
  const p = domain.resolveProject(state.data, ref);
  ctx.send(p ? 200 : 404, p ? { rev, kind: 'project', project: domain.formatProjectForApi(state, p) } : { error: `Not found: ${ref}` });
  return true;
}

/** @type {Readonly<Record<string, (ctx: ApiCtx, segments: string[]) => Promise<boolean> | boolean>>} */
const RESOURCE_HANDLERS = {
  workspace: handleWorkspace,
  labels: handleLabels,
  github: (ctx, segs) => (segs.length === 2 && segs[1] === 'pull-requests' && ctx.method === 'POST' ? handleGitHubPullRequests(ctx) : false),
  search: (ctx, segs) => (segs.length === 1 && ctx.method === 'GET' ? handleSearch(ctx) : false),
  activity: (ctx, segs) => (segs.length === 1 && ctx.method === 'GET' ? handleActivity(ctx) : false),
  inbox: handleInbox,
  projects: handleProjects,
  files: handleFiles,
  docs: handleDocs,
  tasks: handleTasks,
  resolve: handleResolve,
};

/** @param {ApiCtx} ctx @param {string[]} segments @returns {Promise<boolean>} */
async function dispatchRoute(ctx, segments) {
  const head = segments[0];
  const handler = head !== undefined && Object.hasOwn(RESOURCE_HANDLERS, head) ? RESOURCE_HANDLERS[head] : undefined;
  // Rebuild an atomic draft once from the refreshed snapshot, including the caller's ifRev check.
  return handler ? retryStale(() => handler(ctx, segments)) : false;
}

/**
 * @template {ApiRequest} Req
 * @template {ApiResponse} Res
 * @param {{
 *   req: Req;
 *   res: Res;
 *   url: URL;
 *   getStore: () => StoreSnapshot;
 *   inboxRev: number;
 *   changesSince: (since: number, rev: number) => ChangesResult;
 *   commitState: CommitState;
 *   idempotency?: IdempotentWrite;
 *   syncStoreFromDisk?: () => void;
 *   readBody: (req: Req) => Promise<string>;
 *   send: (res: Res, code: number, body: unknown, type?: string, extra?: Record<string, string | number>) => void;
 *   hasBlob?: ((blobId: string) => boolean) | undefined;
 *   hasAttachableBlob?: ((blobId: string) => boolean) | undefined;
 * }} options
 * @returns {Promise<void>}
 */
export async function handleDomainApi(options) {
  const { req, res, url, getStore, commitState, idempotency, readBody, send } = options;
  /** @type {string[]} */
  let segments;
  try {
    segments = url.pathname.slice('/api/'.length).split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    send(res, 400, { error: 'bad request' });
    return;
  }
  /** @returns {ViewSnapshot} */
  const readView = () => {
    const cur = getStore();
    return { rev: cur.rev, initialized: cur.state !== null, state: cur.state ? { ...cur.state, data: { ...cur.state.data } } : domain.createDefaultState() };
  };
  /** @param {Body} body @param {Body} [progress] @returns {StoreSnapshot | null} */
  const mutationBase = (body, progress) => {
    const cur = getStore();
    if (body.ifRev !== undefined) {
      if (typeof body.ifRev !== 'number' || !Number.isInteger(body.ifRev)) {
        throw new domain.DomainError('ifRev must be an integer', 400);
      }
      if (body.ifRev !== cur.rev) {
        send(res, 409, { error: 'conflict', rev: cur.rev, ...progress });
        return null;
      }
    }
    return cur;
  };
  /** @param {number} status @param {string | Replay} result */
  const sendReceipt = (status, result) => {
    if (typeof result === 'string') {
      send(res, status, result);
    } else {
      send(res, result.replay.status, result.replay.responseJson, 'application/json', { 'x-idempotent-replay': 'true' });
    }
  };
  /** @type {Promise<string> | undefined} */
  let rawBody;
  /** @type {ApiCtx} */
  const ctx = {
    ...options,
    method: req.method ?? '',
    hasAttachableBlob: options.hasAttachableBlob ?? options.hasBlob,
    keyed: idempotency !== undefined,
    readBody: () => {
      rawBody ??= readBody(req);
      return rawBody;
    },
    send: (code, body) => send(res, code, body),
    replyUnchanged: (code, body) => {
      if (idempotency) {
        sendReceipt(code, idempotency.save(code, body, body.rev, options.syncStoreFromDisk));
      } else {
        send(res, code, body);
      }
    },
    readView,
    mutationBase,
    replyCommit: (state, status, format) => {
      if (idempotency) {
        sendReceipt(status, idempotency.commit(commitState, state, status, format));
      } else {
        send(res, status, format(commitState(state)));
      }
    },
    replyMutate: async (status, fn) => {
      const body = parseJsonBody(await ctx.readBody());
      const cur = mutationBase(body);
      if (cur) {
        const { state, result } = editWorkspace(cur.state ?? domain.createDefaultState(), draft => fn(draft.data, body, draft));
        const code = typeof status === 'function' ? status(result) : status;
        if (result.__unchanged === true) {
          delete result.__unchanged;
          ctx.replyUnchanged(code, { rev: cur.rev, ...result });
        } else {
          ctx.replyCommit(state, code, ({ rev }) => ({ rev, ...result }));
        }
      }
      return true;
    },
    replyGet: fn => {
      send(res, 200, fn(readView()));
      return true;
    },
  };
  try {
    if (!(await dispatchRoute(ctx, segments))) {
      ctx.send(404, { error: 'not found' });
    }
  } catch (err) {
    if (err instanceof IdempotencyConflictError) {
      options.syncStoreFromDisk?.();
    }
    if (err instanceof domain.DomainError || err instanceof StaleRevisionError) {
      ctx.send(err.status !== 0 ? err.status : 400, { error: err.message });
      return;
    }
    throw err;
  }
}
