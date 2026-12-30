import { PRIOS, PSTAT, STATUSES } from '../src/core/constants.js';
import { deleteNotif, formatNotifForApi, markAllNotifsRead, pushNotif, queryInbox, setNotifRead } from '../src/core/domain/activity.js';
import { DomainError, isPlainObject } from '../src/core/domain/base.js';
import { isWorkspacePatchEmpty } from '../src/core/domain/diff.js';
import {
  attachFileRecord,
  createDoc,
  deleteDoc,
  deleteWorkspaceFile,
  docsOfProject,
  formatDocForApi,
  formatFileForApi,
  queryFiles,
  requireDoc,
  updateDoc,
  upsertDoc,
} from '../src/core/domain/files.js';
import { syncGitHubPullRequests } from '../src/core/domain/github.js';
import {
  createLabel,
  deleteLabel,
  ensureLabels,
  ensureTeams,
  findTask,
  requireProject,
  requireTask,
  resolveProject,
  resolveTask,
  updateLabel,
} from '../src/core/domain/lookups.js';
import { applyWorkspacePatch } from '../src/core/domain/merge.js';
import { createProject, deleteProject, updateProject } from '../src/core/domain/projects.js';
import { formatProjectForApi, formatTaskForApi, queryTasks, searchWorkspace, taskFormatter } from '../src/core/domain/query.js';
import {
  actorOpts,
  bool,
  countUnread,
  enrichActivity,
  enrichComment,
  nonNegInt,
  optStr,
  orderedProjects,
  parseJsonBody,
  parseNonNegRev,
  positiveInt,
  readTz,
  resolveActor,
} from './api-input.js';
import { blobRefCounts, normalizeBlobRef, sanitizeStateBlobs } from './blobs.js';
import { FEED_PAGE_SIZE, MAX_FEED_PAGE_SIZE, compareFeedRows, liteState } from './sqlite-deltas.js';
import { editWorkspace } from './workspace-draft.js';

/**
 * @import { WorkspaceData } from '../types/fork-domain.js';
 * @import { ApiCtx, ApiRequest, Body } from './api-input.js';
 * @import { CommittedSnapshot } from './sqlite-deltas.js';
 */

/** @param {ApiCtx} ctx @param {number} baseRev @param {number} curRev @param {CommittedSnapshot} committed @param {{ rekeyed: boolean; reconciled: boolean; changed: boolean; droppedFiles: string[] }} result */
function patchResult(ctx, baseRev, curRev, committed, result) {
  const lite = ctx.url.searchParams.get('lite') === '1';
  const merged = baseRev !== curRev || result.rekeyed || result.changed || (!lite && result.reconciled);
  const changes = lite && !merged ? ctx.changesSince(baseRev, committed.rev) : null;
  const deltas = changes && 'deltas' in changes ? changes.deltas : undefined;
  /** @type {Body} */
  const payload = { rev: committed.rev, merged: merged || (lite && !deltas) };
  if (deltas) {
    payload['deltas'] = deltas;
  } else if (lite) {
    payload['state'] = liteState(committed.state);
  } else if (merged) {
    payload['state'] = committed.state;
  }
  if (result.droppedFiles.length > 0) {
    payload['droppedFiles'] = result.droppedFiles;
  }
  return payload;
}

/** @param {ApiCtx} ctx @returns {Promise<void>} */
async function handleWorkspacePatch(ctx) {
  const body = parseJsonBody(await ctx.readBody());
  const patchObj = body['patch'];
  if (!isPlainObject(patchObj)) {
    throw new DomainError('patch object is required', 400);
  }
  const cur = ctx.getStore();
  if (!cur.state) {
    ctx.send(409, { error: 'uninitialized', rev: cur.rev, state: null });
    return;
  }
  const baseRev = body['baseRev'] !== undefined ? parseNonNegRev(body['baseRev'], 'baseRev') : cur.rev;
  if (isWorkspacePatchEmpty(patchObj)) {
    const merged = baseRev !== cur.rev;
    ctx.replyUnchanged(200, { rev: cur.rev, merged, ...(merged ? { state: cur.state } : {}) });
    return;
  }
  const prevCounts = blobRefCounts(cur.state.data);
  const { state, result } = editWorkspace(cur.state, draft => {
    const { rekeyed, reconciled } = applyWorkspacePatch(draft, patchObj);
    return { rekeyed, reconciled, ...sanitizeStateBlobs(draft.data, prevCounts, ctx.hasBlob) };
  });
  ctx.replyCommit(state, 200, committed => patchResult(ctx, baseRev, cur.rev, committed, result));
}

