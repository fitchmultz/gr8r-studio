import { rowsOf, DomainError, isPlainObject, optionalBoolean } from '../src/core/domain/base.js';
import { findMember, findProject, findTask, resolveMember } from '../src/core/domain/lookups.js';
import { normalizeAgentName } from '../src/core/domain/validation.js';
import { normalizeBlobRef } from './blobs.js';
import { hasUnsafeOwnKeys } from './sqlite-deltas.js';

/**
 * @import { WorkspaceActivity, WorkspaceComment, WorkspaceData, WorkspaceProject, WorkspaceState } from '../types/fork-domain.js';
 * @import { ChangesResult, CommitState, CommittedSnapshot, StoreSnapshot } from './sqlite-deltas.js';
 */

/**
 * @typedef {Record<string, unknown>} Body
 * @typedef {{ method?: string | undefined; headers?: Record<string, string | string[] | undefined> | undefined; socket?: { destroyed?: boolean | undefined } | undefined }} ApiRequest
 * @typedef {{ destroyed?: boolean | undefined }} ApiResponse
 * @typedef {{ rev: number; initialized: boolean; state: WorkspaceState }} ViewSnapshot
 * @typedef {(data: WorkspaceData, body: Body, draft: WorkspaceState) => Body} MutateFn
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
 *   replyMutate: (status: number | ((result: Body) => number), fn: MutateFn) => Promise<true>;
 *   replyGet: (fn: (view: ViewSnapshot) => unknown) => true;
 * }} ApiCtx
 */

/** @param {unknown} v @returns {string | undefined} */
export const optStr = v => (typeof v === 'string' ? v : undefined);
/** @param {unknown} v @returns {string | null} */
export const nullStr = v => (typeof v === 'string' ? v : null);

/** @param {unknown} v @param {string} [name] @returns {boolean} */
export function bool(v, name = 'field') {
  return optionalBoolean(v, name) ?? false;
}

/** @param {unknown} raw @param {ApiCtx['hasAttachableBlob']} hasAttachableBlob @returns {string | null} */
export function requireAttachableBlob(raw, hasAttachableBlob) {
  const id = normalizeBlobRef(raw);
  if (id === 'invalid') {
    throw new DomainError('Invalid blobId: expected 64-char sha256 hex', 400);
  }
  if (id !== null && hasAttachableBlob && !hasAttachableBlob(id)) {
    throw new DomainError('Blob not found on server; upload via POST /api/blobs first', 409);
  }
  return id;
}

/** @param {unknown} v @returns {number | null | undefined} */
export function parseTtlMs(v) {
  if (v !== undefined && v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) {
    throw new DomainError('ttlMs must be a positive number of milliseconds');
  }
  return v;
}

/** @param {unknown} v @returns {string | undefined} */
export function filterStr(v) {
  if (v === undefined || v === null) {
    return;
  }
  if (typeof v === 'string') {
    return v;
  }
  return typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' ? String(v) : JSON.stringify(v);
}

/** @param {string | null} raw @param {number} fallback @param {string} [name] @returns {number} */
export function positiveInt(raw, fallback, name = 'limit') {
  if (raw === null || raw.trim() === '') {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new DomainError(`${name} must be a positive integer`, 400);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new DomainError(`${name} must be a positive integer`, 400);
  }
  return parsed;
}

/** @param {string | null} raw @param {string} [name] @returns {number} */
export function nonNegInt(raw, name = 'offset') {
  if (raw === null || raw.trim() === '') {
    return 0;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new DomainError(`${name} must be a non-negative integer`, 400);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new DomainError(`${name} must be a non-negative integer`, 400);
  }
  return parsed;
}

/** @param {unknown} v @param {string} name @returns {number} */
export function parseNonNegRev(v, name) {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw new DomainError(`${name} must be a non-negative integer`, 400);
  }
  return v;
}

/** @param {WorkspaceData} d @returns {number} */
export const countUnread = d => rowsOf(d.notifs).filter(n => n.read !== true).length;
/** @param {WorkspaceState['prefs'] | null | undefined} prefs @returns {string | undefined} */
export const readTz = prefs => (prefs ? prefs.tz : undefined);
/** @param {Partial<WorkspaceData>} data @returns {WorkspaceData['notifPrefs'] | undefined} */
export const readNotifPrefs = data => (isPlainObject(data.notifPrefs) ? data.notifPrefs : undefined);

/** @param {WorkspaceData} data @param {unknown} rawBy @returns {string} */
export const resolveActor = (data, rawBy) =>
  rawBy === undefined || rawBy === null || rawBy === '' ? data.me : (resolveMember(data, typeof rawBy === 'string' ? rawBy : null) ?? data.me);

/** @param {ApiRequest} req @param {Body | null} [body] @returns {string | null} */
export function resolveRequestAgent(req, body) {
  if (body && body['agent'] !== undefined) {
    return normalizeAgentName(body['agent']);
  }
  const hdr = req.headers?.['x-gr8r-agent'];
  const raw = (Array.isArray(hdr) ? hdr[0] : hdr) ?? '';
  try {
    return normalizeAgentName(decodeURIComponent(raw));
  } catch {
    return normalizeAgentName(raw);
  }
}

/** @param {WorkspaceData} data @param {Body} body @param {ApiRequest} req @returns {{ by: string; agent: string | null }} */
export const actorOpts = (data, body, req) => ({ by: resolveActor(data, body['by']), agent: resolveRequestAgent(req, body) });

/** @param {WorkspaceData} data @param {unknown} id @returns {string | null} */
export const memberName = (data, id) => (typeof id === 'string' ? (findMember(data, id)?.name ?? null) : null);

/** @param {WorkspaceData} data @param {WorkspaceComment} c @returns {WorkspaceComment & { byName: string | null; taskKey: string | null }} */
export const enrichComment = (data, c) => ({ ...c, byName: memberName(data, c.by), taskKey: findTask(data, c.task)?.key ?? null });

/**
 * @param {WorkspaceData} data
 * @param {WorkspaceActivity} a
 * @returns {WorkspaceActivity & {
 *   byName: string | null;
 *   taskKey: string | null;
 *   taskTitle: string | null;
 *   projectKey: string | null;
 *   projectName: string | null;
 * }}
 */
export function enrichActivity(data, a) {
  const t = typeof a.task === 'string' && a.task !== '' ? findTask(data, a.task) : null;
  const projectId = typeof a.project === 'string' && a.project !== '' ? a.project : t?.project;
  const p = projectId !== undefined ? findProject(data, projectId) : null;
  return {
    ...a,
    byName: memberName(data, a.by),
    taskKey: t?.key ?? null,
    taskTitle: t?.title ?? null,
    projectKey: p?.key ?? null,
    projectName: p?.name ?? null,
  };
}

/** @param {string} raw @returns {Body} */
export function parseJsonBody(raw) {
  if (raw.trim() === '') {
    return {};
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new DomainError('invalid body', 400);
    }
    throw err;
  }
  if (!isPlainObject(parsed)) {
    throw new DomainError('Request body must be a JSON object', 400);
  }
  if (hasUnsafeOwnKeys(parsed)) {
    throw new DomainError('Request body contains disallowed key', 400);
  }
  return parsed;
}

/** @param {WorkspaceData} d @returns {WorkspaceProject[]} */
export function orderedProjects(d) {
  const projOrder = rowsOf(d.projOrder);
  const projects = rowsOf(d.projects);
  const orderedIds = new Set(projOrder);
  const ordered = projOrder.map(id => findProject(d, id)).filter(p => p !== null);
  return [...ordered, ...projects.filter(p => !orderedIds.has(p.id))];
}
