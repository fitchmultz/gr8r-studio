/* Domain REST API for Gr8r Studio: atomic project, task, subtask, comment,
   activity, and search operations backed by src/core/domain.js. */
import { setImmediate } from 'node:timers/promises';
import { isClosedStatus, PRIOS, PSTAT, STATUSES } from '../src/core/constants.js';
import { blobRefCounts, normalizeBlobRef, sanitizeStateBlobs } from './blobs.js';
import { FEED_PAGE_SIZE, MAX_FEED_PAGE_SIZE, compareFeedRows, liteState } from './store-sqlite.js';
import { editWorkspace } from './workspace-draft.js';
import {
  DomainError,
  addComment,
  addSubtask,
  applyTaskPatch,
  applyWorkspacePatch,
  attachFileRecord,
  childrenOfTask,
  claimNextReadyTask,
  claimTask,
  commentsOfTask,
  createDefaultState,
  createDoc,
  createLabel,
  createProject,
  createTask,
  deleteComment,
  deleteDoc,
  deleteLabel,
  deleteNotif,
  deleteProject,
  deleteTasks,
  deleteWorkspaceFile,
  docsOfProject,
  ensureLabels,
  ensureTeams,
  findMember,
  findProject,
  findTask,
  formatDocForApi,
  formatFileForApi,
  formatNotifForApi,
  formatProjectForApi,
  formatTaskForApi,
  indexById,
  taskFormatter,
  isWorkspacePatchEmpty,
  markAllNotifsRead,
  mentionsWorkspaceOwner,
  normalizeAgentName,
  openDepsOfTask,
  promoteSubtask,
  pushNotif,
  queryFiles,
  queryInbox,
  queryTasks,
  releaseTask,
  removeSubtask,
  requireDoc,
  requireProject,
  requireTask,
  resolveMember,
  resolveProject,
  resolveTask,
  searchWorkspace,
  setNotifRead,
  syncGitHubPullRequests,
  updateComment,
  updateDoc,
  updateLabel,
  updateProject,
  updateSubtask,
  upsertDoc,
} from '../src/core/domain.js';

function enrichComment(data, c) {
  return {
    ...c,
    byName: findMember(data, c.by)?.name || null,
    taskKey: findTask(data, c.task)?.key || null,
  };
}

function enrichActivity(data, a) {
  const t = a.task ? findTask(data, a.task) : null;
  const p = a.project ? findProject(data, a.project) : t ? findProject(data, t.project) : null;
  return {
    ...a,
    byName: findMember(data, a.by)?.name || null,
    taskKey: t?.key || null,
    taskTitle: t?.title || null,
    projectKey: p?.key || null,
    projectName: p?.name || null,
  };
}

function resolveActor(data, rawBy) {
  if (rawBy === undefined || rawBy === null || rawBy === '') return data.me;
  return resolveMember(data, rawBy) || data.me;
}

function resolveRequestAgent(req, body) {
  if (body && body.agent !== undefined) return normalizeAgentName(body.agent);
  const hdr = req.headers?.['x-gr8r-agent'];
  const raw = Array.isArray(hdr) ? hdr[0] : hdr;
  if (!raw) return null;
  try {
    return normalizeAgentName(decodeURIComponent(raw));
  } catch {
    return normalizeAgentName(raw);
  }
}

function normalizeDepList(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    return val
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
  }
  return undefined;
}

function mapApiTaskInput(body, { mode = 'patch' } = {}) {
  if (!body || typeof body !== 'object') return body;
  if (mode === 'create') {
    const extraDeps = normalizeDepList(body.dep) ?? normalizeDepList(body.addDeps);
    if (extraDeps !== undefined && body.deps === undefined) {
      body = { ...body, deps: extraDeps };
    } else if (typeof body.deps === 'string') {
      body = { ...body, deps: normalizeDepList(body.deps) };
    }
  } else if (body.dep !== undefined && body.addDeps === undefined && body.deps === undefined) {
    const depList = normalizeDepList(body.dep);
    if (depList !== undefined) body = { ...body, addDeps: depList };
  }
  if (body.desc !== undefined && body.descMarkdown === undefined && body.descHtml === undefined) {
    const { desc, ...rest } = body;
    return { ...rest, descMarkdown: desc };
  }
  return body;
}

function commentWillPushNotif(data, taskAssignee, { by, agent, needsOwner, text }) {
  if (needsOwner) return true;
  const isExternal = Boolean(agent) || by !== data.me;
  if (!isExternal) return false;
  if (mentionsWorkspaceOwner(data, text)) return data.notifPrefs?.push_mention !== false;
  if (agent) return false;
  return data.notifPrefs?.push_comment !== false && taskAssignee === data.me;
}