/** @param {ApiCtx} ctx @param {string[]} segments @returns {Promise<boolean>} */
export async function handleWorkspace(ctx, segments) {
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
        teams: ensureTeams(d),
        projects: orderedProjects(d)
          .filter(p => p.archived !== true)
          .map(p => formatProjectForApi(state, p)),
        vocab: {
          statuses: STATUSES,
          priorities: PRIOS,
          labels: ensureLabels(d).map(l => ({ id: l.id, name: l.name, color: l.c })),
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
export async function handleLabels(ctx, segments) {
  const ref = segments[1];
  if (segments.length === 1) {
    if (ctx.method === 'GET') {
      return ctx.replyGet(({ rev, state }) => ({ rev, labels: ensureLabels(state.data) }));
    }
    return ctx.method === 'POST' ? ctx.replyMutate(201, (d, b) => ({ label: createLabel(d, b), labels: ensureLabels(d) })) : false;
  }
  if (segments.length !== 2 || ref === undefined) {
    return false;
  }
  if (ctx.method === 'PATCH') {
    return ctx.replyMutate(200, (d, b) => ({ label: updateLabel(d, ref, b), labels: ensureLabels(d) }));
  }
  return ctx.method === 'DELETE'
    ? ctx.replyMutate(200, (d, _b, s) => ({ deleted: deleteLabel(d, ref, { views: s.views }).id, labels: ensureLabels(d) }))
    : false;
}

/** @param {ApiCtx} ctx @returns {Promise<true>} */
export async function handleGitHubPullRequests(ctx) {
  const body = parseJsonBody(await ctx.readBody());
  const rawList = Array.isArray(body['pullRequests']) ? body['pullRequests'] : [body['pullRequest'] ?? body];
  const cur = ctx.getStore();
  if (rawList.length === 0) {
    ctx.replyUnchanged(200, { rev: cur.rev, changed: false, updated: [] });
    return true;
  }
  if (!cur.state) {
    ctx.send(409, { error: 'uninitialized', rev: cur.rev });
    return true;
  }
  const { state, result } = editWorkspace(cur.state, draft => syncGitHubPullRequests(draft.data, rawList, actorOpts(draft.data, body, ctx.req)));
  const updated = result.updatedTasks.map(taskFormatter(state.data));
  if (result.changed) {
    ctx.replyCommit(state, 200, ({ rev }) => ({ rev, changed: true, updated }));
  } else {
    ctx.replyUnchanged(200, { rev: cur.rev, changed: false, updated });
  }
  return true;
}

/** @param {ApiCtx} ctx @returns {true} */
export function handleSearch(ctx) {
  return ctx.replyGet(({ rev, state }) => {
    const q = ctx.url.searchParams.get('q') ?? '';
    const rawLimit = ctx.url.searchParams.get('limit');
    const limit = rawLimit !== null && rawLimit.trim() !== '' ? positiveInt(rawLimit, 30, 'limit') : null;
    const r = searchWorkspace(state.data, q, { limit });
    return {
      rev,
      query: q,
      tasks: r.tasks.map(taskFormatter(state.data)),
      projects: r.projects.map(p => formatProjectForApi(state, p)),
      people: r.people,
      files: r.files.map(f => formatFileForApi(state.data, f)),
      docs: r.docs.map(doc => formatDocForApi(state.data, doc)),
      comments: r.comments.map(c => enrichComment(state.data, c)),
    };
  });
}

/** @param {ApiCtx} ctx @returns {true} */
export function handleActivity(ctx) {
  return ctx.replyGet(({ rev, state }) => {
    const d = state.data;
    const projFilter = ctx.url.searchParams.get('project');
    const taskFilter = ctx.url.searchParams.get('task');
    const limit = Math.min(MAX_FEED_PAGE_SIZE, positiveInt(ctx.url.searchParams.get('limit'), 50, 'limit'));
    const offset = nonNegInt(ctx.url.searchParams.get('offset'), 'offset');
    const agent = ctx.url.searchParams.get('agent');
    const pid = projFilter !== null && projFilter !== '' ? requireProject(d, projFilter).id : null;
    const tid = taskFilter !== null && taskFilter !== '' ? requireTask(d, taskFilter).id : null;
    const allMatched = [...(Array.isArray(d.activity) ? d.activity : [])]
      .sort(compareFeedRows)
      .filter(a => (pid === null || a.project === pid) && (tid === null || a.task === tid) && (agent === null || agent === '' || a.agent === agent));
    return { rev, total: allMatched.length, activity: allMatched.slice(offset, offset + limit).map(a => enrichActivity(d, a)) };
  });
}

/** @param {Body} body @returns {Record<string, string>} */
function readAllInboxFilters(body) {
  /** @type {Record<string, string>} */
  const filters = {};
  for (const key of ['project', 'task', 'type']) {
    const val = body[key];
    if (val === undefined) {
      continue;
    }
    if (typeof val !== 'string') {
      throw new DomainError(`${key} must be a string`, 400);
    }
    filters[key] = val;
  }
  return filters;
}

/** @param {ApiCtx} ctx @param {string[]} segments @returns {Promise<boolean>} */
export async function handleInbox(ctx, segments) {
  if (segments.length === 1 && ctx.method === 'GET') {
    return ctx.replyGet(({ rev, state }) => {
      const d = state.data;
      const filters = Object.fromEntries(ctx.url.searchParams.entries());
      const offset = nonNegInt(ctx.url.searchParams.get('offset'), 'offset');
      const limit = Math.min(MAX_FEED_PAGE_SIZE, positiveInt(ctx.url.searchParams.get('limit'), FEED_PAGE_SIZE, 'limit'));
      const allMatched = queryInbox(d, { ...filters, limit: undefined });
      return {
        rev,
        inboxRev: ctx.inboxRev,
        total: allMatched.length,
        unreadCount: countUnread(d),
        notifications: allMatched.slice(offset, offset + limit).map(n => formatNotifForApi(d, n)),
      };
    });
  }
  if (segments.length === 1 && ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body) => {
      const taskRef = optStr(body['task']);
      const projRef = optStr(body['project']);
      const needsOwner = bool(body['needsOwner'], 'needsOwner');
      const n = pushNotif(data, {
        type: optStr(body['type']) ?? (needsOwner ? 'blocker' : 'update'),
        ...actorOpts(data, body, ctx.req),
        task: taskRef !== undefined && taskRef !== '' ? requireTask(data, taskRef) : null,
        project: projRef !== undefined && projRef !== '' ? requireProject(data, projRef) : null,
        text: optStr(body['text']) ?? (needsOwner ? 'needs your input on' : 'updated'),
        snippet: optStr(body['snippet']) ?? '',
      });
      return { notification: n ? formatNotifForApi(data, n) : null };
    });
  }
  const second = segments[1];
  if (segments.length === 2 && second === 'read-all' && ctx.method === 'POST') {
    return ctx.replyMutate(200, (data, body) => ({
      marked: markAllNotifsRead(data, readAllInboxFilters(body)),
      unreadCount: countUnread(data),
    }));
  }
  if (segments.length === 2 && second !== undefined && ctx.method === 'PATCH') {
    return ctx.replyMutate(200, (data, body) => ({
      notification: formatNotifForApi(data, setNotifRead(data, second, body['read'] === undefined ? true : bool(body['read'], 'read'))),
      unreadCount: countUnread(data),
    }));
  }
  if (segments.length === 2 && second !== undefined && ctx.method === 'DELETE') {
    return ctx.replyMutate(200, data => ({ deleted: deleteNotif(data, second).id, unreadCount: countUnread(data) }));
  }
  return false;
}

