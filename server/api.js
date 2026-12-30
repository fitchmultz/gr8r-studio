/* Domain REST API for Gr8r Studio: atomic project, task, subtask, comment,
   activity, and search operations backed by src/core/domain/. */
import { DomainError, createDefaultState } from '../src/core/domain/base.js';
import { parseJsonBody, parseNonNegRev } from './api-input.js';
import {
  handleActivity,
  handleDocs,
  handleFiles,
  handleGitHubPullRequests,
  handleInbox,
  handleLabels,
  handleProjects,
  handleResolve,
  handleSearch,
  handleWorkspace,
} from './api-resources.js';
import { handleTasks } from './api-tasks.js';
import { IdempotencyConflictError, StaleRevisionError, retryStale } from './sqlite-deltas.js';
import { editWorkspace } from './workspace-draft.js';

/**
 * @import { ApiCtx, ApiRequest, ApiResponse, Body, ViewSnapshot } from './api-input.js';
 * @import { ChangesResult, CommitState, IdempotentWrite, Replay, StoreSnapshot } from './sqlite-deltas.js';
 */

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
    return { rev: cur.rev, initialized: cur.state !== null, state: cur.state ? { ...cur.state, data: { ...cur.state.data } } : createDefaultState() };
  };
  /** @param {Body} body @param {Body} [progress] @returns {StoreSnapshot | null} */
  const mutationBase = (body, progress) => {
    const cur = getStore();
    if (body['ifRev'] !== undefined) {
      const ifRev = parseNonNegRev(body['ifRev'], 'ifRev');
      if (ifRev !== cur.rev) {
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
        const base = cur.state ?? createDefaultState();
        const { state, result } = editWorkspace(base, draft => fn(draft.data, body, draft));
        const code = typeof status === 'function' ? status(result) : status;
        if (state === base) {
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
    if (err instanceof DomainError || err instanceof StaleRevisionError) {
      ctx.send(err.status !== 0 ? err.status : 400, { error: err.message });
      return;
    }
    throw err;
  }
}