function patchTask(req, { data, prefs }, targetBefore, body) {
  const { comment: rawComment, sessionId: reqSessionId, ...patchBody } = body;
  if (
    reqSessionId !== undefined &&
    (patchBody.commit !== undefined || patchBody.pr !== undefined || patchBody.verified !== undefined || patchBody.receipt !== undefined)
  ) {
    patchBody.sessionId = reqSessionId;
  }
  const hasComment = rawComment !== undefined;
  if (hasComment && (typeof rawComment !== 'string' || !rawComment.trim())) {
    throw new DomainError('Comment text cannot be empty', 400);
  }
  const by = resolveActor(data, body.by);
  const agent = resolveRequestAgent(req, body);
  const notifsBeforePatch = (data.notifs || []).length;
  const trimmedComment = hasComment ? rawComment.trim() : '';
  const closing = isClosedStatus(patchBody.status) && !isClosedStatus(targetBefore.status);
  const tasks = closing ? indexById(data.tasks) : null;
  const blockedBefore = closing
    ? queryTasks(data, { status: 'open' }).filter(t => {
        const deps = openDepsOfTask(data, t, tasks);
        return deps.length === 1 && deps[0].id === targetBefore.id;
      })
    : [];
  const effectiveAssignee = hasComment && patchBody.assignee !== undefined ? resolveMember(data, patchBody.assignee) : (targetBefore.assignee ?? null);
  const willCommentNotify = hasComment && commentWillPushNotif(data, effectiveAssignee, { by, agent, needsOwner: !!body.needsOwner, text: trimmedComment });
  const out = applyTaskPatch(data, targetBefore, mapApiTaskInput(patchBody), {
    tz: prefs?.tz,
    by,
    agent,
    needsOwner: !!body.needsOwner,
    sessionId: reqSessionId,
    skipNeedsOwnerNotif: hasComment ? true : !!body.skipNeedsOwnerNotif,
    skipStatusNotif: hasComment ? Boolean(body.skipStatusNotif || willCommentNotify) : !!body.skipStatusNotif,
    ...(hasComment ? { comment: trimmedComment, snippet: trimmedComment } : {}),
  });
  const addedNotifs = (data.notifs || []).slice(0, (data.notifs || []).length - notifsBeforePatch);
  const statusFoldedComment =
    hasComment && addedNotifs.some(n => n.task === out.task.id && n.type === 'update' && n.snippet === trimmedComment.replace(/\s+/g, ' ').trim());
  const comment = hasComment
    ? enrichComment(
        data,
        addComment(data, out.task, rawComment, {
          by,
          agent,
          needsOwner: !!body.needsOwner,
          skipNotif: statusFoldedComment && !body.needsOwner && !mentionsWorkspaceOwner(data, rawComment),
        }),
      )
    : undefined;
  const unblocked = blockedBefore
    .filter(t => !t.archived && !isClosedStatus(t.status) && !openDepsOfTask(data, t, tasks).length)
    .map(({ key, title }) => ({ key, title }));
  return {
    task: formatTaskForApi(data, out.task),
    spawned: out.spawned ? formatTaskForApi(data, out.spawned) : null,
    ...(comment ? { comment } : {}),
    ...(unblocked.length ? { unblocked } : {}),
  };
}

function parseJsonBody(raw) {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new DomainError('Request body must be a JSON object', 400);
    }
    return parsed;
  } catch (err) {
    if (err instanceof DomainError) throw err;
    throw new DomainError('invalid body', 400);
  }
}