/** @param {ApiCtx} ctx @param {string[]} segments @returns {Promise<boolean>} */
export async function handleProjects(ctx, segments) {
  if (segments.length === 1 && ctx.method === 'GET') {
    return ctx.replyGet(({ rev, state }) => {
      const incArch = ['1', 'true', 'all'].includes((ctx.url.searchParams.get('archived') ?? '').toLowerCase());
      const all = orderedProjects(state.data);
      return { rev, projects: (incArch ? all : all.filter(p => p.archived !== true)).map(p => formatProjectForApi(state, p)) };
    });
  }
  if (segments.length === 1 && ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body, state) => ({
      project: formatProjectForApi(state, createProject(data, body, { by: resolveActor(data, body['by']), tz: readTz(state.prefs) })),
    }));
  }
  const ref = segments[1];
  if (segments.length === 2 && ref !== undefined) {
    if (ctx.method === 'GET') {
      return ctx.replyGet(({ rev, state }) => {
        const d = state.data;
        const p = requireProject(d, ref);
        const archived = ctx.url.searchParams.get('archived');
        return {
          rev,
          project: formatProjectForApi(state, p),
          tasks: queryTasks(d, { project: p.id, ...(archived !== null ? { archived } : {}) }).map(taskFormatter(d)),
          docs: docsOfProject(d, p.id).map(doc => formatDocForApi(d, doc)),
        };
      });
    }
    if (ctx.method === 'PATCH') {
      return ctx.replyMutate(200, (data, body, state) => ({
        project: formatProjectForApi(state, updateProject(data, ref, body, { by: resolveActor(data, body['by']) })),
      }));
    }
    if (ctx.method === 'DELETE') {
      return ctx.replyMutate(200, (data, _body, state) => {
        const p = deleteProject(data, ref, { views: state.views });
        return { deleted: p.id, key: p.key };
      });
    }
  }
  return false;
}

/** @param {ApiCtx} ctx @param {string[]} segments @returns {Promise<boolean>} */
export async function handleFiles(ctx, segments) {
  if (segments.length === 1 && ctx.method === 'GET') {
    return ctx.replyGet(({ rev, state }) => ({
      rev,
      files: queryFiles(state.data, Object.fromEntries(ctx.url.searchParams.entries())).map(f => formatFileForApi(state.data, f)),
    }));
  }
  if (segments.length === 1 && ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body) => {
      const rawBlobId = body['blobId'];
      if (rawBlobId !== undefined && rawBlobId !== null && rawBlobId !== '') {
        const bid = normalizeBlobRef(rawBlobId);
        if (bid === 'invalid') {
          throw new DomainError('Invalid blobId: expected 64-char sha256 hex', 400);
        }
        if (bid !== null && ctx.hasAttachableBlob && !ctx.hasAttachableBlob(bid)) {
          throw new DomainError('Blob not found on server; upload via POST /api/blobs first', 409);
        }
      }
      const rec = attachFileRecord(data, body, actorOpts(data, body, ctx.req));
      const t = typeof rec.task === 'string' && rec.task !== '' ? findTask(data, rec.task) : null;
      return { file: formatFileForApi(data, rec), task: t ? formatTaskForApi(data, t) : null };
    });
  }
  const fileId = segments[1];
  if (segments.length === 2 && fileId !== undefined && ctx.method === 'DELETE') {
    return ctx.replyMutate(200, (data, body) => ({ deleted: deleteWorkspaceFile(data, fileId, actorOpts(data, body, ctx.req)).id }));
  }
  return false;
}

/** @param {Body} body @param {string | null} projParam @param {WorkspaceData} data @param {ApiRequest} req */
const docActorOpts = (body, projParam, data, req) => {
  const project = optStr(body['project']) ?? (projParam !== null && projParam !== '' ? projParam : undefined);
  return { ...(project !== undefined ? { project } : {}), ...actorOpts(data, body, req) };
};

/** @param {ApiCtx} ctx @param {string} ref @returns {Promise<boolean>} */
async function handleDocItem(ctx, ref) {
  const projParam = ctx.url.searchParams.get('project');
  if (ctx.method === 'GET') {
    return ctx.replyGet(({ rev, state }) => ({ rev, doc: formatDocForApi(state.data, requireDoc(state.data, ref, projParam)) }));
  }
  if (ctx.method === 'PATCH') {
    return ctx.replyMutate(200, (data, body) => ({
      doc: formatDocForApi(data, updateDoc(data, ref, body, docActorOpts(body, projParam, data, ctx.req))),
    }));
  }
  if (ctx.method === 'DELETE') {
    return ctx.replyMutate(200, (data, body) => {
      const removed = deleteDoc(data, ref, docActorOpts(body, projParam, data, ctx.req));
      return { deleted: removed.id, slug: removed.slug };
    });
  }
  return false;
}

/** @param {ApiCtx} ctx @param {string[]} segments @returns {Promise<boolean>} */
export async function handleDocs(ctx, segments) {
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
          ? docsOfProject(d, requireProject(d, projParam).id)
          : docs.slice().sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
      return { rev, docs: list.map(doc => formatDocForApi(d, doc)) };
    });
  }
  if (ctx.method === 'POST') {
    return ctx.replyMutate(201, (data, body) => ({ doc: formatDocForApi(data, createDoc(data, body, actorOpts(data, body, ctx.req))) }));
  }
  if (ctx.method === 'PUT') {
    return ctx.replyMutate(
      result => (result['created'] === true ? 201 : 200),
      (data, input) => {
        const { created, doc } = upsertDoc(data, input, actorOpts(data, input, ctx.req));
        return { created, doc: formatDocForApi(data, doc) };
      },
    );
  }
  return false;
}

/** @param {ApiCtx} ctx @param {string[]} segments @returns {boolean} */
export function handleResolve(ctx, segments) {
  const ref = segments[1];
  if (segments.length !== 2 || ref === undefined || ctx.method !== 'GET') {
    return false;
  }
  const { rev, state } = ctx.readView();
  const t = resolveTask(state.data, ref);
  if (t) {
    ctx.send(200, { rev, kind: 'task', task: formatTaskForApi(state.data, t) });
    return true;
  }
  const p = resolveProject(state.data, ref);
  ctx.send(p ? 200 : 404, p ? { rev, kind: 'project', project: formatProjectForApi(state, p) } : { error: `Not found: ${ref}` });
  return true;
}