export async function handleDomainApi({ req, res, url, getStore, inboxRev, changesSince, commitState, readBody, send, hasBlob, hasAttachableBlob = hasBlob }) {
  let segments;
  try {
    segments = url.pathname
      .slice('/api/'.length)
      .split('/')
      .filter(Boolean)
      .map(s => decodeURIComponent(s));
  } catch {
    return send(res, 400, { error: 'bad request' });
  }
  const method = req.method;

  const readView = () => {
    const cur = getStore();
    // Label and team lookups can supply missing defaults on the data object.
    // A GET must not mutate the last committed state used for row diffs.
    return { rev: cur.rev, initialized: !!cur.state, state: cur.state ? { ...cur.state, data: { ...cur.state.data } } : createDefaultState() };
  };

  const mutationBase = (body, progress) => {
    const cur = getStore();
    if (body.ifRev !== undefined) {
      if (!Number.isInteger(body.ifRev)) throw new DomainError('ifRev must be an integer', 400);
      if (body.ifRev !== cur.rev) {
        send(res, 409, { error: 'conflict', rev: cur.rev, ...progress });
        return null;
      }
    }
    return cur;
  };
  const commitMutation = (cur, body, fn) => {
    const { state, result: out } = editWorkspace(cur.state ?? createDefaultState(), draft => fn(draft.data, body, draft));
    if (out?.__unchanged && cur.state) {
      const rest = { ...out };
      delete rest.__unchanged;
      return { rev: cur.rev, ...rest };
    }
    const committed = commitState(state);
    return { rev: committed.rev, ...out };
  };
  const mutate = async fn => {
    const body = parseJsonBody(await readBody(req));
    const cur = mutationBase(body);
    return cur && commitMutation(cur, body, fn);
  };

  try {
    // GET /api/workspace
    if (segments.length === 1 && segments[0] === 'workspace' && method === 'GET') {
      const { rev, initialized, state } = readView();
      const d = state.data;
      const orderedIds = new Set(d.projOrder || []);
      const orderedProjects = [...(d.projOrder || []).map(id => findProject(d, id)).filter(Boolean), ...d.projects.filter(p => !orderedIds.has(p.id))];
      return send(res, 200, {
        rev,
        initialized,
        ws: d.ws,
        me: d.me,
        unreadInboxCount: (d.notifs || []).filter(n => !n.read).length,
        members: d.members,
        teams: ensureTeams(d),
        projects: orderedProjects.filter(p => !p.archived).map(p => formatProjectForApi(state, p)),
        vocab: {
          statuses: STATUSES,
          priorities: PRIOS,
          labels: ensureLabels(d).map(l => ({ id: l.id, name: l.name, color: l.c })),
          projectStatuses: Object.entries(PSTAT).map(([id, v]) => ({ id, name: v.name })),
        },
      });
    }

    // /api/labels
    if (segments[0] === 'labels') {
      if (segments.length === 1 && method === 'GET') {
        const { rev, state } = readView();
        return send(res, 200, { rev, labels: ensureLabels(state.data) });
      }
      if (segments.length === 1 && method === 'POST') {
        const result = await mutate((data, body) => {
          const label = createLabel(data, body);
          return { label, labels: ensureLabels(data) };
        });
        if (result) send(res, 201, result);
        return;
      }
      if (segments.length === 2) {
        const ref = segments[1];
        if (method === 'PATCH') {
          const result = await mutate((data, body) => {
            const label = updateLabel(data, ref, body);
            return { label, labels: ensureLabels(data) };
          });
          if (result) send(res, 200, result);
          return;
        }
        if (method === 'DELETE') {
          const result = await mutate((data, _body, draft) => {
            const label = deleteLabel(data, ref, { views: draft.views });
            return { deleted: label.id, labels: ensureLabels(data) };
          });
          if (result) send(res, 200, result);
          return;
        }
      }
    }

    // PATCH /api/workspace — atomic field-level merge for browser UI & offline edits
    if (segments.length === 1 && segments[0] === 'workspace' && method === 'PATCH') {
      const body = parseJsonBody(await readBody(req));
      if (!body.patch || typeof body.patch !== 'object' || Array.isArray(body.patch)) {
        throw new DomainError('patch object is required', 400);
      }
      const cur = getStore();
      if (!cur.state) {
        return send(res, 409, { error: 'uninitialized', rev: cur.rev, state: null });
      }
      if (body.baseRev !== undefined && !Number.isInteger(body.baseRev)) {
        throw new DomainError('baseRev must be an integer', 400);
      }
      const baseRev = Number.isInteger(body.baseRev) ? body.baseRev : cur.rev;
      if (isWorkspacePatchEmpty(body.patch)) {
        const merged = baseRev !== cur.rev;
        return send(res, 200, { rev: cur.rev, merged, ...(merged ? { state: cur.state } : {}) });
      }
      const prevCounts = blobRefCounts(cur.state?.data);
      const { state, result } = editWorkspace(cur.state, draft => {
        const { rekeyed, reconciled } = applyWorkspacePatch(draft, body.patch);
        return { rekeyed, reconciled, ...sanitizeStateBlobs(draft.data, prevCounts, hasBlob) };
      });
      const { rekeyed, reconciled, changed: blobSanitized, droppedFiles } = result;
      const lite = url.searchParams.get('lite') === '1';
      const merged = baseRev !== cur.rev || rekeyed || blobSanitized || (!lite && Boolean(reconciled));
      const committed = commitState(state);
      const deltas = lite && !merged ? changesSince(baseRev)?.deltas : undefined;
      return send(res, 200, {
        rev: committed.rev,
        merged: merged || (lite && !deltas),
        ...(deltas ? { deltas } : lite ? { state: liteState(committed.state) } : merged ? { state: committed.state } : {}),
        ...(droppedFiles.length ? { droppedFiles } : {}),
      });
    }

    // POST /api/github/pull-requests — idempotently link PRs to KEY-123 tasks & transition status
    if (segments.length === 2 && segments[0] === 'github' && segments[1] === 'pull-requests' && method === 'POST') {
      const body = parseJsonBody(await readBody(req));
      const rawList = Array.isArray(body.pullRequests) ? body.pullRequests : body.pullRequest ? [body.pullRequest] : [body];
      if (!rawList.length) {
        const cur = getStore();
        return send(res, 200, { rev: cur.rev, changed: false, updated: [] });
      }
      const cur = getStore();
      if (!cur.state) {
        return send(res, 409, { error: 'uninitialized', rev: cur.rev });
      }
      const { state, result } = editWorkspace(cur.state, draft =>
        syncGitHubPullRequests(draft.data, rawList, {
          by: resolveActor(draft.data, body.by),
          agent: resolveRequestAgent(req, body),
        }),
      );
      const { changed, updatedTasks } = result;
      const rev = changed ? commitState(state).rev : cur.rev;
      return send(res, 200, {
        rev,
        changed,
        updated: updatedTasks.map(taskFormatter(state.data)),
      });
    }

    // GET /api/search?q=...
    if (segments.length === 1 && segments[0] === 'search' && method === 'GET') {
      const { rev, state } = readView();
      const q = url.searchParams.get('q') || '';
      const requested = Number(url.searchParams.get('limit'));
      const limit = url.searchParams.has('limit') ? Math.max(1, Math.trunc(Number.isFinite(requested) && requested ? requested : 30)) : null;
      const r = searchWorkspace(state.data, q, { limit });
      return send(res, 200, {
        rev,
        query: q,
        tasks: r.tasks.map(taskFormatter(state.data)),
        projects: r.projects.map(p => formatProjectForApi(state, p)),
        people: r.people,
        files: (r.files || []).map(f => formatFileForApi(state.data, f)),
        docs: (r.docs || []).map(doc => formatDocForApi(state.data, doc)),
        comments: r.comments.map(c => enrichComment(state.data, c)),
      });
    }

    // GET /api/activity
    if (segments.length === 1 && segments[0] === 'activity' && method === 'GET') {
      const { rev, state } = readView();
      const d = state.data;
      const projFilter = url.searchParams.get('project');
      const taskFilter = url.searchParams.get('task');
      const limit = Math.min(MAX_FEED_PAGE_SIZE, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      const offset = Math.max(0, Math.trunc(Number(url.searchParams.get('offset')) || 0));
      const agent = url.searchParams.get('agent');
      const pid = projFilter ? requireProject(d, projFilter).id : null;
      const tid = taskFilter ? requireTask(d, taskFilter).id : null;
      const allMatched = [...d.activity]
        .sort(compareFeedRows)
        .filter(a => (!pid || a.project === pid) && (!tid || a.task === tid) && (!agent || a.agent === agent));
      const items = allMatched.slice(offset, offset + limit).map(a => enrichActivity(d, a));
      return send(res, 200, { rev, total: allMatched.length, activity: items });
    }

    // /api/inbox
    if (segments[0] === 'inbox') {
      if (segments.length === 1 && method === 'GET') {
        const { rev, state } = readView();
        const d = state.data;
        const filters = Object.fromEntries(url.searchParams.entries());
        const offset = Math.max(0, Math.trunc(Number(url.searchParams.get('offset')) || 0));
        const limit = Math.min(MAX_FEED_PAGE_SIZE, Math.max(1, Number(url.searchParams.get('limit')) || FEED_PAGE_SIZE));
        const allMatched = queryInbox(d, { ...filters, limit: undefined });
        const sliced = allMatched.slice(offset, offset + limit);
        const list = sliced.map(n => formatNotifForApi(d, n));
        const unreadCount = (d.notifs || []).filter(n => !n.read).length;
        return send(res, 200, { rev, inboxRev, total: allMatched.length, unreadCount, notifications: list });
      }
      if (segments.length === 1 && method === 'POST') {
        const result = await mutate((data, body) => {
          const by = resolveActor(data, body.by);
          const agent = resolveRequestAgent(req, body);
          const taskObj = body.task ? requireTask(data, body.task) : null;
          const projObj = body.project ? requireProject(data, body.project) : null;
          const n = pushNotif(data, {
            type: body.type || (body.needsOwner ? 'blocker' : 'update'),
            by,
            agent,
            task: taskObj,
            project: projObj,
            text: body.text || (body.needsOwner ? 'needs your input on' : 'updated'),
            snippet: body.snippet || '',
          });
          return { notification: formatNotifForApi(data, n) };
        });
        if (result) send(res, 201, result);
        return;
      }
      if (segments.length === 2 && segments[1] === 'read-all' && method === 'POST') {
        const result = await mutate((data, body) => {
          const marked = markAllNotifsRead(data, {
            project: body.project,
            task: body.task,
            type: body.type,
          });
          return { marked, unreadCount: (data.notifs || []).filter(n => !n.read).length };
        });
        if (result) send(res, 200, result);
        return;
      }
      if (segments.length === 2) {
        const notifId = segments[1];
        if (method === 'PATCH') {
          const result = await mutate((data, body) => {
            const n = setNotifRead(data, notifId, body.read !== undefined ? !!body.read : true);
            return { notification: formatNotifForApi(data, n), unreadCount: (data.notifs || []).filter(x => !x.read).length };
          });
          if (result) send(res, 200, result);
          return;
        }
        if (method === 'DELETE') {
          const result = await mutate(data => {
            const removed = deleteNotif(data, notifId);
            return { deleted: removed.id, unreadCount: (data.notifs || []).filter(x => !x.read).length };
          });
          if (result) send(res, 200, result);
          return;
        }
      }
    }

    // /api/projects
    if (segments[0] === 'projects') {
      if (segments.length === 1 && method === 'GET') {
        const { rev, state } = readView();
        const d = state.data;
        const incArch = ['1', 'true', 'all'].includes((url.searchParams.get('archived') || '').toLowerCase());
        const orderedIds = new Set(d.projOrder || []);
        const all = [...(d.projOrder || []).map(id => findProject(d, id)).filter(Boolean), ...d.projects.filter(p => !orderedIds.has(p.id))];
        const list = (incArch ? all : all.filter(p => !p.archived)).map(p => formatProjectForApi(state, p));
        return send(res, 200, { rev, projects: list });
      }
      if (segments.length === 1 && method === 'POST') {
        const result = await mutate((data, body, state) => {
          const p = createProject(data, body, { by: resolveActor(data, body.by), tz: state.prefs?.tz });
          return { project: formatProjectForApi(state, p) };
        });
        if (result) send(res, 201, result);
        return;
      }
      if (segments.length === 2) {
        const ref = segments[1];
        if (method === 'GET') {
          const { rev, state } = readView();
          const d = state.data;
          const p = requireProject(d, ref);
          const tasks = queryTasks(d, { project: p.id, archived: url.searchParams.get('archived') }).map(taskFormatter(d));
          const docs = docsOfProject(d, p.id).map(doc => formatDocForApi(d, doc));
          return send(res, 200, { rev, project: formatProjectForApi(state, p), tasks, docs });
        }
        if (method === 'PATCH') {
          const result = await mutate((data, body, state) => {
            const p = updateProject(data, ref, body, { by: resolveActor(data, body.by) });
            return { project: formatProjectForApi(state, p) };
          });
          if (result) send(res, 200, result);
          return;
        }
        if (method === 'DELETE') {
          const result = await mutate(data => {
            const p = deleteProject(data, ref);
            return { deleted: p.id, key: p.key };
          });
          if (result) send(res, 200, result);
          return;
        }
      }
    }

    // /api/files
    if (segments[0] === 'files') {
      if (segments.length === 1 && method === 'GET') {
        const { rev, state } = readView();
        const d = state.data;
        const filters = Object.fromEntries(url.searchParams.entries());
        const files = queryFiles(d, filters).map(f => formatFileForApi(d, f));
        return send(res, 200, { rev, files });
      }
      if (segments.length === 1 && method === 'POST') {
        const result = await mutate((data, body) => {
          if (body.blobId !== undefined && body.blobId !== null && body.blobId !== '') {
            const bid = normalizeBlobRef(body.blobId);
            if (bid === 'invalid') {
              throw new DomainError('Invalid blobId: expected 64-char sha256 hex', 400);
            }
            if (bid && hasAttachableBlob && !hasAttachableBlob(bid)) {
              throw new DomainError('Blob not found on server; upload via POST /api/blobs first', 409);
            }
          }
          const by = resolveActor(data, body.by);
          const agent = resolveRequestAgent(req, body);
          const rec = attachFileRecord(data, body, { by, agent });
          const t = rec.task ? findTask(data, rec.task) : null;
          return {
            file: formatFileForApi(data, rec),
            task: t ? formatTaskForApi(data, t) : null,
          };
        });
        if (result) send(res, 201, result);
        return;
      }
      if (segments.length === 2 && method === 'DELETE') {
        const fileId = segments[1];
        const result = await mutate((data, body) => {
          const removed = deleteWorkspaceFile(data, fileId, {
            by: resolveActor(data, body.by),
            agent: resolveRequestAgent(req, body),
          });
          return { deleted: removed.id };
        });
        if (result) send(res, 200, result);
        return;
      }
    }

    // /api/docs
    if (segments[0] === 'docs') {
      if (segments.length === 1 && method === 'GET') {
        const { rev, state } = readView();
        const d = state.data;
        const projParam = url.searchParams.get('project');
        const list = projParam ? docsOfProject(d, requireProject(d, projParam).id) : (d.docs || []).slice().sort((a, b) => (b.updated || 0) - (a.updated || 0));
        return send(res, 200, { rev, docs: list.map(doc => formatDocForApi(d, doc)) });
      }
      if (segments.length === 1 && method === 'POST') {
        const result = await mutate((data, body) => {
          const by = resolveActor(data, body.by);
          const agent = resolveRequestAgent(req, body);
          const doc = createDoc(data, body, { by, agent });
          return { doc: formatDocForApi(data, doc) };
        });
        if (result) send(res, 201, result);
        return;
      }
      if (segments.length === 1 && method === 'PUT') {
        const result = await mutate((data, body) => {
          const by = resolveActor(data, body.by);
          const agent = resolveRequestAgent(req, body);
          const { created, doc } = upsertDoc(data, body, { by, agent });
          return { created, doc: formatDocForApi(data, doc) };
        });
        if (result) send(res, result.created ? 201 : 200, result);
        return;
      }
      if (segments.length === 2) {
        const ref = segments[1];
        const projParam = url.searchParams.get('project');
        if (method === 'GET') {
          const { rev, state } = readView();
          const d = state.data;
          const doc = requireDoc(d, ref, projParam);
          return send(res, 200, { rev, doc: formatDocForApi(d, doc) });
        }
        if (method === 'PATCH') {
          const result = await mutate((data, body) => {
            const doc = updateDoc(data, ref, body, {
              project: body.project ?? projParam,
              by: resolveActor(data, body.by),
              agent: resolveRequestAgent(req, body),
            });
            return { doc: formatDocForApi(data, doc) };
          });
          if (result) send(res, 200, result);
          return;
        }
        if (method === 'DELETE') {
          const result = await mutate((data, body) => {
            const removed = deleteDoc(data, ref, {
              project: body.project ?? projParam,
              by: resolveActor(data, body.by),
              agent: resolveRequestAgent(req, body),
            });
            return { deleted: removed.id, slug: removed.slug };
          });
          if (result) send(res, 200, result);
          return;
        }
      }
    }

    // /api/tasks
    if (segments[0] === 'tasks') {
      if (segments.length === 1 && method === 'GET') {
        const { rev, state } = readView();
        const d = state.data;
        const filters = Object.fromEntries(url.searchParams.entries());
        const projects =
          filters.project
            ?.split(',')
            .map(ref => ref.trim())
            .filter(Boolean) || [];
        const opts = { tz: state.prefs?.tz };
        let matches;
        if (projects.length > 1) {
          const ids = new Set(projects.map(ref => requireProject(d, ref).id));
          const includeArchived = ['true', '1', 'all'].includes(filters.archived?.trim().toLowerCase());
          matches = queryTasks(d, { ...filters, project: undefined, limit: undefined, archived: true }, opts).filter(
            t => ids.has(t.project) && (includeArchived || !t.archived),
          );
          if (filters.limit) matches = matches.slice(0, Math.max(1, Number(filters.limit) || 50));
        } else {
          matches = queryTasks(d, { ...filters, project: projects[0] || filters.project }, opts);
        }
        const format = taskFormatter(d);
        const tasks = matches.map(t => {
          if (filters.view !== 'summary') return format(t);
          const item = format({ ...t, desc: '' });
          delete item.desc;
          delete item.descMarkdown;
          delete item.description;
          return item;
        });
        return send(res, 200, { rev, tasks });
      }
      if (segments.length === 1 && method === 'POST') {
        const result = await mutate((data, body) => {
          const by = resolveActor(data, body.by);
          const agent = resolveRequestAgent(req, body);
          if (Array.isArray(body.tasks)) {
            if (!body.tasks.length) throw new DomainError('tasks array cannot be empty');
            const created = body.tasks.map((item, idx) => {
              if (!item || typeof item !== 'object' || Array.isArray(item)) {
                throw new DomainError(`tasks[${idx}] must be an object`, 400);
              }
              return createTask(data, mapApiTaskInput({ ...(body.project ? { project: body.project } : {}), ...item }, { mode: 'create' }), {
                by,
                agent,
                needsOwner: !!(item.needsOwner ?? body.needsOwner),
                sessionId: item.sessionId ?? body.sessionId,
              });
            });
            return { tasks: created.map(taskFormatter(data)) };
          }
          const t = createTask(data, mapApiTaskInput(body, { mode: 'create' }), {
            by,
            agent,
            needsOwner: !!body.needsOwner,
            sessionId: body.sessionId,
          });
          return { task: formatTaskForApi(data, t) };
        });
        if (result) send(res, 201, result);
        return;
      }
      if (segments.length === 1 && method === 'PATCH') {
        const { refs, patch } = parseJsonBody(await readBody(req));
        if (!Array.isArray(refs) || !refs.length) throw new DomainError('refs must be a non-empty array');
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new DomainError('patch object is required');
        const seen = new Set();
        const moved = new Set();
        const results = [];
        for (const [index, ref] of refs.entries()) {
          // Allow other requests and socket closures between items, never between resolution and commit.
          if (index) await setImmediate();
          if (res.destroyed || req.socket.destroyed) return;
          try {
            const cur = mutationBase(patch, { failedRef: ref, results });
            if (!cur) return;
            if (typeof ref !== 'string' || !ref.trim()) throw new DomainError('Task reference must be a non-empty string');
            const current = cur.state?.data ?? createDefaultState().data;
            // Current IDs and keys take precedence over aliases moved earlier in this batch.
            if (moved.has(ref.trim().toUpperCase()) && !resolveTask(current, ref)) continue;
            const task = requireTask(current, ref);
            if (seen.has(task.id)) continue;
            const result = commitMutation(cur, patch, (data, body, state) => patchTask(req, state, findTask(data, task.id), body));
            if (result.task.key !== task.key) moved.add(task.key.toUpperCase());
            seen.add(result.task.id);
            results.push(result);
            if (patch.ifRev !== undefined) patch.ifRev = result.rev;
          } catch (err) {
            const known = err instanceof DomainError;
            if (!known) console.error(err);
            return send(res, known ? err.status : 500, { error: known ? err.message : 'internal', failedRef: ref, rev: getStore().rev, results });
          }
        }
        return send(res, 200, { rev: getStore().rev, results });
      }
      if (segments.length === 2 && segments[1] === 'claim-next' && method === 'POST') {
        const body = parseJsonBody(await readBody(req));
        const cur = mutationBase(body);
        if (!cur) return;
        const agent = resolveRequestAgent(req, body);
        const { state, result: claimed } = editWorkspace(cur.state ?? createDefaultState(), draft =>
          claimNextReadyTask(
            draft.data,
            {
              project: body.project,
              parent: body.parent,
              label: body.label,
              priority: body.priority,
              assignee: body.assignee,
              status: body.status,
            },
            { by: resolveActor(draft.data, body.by), agent, status: body.claimStatus, ttlMs: body.ttlMs, sessionId: body.sessionId },
          ),
        );
        if (!claimed) {
          return send(res, 200, { rev: cur.rev, task: null });
        }
        const committed = commitState(state);
        return send(res, 200, { rev: committed.rev, task: formatTaskForApi(state.data, claimed) });
      }
      if (segments.length === 2) {
        const ref = segments[1];
        if (method === 'GET') {
          const { rev, state } = readView();
          const d = state.data;
          const t = requireTask(d, ref);
          const children = childrenOfTask(d, t.id);
          const format = children.length ? taskFormatter(d) : task => formatTaskForApi(d, task);
          const subIssues = children.map(format);
          const comments = commentsOfTask(d, t.id).map(c => enrichComment(d, c));
          const activity = d.activity
            .filter(a => a.task === t.id)
            .slice(0, 50)
            .map(a => enrichActivity(d, a));
          return send(res, 200, { rev, task: format(t), subIssues, comments, activity });
        }
        if (method === 'PATCH') {
          const result = await mutate((data, body, state) => patchTask(req, state, requireTask(data, ref), body));
          if (result) send(res, 200, result);
          return;
        }
        if (method === 'DELETE') {
          const result = await mutate(data => {
            const t = requireTask(data, ref);
            deleteTasks(data, [t.id]);
            return { deleted: t.id, key: t.key };
          });
          if (result) send(res, 200, result);
          return;
        }
      }
      if (segments.length === 3 && (segments[2] === 'claim' || segments[2] === 'release') && method === 'POST') {
        const taskRef = segments[1];
        const isClaim = segments[2] === 'claim';
        const result = await mutate((data, body) => {
          const by = resolveActor(data, body.by);
          const agent = resolveRequestAgent(req, body);
          if (isClaim) {
            const before = resolveTask(data, taskRef);
            const beforeSnap = before ? JSON.stringify(before) : null;
            const t = claimTask(data, taskRef, {
              by,
              agent,
              force: !!body.force,
              status: body.status,
              assignee: body.assignee,
              ttlMs: body.ttlMs,
              sessionId: body.sessionId,
            });
            const unchanged = beforeSnap !== null && beforeSnap === JSON.stringify(t);
            return { ...(unchanged ? { __unchanged: true } : {}), task: formatTaskForApi(data, t) };
          }
          const t = releaseTask(data, taskRef, {
            by,
            agent,
            status: body.status,
          });
          return { task: formatTaskForApi(data, t) };
        });
        if (result) send(res, 200, result);
        return;
      }

      // /api/tasks/:ref/subtasks[/:subId[/promote]]
      if (segments.length >= 3 && segments[2] === 'subtasks') {
        const taskRef = segments[1];
        if (segments.length === 3 && method === 'POST') {
          const result = await mutate((data, body) => {
            const sub = addSubtask(data, taskRef, body, { by: resolveActor(data, body.by), agent: resolveRequestAgent(req, body) });
            const t = requireTask(data, taskRef);
            return { subtask: sub, task: formatTaskForApi(data, t) };
          });
          if (result) send(res, 201, result);
          return;
        }
        if (segments.length === 4) {
          const subRef = segments[3];
          if (method === 'PATCH') {
            const result = await mutate((data, body, state) => {
              const sub = updateSubtask(data, taskRef, subRef, body, {
                tz: state.prefs?.tz,
                by: resolveActor(data, body.by),
                agent: resolveRequestAgent(req, body),
              });
              const t = requireTask(data, taskRef);
              return { subtask: sub, task: formatTaskForApi(data, t) };
            });
            if (result) send(res, 200, result);
            return;
          }
          if (method === 'DELETE') {
            const result = await mutate(data => {
              const sub = removeSubtask(data, taskRef, subRef);
              const t = requireTask(data, taskRef);
              return { deleted: sub.id, task: formatTaskForApi(data, t) };
            });
            if (result) send(res, 200, result);
            return;
          }
        }
        if (segments.length === 5 && segments[4] === 'promote' && method === 'POST') {
          const subRef = segments[3];
          const result = await mutate((data, body) => {
            const promoted = promoteSubtask(data, taskRef, subRef, {
              by: resolveActor(data, body.by),
              agent: resolveRequestAgent(req, body),
            });
            const parent = requireTask(data, taskRef);
            return {
              task: formatTaskForApi(data, promoted),
              parentTask: formatTaskForApi(data, parent),
            };
          });
          if (result) send(res, 201, result);
          return;
        }
      }

      // /api/tasks/:ref/comments[/:commentId]
      if (segments.length >= 3 && segments[2] === 'comments') {
        const taskRef = segments[1];
        if (segments.length === 3 && method === 'GET') {
          const { rev, state } = readView();
          const d = state.data;
          const t = requireTask(d, taskRef);
          return send(res, 200, { rev, comments: commentsOfTask(d, t.id).map(c => enrichComment(d, c)) });
        }
        if (segments.length === 3 && method === 'POST') {
          const result = await mutate((data, body) => {
            const c = addComment(data, taskRef, body.text, {
              by: resolveActor(data, body.by),
              agent: resolveRequestAgent(req, body),
              needsOwner: !!body.needsOwner,
            });
            const t = requireTask(data, taskRef);
            return { comment: enrichComment(data, c), task: formatTaskForApi(data, t) };
          });
          if (result) send(res, 201, result);
          return;
        }
        if (segments.length === 4 && method === 'PATCH') {
          const result = await mutate((data, body) => {
            const updated = updateComment(
              data,
              taskRef,
              segments[3],
              { text: body.text, needsOwner: body.needsOwner },
              { by: resolveActor(data, body.by), agent: resolveRequestAgent(req, body) },
            );
            return { comment: enrichComment(data, updated) };
          });
          if (result) send(res, 200, result);
          return;
        }
        if (segments.length === 4 && method === 'DELETE') {
          const commentId = segments[3];
          const result = await mutate(data => {
            const t = requireTask(data, taskRef);
            const existing = commentsOfTask(data, t.id).find(c => c.id === commentId);
            if (!existing) throw new DomainError(`Comment not found on ${t.key}: ${commentId}`, 404);
            deleteComment(data, commentId);
            return { deleted: commentId };
          });
          if (result) send(res, 200, result);
          return;
        }
      }
    }

    // Convenience lookup: GET /api/resolve/:ref resolves either project key/id or task key/id
    if (segments.length === 2 && segments[0] === 'resolve' && method === 'GET') {
      const { rev, state } = readView();
      const d = state.data;
      const ref = segments[1];
      const t = resolveTask(d, ref);
      if (t) return send(res, 200, { rev, kind: 'task', task: formatTaskForApi(d, t) });
      const p = resolveProject(d, ref);
      if (p) return send(res, 200, { rev, kind: 'project', project: formatProjectForApi(state, p) });
      return send(res, 404, { error: `Not found: ${ref}` });
    }

    return send(res, 404, { error: 'not found' });
  } catch (err) {
    if (err instanceof DomainError) {
      return send(res, err.status || 400, { error: err.message });
    }
    throw err;
  }
}
