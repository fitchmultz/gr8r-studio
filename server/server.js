/* Self-hosted server for Gr8r Studio: serves the built app and keeps the
   authoritative synced workspace state. See README "Self-hosting".

   GR8R_TOKEN=<secret> npm start
   Environment: PORT (4180), HOST (127.0.0.1), GR8R_TOKEN (required),
   GR8R_TRUST_BOOTSTRAP (tailnet | none | always), GR8R_GITHUB_WEBHOOK_SECRET (optional),
   GR8R_DATA (state file), DIST (static directory). */
import { createServer } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pipeline, Readable } from 'node:stream';
import { constants, createGzip, createBrotliCompress } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PCOLORS, PR, PSTAT, ST, VIEW_FILTER_FIELD_KEYS, VIEW_GROUP_LABELS, VIEW_MODES, VIEW_SORT_LABELS } from '../src/core/constants.js';
import { DomainError, RECUR_DAYS, UNSAFE_OBJECT_IDS, isPlainObject, isTaskPrUrl, taskFormatter, syncGitHubPullRequests } from '../src/core/domain.js';
import { handleDomainApi, resolveRequestAgent } from './api.js';
import { writeFileAtomic } from './atomic-file.js';
import {
  SAFE_INLINE_BLOB_MIMES,
  blobRefCounts,
  buildBlobDisposition,
  createBlobStore,
  resolveBlobMime,
  resolveUploadNameAndMime,
  sanitizeStateBlobs,
} from './blobs.js';
import { IdempotencyConflictError, liteState, parseReplayRequest, SqliteWorkspaceStore, StaleRevisionError, WORKSPACE_TABLES } from './store-sqlite.js';
import { editWorkspace } from './workspace-draft.js';

/**
 * @import { IncomingMessage, Server, ServerResponse } from 'node:http';
 * @import { WorkspaceState } from '../types/fork-domain.js';
 * @import { CommitOptions, CommittedSnapshot, IdempotentWrite, Replay, StoreSnapshot } from './store-sqlite.js';
 */

/**
 * @typedef {Record<string, unknown>} PlainRecord
 * @typedef {{ socket?: { remoteAddress?: string | undefined } | undefined; headers: Record<string, string | string[] | undefined> }} RequestLike
 * @typedef {{
 *   port?: number | undefined;
 *   host?: string | undefined;
 *   token: string;
 *   dataFile?: string | undefined;
 *   distDir?: string | undefined;
 *   trustBootstrap?: string | undefined;
 *   webhookSecret?: string | undefined;
 *   maxBlobBytes?: number | undefined;
 *   blobLeaseMs?: number | undefined;
 *   blobDeleteGraceMs?: number | undefined;
 * }} ServerOptions
 * @typedef {{ server: Server; port: number; dataFile: string; distDir: string; close: () => Promise<void> }} RunningServer
 * @typedef {{ 'content-type': string; 'content-length': number; 'cache-control': string; 'x-gr8r-rev': string; 'x-gr8r-sha256': string }} BackupHeaders
 * @typedef {{ rev: number; dir: string; file: string; headers: Promise<BackupHeaders>; readers: number }} ActiveBackup
 * @typedef {(res: ServerResponse, code: number, body: unknown, type?: string, extra?: Record<string, string | number>) => void} SendFn
 * @typedef {{ s?: readonly string[]; ns?: readonly string[]; b?: readonly string[]; n?: readonly string[]; nn?: readonly string[]; sa?: readonly string[] }} RowSchema
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
/* The workspace blob is ~100 KB; 10 MB bounds request memory while leaving room to grow. */
const MAX_BODY = 10 * 1024 * 1024;
// Original JSON may double when escaped, plus room for the request path and envelope.
const MAX_REPLAY_BODY = MAX_BODY * 2 + 64 * 1024;
/* Binary attachments (screenshots, recordings, PDFs) are stored out-of-line on disk up to 50 MB. */
const MAX_BLOB_BYTES = 50 * 1024 * 1024;
const PENDING_BLOB_TTL_MS = 5 * 60 * 1000;
const DELETE_GRACE_TTL_MS = 30 * 1000;
const DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DELIVERIES = 2048;
const idempotencyCapabilities = { idempotencyKeys: true, idempotencyReplayOnly: true };
const SAFE_KEY_RE = /^[A-Za-z0-9_-]{1,32}$/;
const VIEW_FILTER_FIELDS = new Set(VIEW_FILTER_FIELD_KEYS);
const VIEW_MODE_SET = new Set(VIEW_MODES);
/** @type {Readonly<Record<string, string>>} */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
  '.woff2': 'font/woff2',
};
const TAILNET_IPS = new net.BlockList();
TAILNET_IPS.addSubnet('100.64.0.0', 10, 'ipv4');
TAILNET_IPS.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');
const PUBLIC_EDGE_HEADERS = ['tailscale-funnel-request', 'cf-connecting-ip', 'cf-ray', 'true-client-ip', 'cdn-loop'];
const FORWARDING_HEADERS = ['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip', 'forwarded'];

/** @param {string | string[] | undefined} value @returns {string} */
function headerString(value) {
  return (Array.isArray(value) ? value[0] : value) ?? '';
}

/** @param {string | undefined} raw @returns {string} */
function stripV4Mapped(raw) {
  const s = (raw ?? '').trim().replace(/%[^%]+$/, '');
  return /^::ffff:/i.test(s) && s.includes('.') ? s.slice(7) : s;
}

/** @param {string | undefined} raw @returns {boolean} */
function isTailnetIp(raw) {
  const ip = stripV4Mapped(raw);
  const ver = net.isIP(ip);
  return ver !== 0 && TAILNET_IPS.check(ip, ver === 6 ? 'ipv6' : 'ipv4');
}

/** @returns {string | null} */
function readLinuxDefaultGateway() {
  try {
    for (const line of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const [, dest, gw] = line.trim().split(/\s+/);
      if (dest === '00000000' && gw !== undefined && /^[0-9A-Fa-f]{8}$/.test(gw)) {
        const n = Number.parseInt(gw, 16);
        return `${n & 255}.${(n >>> 8) & 255}.${(n >>> 16) & 255}.${(n >>> 24) & 255}`;
      }
    }
  } catch {
    /* non-Linux host */
  }
  return null;
}

const DOCKER_LOOPBACK_GW = process.env.GR8R_DOCKER_LOOPBACK === '1' ? readLinuxDefaultGateway() : null;

/** @param {string | undefined} raw @returns {boolean} */
function isLocalOrTailnetSocket(raw) {
  const ip = stripV4Mapped(raw);
  return ip === '127.0.0.1' || ip === '::1' || (DOCKER_LOOPBACK_GW !== null && ip === DOCKER_LOOPBACK_GW) || isTailnetIp(ip);
}

/** @param {string} [val] @returns {'tailnet' | 'none' | 'always'} */
export function normalizeTrustBootstrap(val = 'tailnet') {
  const norm = val.trim().toLowerCase();
  if (norm === '' || norm === 'tailnet') {
    return 'tailnet';
  }
  if (['none', 'false', '0', 'off'].includes(norm)) {
    return 'none';
  }
  if (['always', 'all', 'true', '1'].includes(norm)) {
    return 'always';
  }
  throw new Error(`Invalid trustBootstrap "${val}". Expected tailnet, none, or always.`);
}

/** @param {string | string[] | undefined} raw @returns {string} */
function bareHost(raw) {
  const s = headerString(raw).trim().toLowerCase().replace(/\.$/, '');
  if (s === '') {
    return '';
  }
  return s.startsWith('[') ? s.slice(1, s.indexOf(']')) : s.replace(/:\d+$/, '');
}

/** @param {Record<string, string | string[] | undefined>} headers @param {readonly string[]} names @returns {boolean} */
const hasAnyHeader = (headers, names) => names.some(name => headerString(headers[name]) !== '');

/* Direct loopback / direct tailnet sockets bootstrap without extra headers.
   Proxied requests only bootstrap when Tailscale Serve injects Tailscale-User-Login
   (which Serve strips from incoming traffic and never sets on Funnel) on a .ts.net
   Host over a single tailnet X-Forwarded-For hop, with no public edge/Funnel headers. */
/** @param {RequestLike} req @returns {boolean} */
export function isTrustedPrivateRequest(req) {
  if (!isLocalOrTailnetSocket(req.socket?.remoteAddress) || hasAnyHeader(req.headers, PUBLIC_EDGE_HEADERS)) {
    return false;
  }
  const host = bareHost(req.headers.host);
  if (host === '') {
    return false;
  }
  if (!hasAnyHeader(req.headers, FORWARDING_HEADERS)) {
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || isTailnetIp(host);
  }
  const rawFwdHost = req.headers['x-forwarded-host'];
  const fwdHost = headerString(rawFwdHost) !== '' ? bareHost(rawFwdHost) : host;
  if (!host.endsWith('.ts.net') || !fwdHost.endsWith('.ts.net') || headerString(req.headers['tailscale-user-login']).trim() === '') {
    return false;
  }
  const hops = headerString(req.headers['x-forwarded-for'])
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return hops.length === 1 && isTailnetIp(hops[0]);
}

/** @param {IncomingMessage} req @param {string} tag @returns {boolean} */
const matchesETag = (req, tag) =>
  headerString(req.headers['if-none-match'])
    .split(',')
    .some(raw => raw.trim() === '*' || raw.trim().replace(/^W\//, '') === tag);

/** @param {string} [header] @returns {'gzip' | 'br' | undefined} */
function responseEncoding(header = '') {
  /** @type {Map<string, number>} */
  const weights = new Map(
    header
      .toLowerCase()
      .split(',')
      .map(part => {
        const [name = '', q = '1'] = part.trim().split(/\s*;\s*q\s*=\s*/);
        return [name, Number(q)];
      }),
  );
  /** @param {string} name */
  const weight = name => weights.get(name) ?? weights.get('*') ?? 0;
  return /** @type {const} */ (['gzip', 'br']).filter(k => weight(k) > 0).sort((a, b) => weight(b) - weight(a))[0];
}

/** @param {unknown} value @returns {value is PlainRecord} */
const isRecord = value => isPlainObject(value);
/** @param {unknown} value @returns {value is PlainRecord} */
const isStrictObj = value => isRecord(value) && Object.getPrototypeOf(value) === Object.prototype && !Object.keys(value).some(k => UNSAFE_OBJECT_IDS.has(k));
/** @param {unknown} value @returns {value is string} */
const isSafeStr = value => typeof value === 'string' && value.trim() !== '' && !UNSAFE_OBJECT_IDS.has(value);
/** @param {unknown} value @returns {boolean} */
const isStrArr = value => Array.isArray(value) && value.every(item => typeof item === 'string');
/** @param {unknown} value @param {Record<string, unknown>} table @returns {boolean} */
const isOptEnum = (value, table) => value === undefined || (typeof value === 'string' && Object.hasOwn(table, value));
/** @param {unknown} obj @param {(value: unknown) => boolean} check @returns {boolean} */
const isOptMap = (obj, check) => obj === undefined || (isStrictObj(obj) && Object.values(obj).every(check));

/** @param {PlainRecord} row @param {RowSchema} spec @returns {boolean} */
function matchesSchema(row, spec) {
  const okS = !spec.s || spec.s.every(k => row[k] === undefined || typeof row[k] === 'string');
  const okNS = !spec.ns || spec.ns.every(k => row[k] === undefined || row[k] === null || typeof row[k] === 'string');
  const okB = !spec.b || spec.b.every(k => row[k] === undefined || typeof row[k] === 'boolean');
  const okN = !spec.n || spec.n.every(k => row[k] === undefined || (typeof row[k] === 'number' && Number.isFinite(row[k])));
  const okNN = !spec.nn || spec.nn.every(k => row[k] === undefined || row[k] === null || (typeof row[k] === 'number' && Number.isFinite(row[k])));
  const okSA = !spec.sa || spec.sa.every(k => row[k] === undefined || isStrArr(row[k]));
  return okS && okNS && okB && okN && okNN && okSA;
}

/** @param {unknown} sub @returns {boolean} */
const isValidSubtask = sub => isStrictObj(sub) && isSafeStr(sub.id) && matchesSchema(sub, { s: ['title', 'note'], ns: ['assignee', 'due'], b: ['done'] });
/** @param {unknown} ms @returns {boolean} */
const isValidMilestone = ms => isStrictObj(ms) && matchesSchema(ms, { s: ['name', 'date'] });
/** @param {unknown} att @returns {boolean} */
const isValidAttachment = att => isStrictObj(att) && matchesSchema(att, { s: ['id', 'name', 'blobId', 'url', 'mime', 'dataUrl'], n: ['sizeBytes'] });
/** @param {unknown} v @returns {boolean} */
const isOptNullPrTime = v => v === undefined || v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
/** @param {unknown} pr @returns {boolean} */
const isValidPr = pr =>
  isStrictObj(pr) &&
  typeof pr.repo === 'string' &&
  pr.repo.trim() !== '' &&
  typeof pr.number === 'number' &&
  Number.isInteger(pr.number) &&
  pr.number > 0 &&
  isTaskPrUrl(pr.url) &&
  matchesSchema(pr, { s: ['title', 'state', 'headRef', 'source'], b: ['draft', 'merged', 'mergedAtExact', 'closing'], n: ['linkedSeq', 'mergedSeq'] }) &&
  isOptNullPrTime(pr.createdAt) &&
  isOptNullPrTime(pr.observedOpenAt) &&
  isOptNullPrTime(pr.mergedAt) &&
  isOptNullPrTime(pr.updatedAt);
/** @param {unknown} v @returns {boolean} */
const isValidRecur = v =>
  v === undefined || v === null || v === '' || v === 'Does not repeat' || v === 'none' || (typeof v === 'string' && Object.hasOwn(RECUR_DAYS, v));
/** @param {unknown} f @returns {boolean} */
const isValidFilter = f => isStrictObj(f) && typeof f.f === 'string' && VIEW_FILTER_FIELDS.has(f.f) && (f.op === 'is' || f.op === 'not') && isStrArr(f.v);

/** @param {PlainRecord} row @returns {boolean} */
const isValidTaskLists = row =>
  (row.subtasks === undefined || (Array.isArray(row.subtasks) && row.subtasks.every(isValidSubtask))) &&
  (row.attachments === undefined || (Array.isArray(row.attachments) && row.attachments.every(isValidAttachment))) &&
  (row.prs === undefined || (Array.isArray(row.prs) && row.prs.every(isValidPr))) &&
  (row.receipt === undefined || row.receipt === null || isStrictObj(row.receipt)) &&
  isValidRecur(row.recur) &&
  matchesSchema(row, {
    sa: ['labels', 'deps'],
    b: ['archived', 'fav'],
    ns: ['assignee', 'due', 'start', 'parent', 'discoveredFrom', 'estimate', 'claimedBy', 'claimStatus', 'claimedSessionId'],
  });

/** @param {PlainRecord} row @returns {boolean} */
function isValidTaskRow(row) {
  if (typeof row.title !== 'string' || (row.key !== undefined && (typeof row.key !== 'string' || !SAFE_KEY_RE.test(row.key)))) {
    return false;
  }
  if (row.project !== undefined && !isSafeStr(row.project)) {
    return false;
  }
  return (
    isOptEnum(row.status, ST) &&
    (row.priority === null || isOptEnum(row.priority, PR)) &&
    matchesSchema(row, {
      s: ['desc', 'descMd', 'prevStatus', 'lastAgent'],
      n: ['created', 'updated', 'order'],
      nn: ['completedAt', 'canceledAt', 'archivedAt', 'claimedAt', 'claimExpiresAt'],
    }) &&
    isValidTaskLists(row)
  );
}

/** @param {unknown} sort @returns {boolean} */
const isValidSort = sort =>
  sort === undefined ||
  (isStrictObj(sort) && typeof sort.f === 'string' && Object.hasOwn(VIEW_SORT_LABELS, sort.f) && (sort.dir === undefined || sort.dir === 1 || sort.dir === -1));

/** @param {PlainRecord} view @returns {boolean} */
const isValidViewCols = view =>
  (view.hidden === undefined || (Array.isArray(view.hidden) && view.hidden.every(c => typeof c === 'string' && SAFE_KEY_RE.test(c)))) &&
  isOptMap(view.colW, w => typeof w === 'number' && Number.isFinite(w) && w > 0) &&
  (view.colW === undefined || (isStrictObj(view.colW) && Object.keys(view.colW).every(k => SAFE_KEY_RE.test(k))));

/** @param {unknown} view @returns {boolean} */
function isValidViewConfig(view) {
  if (!isStrictObj(view) || (view.filters !== undefined && (!Array.isArray(view.filters) || !view.filters.every(isValidFilter)))) {
    return false;
  }
  return (
    isValidSort(view.sort) &&
    isOptEnum(view.group, VIEW_GROUP_LABELS) &&
    matchesSchema(view, { s: ['q'], b: ['showDone', '_projHidden'] }) &&
    isValidViewCols(view) &&
    (view.mode === undefined || (typeof view.mode === 'string' && VIEW_MODE_SET.has(view.mode)))
  );
}

/** @type {Readonly<Record<string, (row: PlainRecord) => boolean>>} */
const ROW_VALIDATORS = {
  tasks: isValidTaskRow,
  projects: r =>
    matchesSchema(r, {
      s: ['key', 'name', 'icon', 'team', 'desc'],
      ns: ['lead', 'due', 'start'],
      b: ['fav', 'archived', 'private'],
      n: ['seq', 'last', 'created', 'updated'],
      nn: ['archivedAt'],
      sa: ['members'],
    }) &&
    isOptEnum(r.status, PSTAT) &&
    isOptEnum(r.color, PCOLORS) &&
    (r.milestones === undefined || (Array.isArray(r.milestones) && r.milestones.every(isValidMilestone))),
  members: r => matchesSchema(r, { s: ['name', 'email', 'role', 'team', 'title', 'c', 'status', 'tz'], nn: ['last'] }),
  teams: r => matchesSchema(r, { s: ['name', 'icon', 'c', 'desc'], sa: ['members'] }),
  labels: r => matchesSchema(r, { s: ['name', 'c'] }),
  comments: r =>
    matchesSchema(r, { s: ['task', 'text'], ns: ['by', 'agent'], b: ['needsOwner'], n: ['at', 'updated', 'editedAt'] }) && isOptMap(r.re, isStrArr),
  docs: r => matchesSchema(r, { s: ['title', 'slug', 'body', 'by', 'updatedBy', 'agent'], ns: ['project'], b: ['pinned'], n: ['created', 'updated'] }),
  files: r =>
    matchesSchema(r, { s: ['name', 'type', 'size', 'blobId', 'mime', 'url', 'dataUrl', 'by', 'agent'], ns: ['project', 'task'], n: ['sizeBytes', 'at'] }),
  activity: r => matchesSchema(r, { s: ['verb', 'extra'], ns: ['by', 'agent', 'task', 'project'], nn: ['at'] }),
  notifs: r => matchesSchema(r, { s: ['type', 'text', 'snippet'], ns: ['by', 'agent', 'task', 'project'], b: ['read'], nn: ['at'] }),
  events: r => matchesSchema(r, { s: ['title', 'date', 'time'], ns: ['project'] }),
  savedViews: r =>
    matchesSchema(r, { s: ['name'], ns: ['project'] }) && (r.filters === undefined || (Array.isArray(r.filters) && r.filters.every(isValidFilter))),
  workspaces: r => matchesSchema(r, { s: ['name', 'url', 'c', 'plan'], b: ['brand'] }),
};

const SYNC_ROW_COLLECTIONS = [...WORKSPACE_TABLES, 'members', 'teams', 'labels', 'events', 'savedViews', 'workspaces'];
const PREFS_SCHEMA = {
  s: ['theme', 'accent', 'side', 'density', 'dateFmt', 'lang', 'tz', 'motion', 'home', 'openTasks', 'name', 'title'],
  b: ['hidePersonal'],
  sa: ['hiddenProjects'],
};
const WS_SCHEMA = { s: ['id', 'name', 'url', 'c', 'plan'], b: ['brand'] };
const COUNTER_FIELDS = ['activityTotal', 'notifTotal', 'unreadInboxCount'];

/** @param {string} table @param {unknown} rows @returns {boolean} */
function isValidSyncCollection(table, rows) {
  if (!Array.isArray(rows)) {
    return false;
  }
  const validate = Object.hasOwn(ROW_VALIDATORS, table) ? ROW_VALIDATORS[table] : undefined;
  /** @type {Set<string>} */
  const seen = new Set();
  for (const row of rows) {
    if (!isStrictObj(row) || !isSafeStr(row.id) || seen.has(row.id) || (validate && !validate(row))) {
      return false;
    }
    seen.add(row.id);
  }
  return true;
}

/** @param {unknown} prefs @returns {boolean} */
function isValidSyncPrefs(prefs) {
  if (prefs === undefined) {
    return true;
  }
  if (!isStrictObj(prefs)) {
    return false;
  }
  const ws = prefs.weekStart;
  return (ws === undefined || (typeof ws === 'number' && Number.isInteger(ws) && ws >= 0 && ws <= 6)) && matchesSchema(prefs, PREFS_SCHEMA);
}

/** @param {unknown} views @returns {boolean} */
const isValidSyncViews = views =>
  views === undefined ||
  (isStrictObj(views) &&
    Object.entries(views).every(([k, v]) => (k === 'sidebar' ? isStrictObj(v) && matchesSchema(v, { b: ['idleOpen'] }) : isValidViewConfig(v))));

/** @param {PlainRecord} data @returns {boolean} */
function isValidSyncObjectsAndScalars(data) {
  const validOrder = data.projOrder === undefined || (Array.isArray(data.projOrder) && data.projOrder.every(isSafeStr));
  const validWs = data.ws === undefined || (isStrictObj(data.ws) && matchesSchema(data.ws, WS_SCHEMA));
  const validCounters = COUNTER_FIELDS.every(f => data[f] === undefined || (typeof data[f] === 'number' && Number.isSafeInteger(data[f]) && data[f] >= 0));
  return (
    validOrder &&
    (data.recentSearches === undefined || isStrArr(data.recentSearches)) &&
    (data.me === undefined || isSafeStr(data.me)) &&
    validWs &&
    isOptMap(data.notifPrefs, v => typeof v === 'boolean') &&
    isOptMap(data.prWatermarks, v => typeof v === 'number' && Number.isFinite(v)) &&
    validCounters
  );
}

/**
 * Accepts sparse legacy snapshots (only `data.tasks` is required); present collections are strictly validated.
 * @param {unknown} state
 * @returns {state is WorkspaceState}
 */
function isValidSyncState(state) {
  if (!isStrictObj(state) || !isStrictObj(state.data) || !Array.isArray(state.data.tasks)) {
    return false;
  }
  for (const table of SYNC_ROW_COLLECTIONS) {
    const rows = state.data[table];
    if (rows !== undefined && !isValidSyncCollection(table, rows)) {
      return false;
    }
  }
  return (
    isValidSyncObjectsAndScalars(state.data) && isValidSyncPrefs(state.prefs) && isValidSyncViews(state.views) && matchesSchema(state, { b: ['collapsed'] })
  );
}

/** @param {number} bytes @returns {string} */
const formatByteLimit = bytes => (bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MB` : `${bytes} bytes`);
class PayloadTooLargeError extends Error {
  /** @param {number} limit @param {string} [kind] */
  constructor(limit, kind = 'Body') {
    super(`${kind} exceeds ${formatByteLimit(limit)} limit`);
  }
}
/** @param {ServerResponse} res @param {Error | null} err @returns {void} */
const destroyOnStreamError = (res, err) => {
  if (err && !res.destroyed) {
    res.destroy(err);
  }
};

/** @param {string} raw @returns {unknown} */
const parseJson = raw => /** @type {unknown} */ (JSON.parse(raw));

/** @param {string} method @param {string} requestPath */
function eligibleForIdempotency(method, requestPath) {
  const pathname = requestPath.split('?', 1)[0] ?? '';
  return (
    ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method) &&
    pathname.startsWith('/api/') &&
    !pathname.startsWith('/api/blobs/') &&
    !['/api/sync', '/api/blobs', '/api/idempotency/replay', '/api/config', '/api/auth', '/api/webhooks/github'].includes(pathname)
  );
}

/** @param {IncomingMessage} req @param {string} method @param {string} requestPath @param {Buffer} raw */
function computeIdempotencyHash(req, method, requestPath, raw) {
  const sessionId = headerString(req.headers['x-gr8r-session']).trim();
  const scope = JSON.stringify({ method, path: requestPath, agent: resolveRequestAgent(req), sessionId });
  return createHash('sha256').update(scope).update(raw).digest('hex');
}

/** @param {Buffer} rawBuf @param {string | string[] | undefined} sigHeader @param {string} secret @returns {boolean} */
function verifyGitHubSignature(rawBuf, sigHeader, secret) {
  if (secret === '' || typeof sigHeader !== 'string' || !/^sha256=[0-9a-f]{64}$/i.test(sigHeader)) {
    return false;
  }
  const expected = createHmac('sha256', secret).update(rawBuf).digest();
  const actual = Buffer.from(sigHeader.slice(7), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** @param {ServerOptions} options @returns {Promise<RunningServer>} */
export function startServer({
  port = 0,
  host = '127.0.0.1',
  token,
  dataFile,
  distDir,
  trustBootstrap = process.env.GR8R_TRUST_BOOTSTRAP ?? 'tailnet',
  webhookSecret = process.env.GR8R_GITHUB_WEBHOOK_SECRET ?? '',
  maxBlobBytes = MAX_BLOB_BYTES,
  blobLeaseMs = PENDING_BLOB_TTL_MS,
  blobDeleteGraceMs = Math.min(DELETE_GRACE_TTL_MS, blobLeaseMs),
}) {
  if (token === '') {
    throw new Error('startServer: token is required');
  }
  const trustMode = normalizeTrustBootstrap(trustBootstrap);
  const ghWebhookSecret = webhookSecret.trim();
  const tokenKey = createHash('sha256').update(token).digest();
  const blobSessionCookie = createHmac('sha256', tokenKey).update('gr8r-blob-read-v1').digest('hex');
  /** @param {unknown} candidate */
  const matchesToken = candidate =>
    typeof candidate === 'string' && candidate.length > 0 && timingSafeEqual(createHash('sha256').update(candidate).digest(), tokenKey);
  /** @param {RequestLike} req */
  const authorized = req => {
    const m = /^Bearer (.+)$/.exec(headerString(req.headers.authorization));
    return m !== null && matchesToken(m[1]);
  };
  /** @param {RequestLike} req */
  const hasValidBlobCookie = req => {
    for (const part of headerString(req.headers.cookie).split(';')) {
      const eq = part.indexOf('=');
      if (eq < 0) {
        continue;
      }
      const v = part.slice(eq + 1).trim();
      if (part.slice(0, eq).trim() === 'gr8r_blob' && v.length === blobSessionCookie.length) {
        const a = Buffer.from(v);
        const b = Buffer.from(blobSessionCookie);
        if (a.length === b.length && timingSafeEqual(a, b)) {
          return true;
        }
      }
    }
    return false;
  };

  const DATA = dataFile !== undefined && dataFile !== '' ? dataFile : path.join(HERE, 'data', 'state.sqlite');
  const BLOBS_DIR = path.join(path.dirname(DATA), 'blobs');
  const DIST = path.resolve(distDir !== undefined && distDir !== '' ? distDir : path.join(HERE, '..', 'dist'));
  const sqliteStore = new SqliteWorkspaceStore(DATA);
  /** @type {StoreSnapshot} */
  let store = sqliteStore.read();
  function syncStoreFromDisk() {
    if (sqliteStore.currentRev() !== store.rev) {
      store = sqliteStore.read();
    }
  }

  /** @type {Set<ServerResponse>} */
  const subscribers = new Set();
  /** @type {Map<string, number>} */
  const deliveries = new Map();
  /** @type {Promise<void> | undefined} */
  let closing;
  /** @type {ActiveBackup | undefined} */
  let activeBackup;
  const blobs = createBlobStore(BLOBS_DIR, { getData: () => store.state?.data, blobLeaseMs, blobDeleteGraceMs });

  /** @param {string} file @returns {Promise<BackupHeaders>} */
  async function prepareBackup(file) {
    const rev = await sqliteStore.backupTo(file);
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) {
      if (Buffer.isBuffer(chunk) || typeof chunk === 'string') {
        hash.update(chunk);
      }
    }
    return {
      'content-type': 'application/vnd.sqlite3',
      'content-length': fs.statSync(file).size,
      'cache-control': 'no-store',
      'x-gr8r-rev': String(rev),
      'x-gr8r-sha256': hash.digest('hex'),
    };
  }

  /**
   * @overload
   * @param {WorkspaceState} state
   * @param {{ isFullSync?: boolean; idempotency?: undefined }} [opts]
   * @returns {CommittedSnapshot}
   *
   * @overload
   * @param {WorkspaceState} state
   * @param {CommitOptions} opts
   * @returns {CommittedSnapshot | Replay}
   *
   * @param {WorkspaceState} state
   * @param {CommitOptions} [opts]
   * @returns {CommittedSnapshot | Replay}
   */
  function commitState(state, { isFullSync = false, idempotency } = {}) {
    const prevCounts = blobRefCounts(store.state?.data);
    let committed;
    try {
      committed = sqliteStore.commit(state, store, { isFullSync, idempotency });
    } catch (err) {
      if (err instanceof StaleRevisionError) {
        store = sqliteStore.read();
      }
      throw err;
    }
    if ('replay' in committed) {
      syncStoreFromDisk();
      return committed;
    }
    store = committed;
    blobs.reconcileCommit(prevCounts, state.data, Date.now(), isFullSync);
    const msg = `event: rev\ndata: ${JSON.stringify({ rev: committed.rev })}\n\n`;
    for (const sub of subscribers) {
      try {
        sub.write(msg);
      } catch {
        subscribers.delete(sub);
      }
    }
    return committed;
  }

  /** @type {SendFn} */
  const send = (res, code, body, type = 'application/json', extra = {}) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    let headers = extra;
    if (buf.length >= 1024 && /^(application\/json|text\/)/.test(type)) {
      const encoding = responseEncoding(headerString(res.req.headers['accept-encoding']));
      headers = { ...headers, vary: [headers.vary, 'Accept-Encoding'].filter(Boolean).join(', ') };
      if (encoding !== undefined) {
        res.writeHead(code, { 'content-type': type, ...headers, 'content-encoding': encoding });
        const compressor = encoding === 'br' ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }) : createGzip();
        pipeline(Readable.from([buf]), compressor, res, err => destroyOnStreamError(res, err));
        return;
      }
    }
    res.writeHead(code, { 'content-type': type, 'content-length': buf.length, ...headers });
    res.end(buf);
  };

  /** @param {IncomingMessage} req @param {number} [limit] @param {string} [kind] @returns {Promise<Buffer>} */
  async function readRawBody(req, limit = MAX_BODY, kind = 'Body') {
    let size = 0;
    /** @type {Buffer[]} */
    const chunks = [];
    // Keep the socket open to send a 413 even when we stop draining a large upload.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buf.length;
      if (size <= limit) {
        chunks.push(buf);
      } else {
        chunks.length = 0;
        if (size > limit + 16 * 1024 * 1024) {
          break;
        }
      }
    }
    if (size > limit) {
      throw new PayloadTooLargeError(limit, kind);
    }
    return Buffer.concat(chunks);
  }

  /** @param {IncomingMessage} req @param {ServerResponse} res @param {string} message @returns {void} */
  const sendPayloadTooLarge = (req, res, message) => {
    const teardown = () => {
      res.off('finish', teardown);
      res.off('close', teardown);
      if (!req.complete) {
        req.destroy();
      }
    };
    res.once('finish', teardown);
    res.once('close', teardown);
    send(res, 413, { error: message }, 'application/json', { connection: 'close' });
  };

  /** @param {IncomingMessage} req @returns {Promise<string>} */
  const readBody = req => readRawBody(req).then(buf => buf.toString('utf8'));
  /** @param {ServerResponse} res @returns {void} */
  const setBlobCookieHeader = res => {
    res.setHeader('set-cookie', `gr8r_blob=${blobSessionCookie}; Path=/api/blobs; Max-Age=2592000; HttpOnly; SameSite=Strict`);
  };
  /** @param {IncomingMessage} req @param {ServerResponse} res @returns {Promise<{ ok: true; value: unknown } | { ok: false }>} */
  const readJson = async (req, res, allowEmpty = false) => {
    try {
      const raw = await readBody(req);
      return { ok: true, value: allowEmpty && raw.trim() === '' ? {} : parseJson(raw) };
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        throw err;
      }
      send(res, 400, { error: 'invalid body' });
      return { ok: false };
    }
  };

  /** @param {RequestLike} req @returns {boolean} */
  const canReadBlob = req => authorized(req) || hasValidBlobCookie(req) || trustMode === 'always' || (trustMode === 'tailnet' && isTrustedPrivateRequest(req));
  /** @param {IncomingMessage} req @param {ServerResponse} res @param {URL} url @returns {void} */
  function handleBlobRead(req, res, url) {
    if (!canReadBlob(req)) {
      send(res, 401, { error: 'unauthorized' });
      return;
    }
    const blobId = url.pathname.slice('/api/blobs/'.length).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(blobId)) {
      send(res, 400, { error: 'invalid blob id' });
      return;
    }
    const blobPath = path.join(BLOBS_DIR, blobId);
    const meta = fs.existsSync(blobPath) ? blobs.readBlobMeta(blobId) : null;
    if (!blobs.isReadableBlob(blobId, blobPath, meta)) {
      send(res, 404, { error: 'blob not found' });
      return;
    }
    const effectiveMime = resolveBlobMime(url, meta);
    const forceDownload = url.searchParams.get('download') === '1' || !SAFE_INLINE_BLOB_MIMES.has((effectiveMime.split(';')[0] ?? '').trim().toLowerCase());
    const etag = `"${blobId}"`;
    const headers = {
      'content-type': effectiveMime,
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
      'content-disposition': buildBlobDisposition(blobId, url, meta, forceDownload),
      etag,
    };
    if (matchesETag(req, etag)) {
      res.writeHead(304, headers).end();
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': fs.statSync(blobPath).size });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    pipeline(fs.createReadStream(blobPath), res, err => destroyOnStreamError(res, err));
  }

  /** @param {string} delivery @returns {void} */
  function rememberDelivery(delivery) {
    if (delivery === '') {
      return;
    }
    deliveries.delete(delivery);
    deliveries.set(delivery, Date.now() + DELIVERY_TTL_MS);
    if (deliveries.size > MAX_DELIVERIES) {
      const oldest = deliveries.keys().next().value;
      if (oldest !== undefined) {
        deliveries.delete(oldest);
      }
    }
  }

  /** @param {ServerResponse} res @param {Buffer} rawBuf @param {string} delivery @returns {void} */
  function applyWebhookPr(res, rawBuf, delivery) {
    /** @type {unknown} */
    let payload;
    try {
      payload = parseJson(rawBuf.toString('utf8'));
    } catch {
      send(res, 400, { error: 'invalid body' });
      return;
    }
    if (!store.state) {
      send(res, 202, { accepted: false, reason: 'uninitialized', rev: store.rev });
      return;
    }
    try {
      const { state, result } = editWorkspace(store.state, draft => syncGitHubPullRequests(draft.data, [payload]));
      const rev = result.changed ? commitState(state).rev : store.rev;
      rememberDelivery(delivery);
      send(res, 200, { ok: true, changed: result.changed, rev, updated: result.updatedTasks.map(taskFormatter(state.data)) });
    } catch (err) {
      if (err instanceof DomainError) {
        send(res, err.status !== 0 ? err.status : 400, { error: err.message });
        return;
      }
      throw err;
    }
  }

  /** @param {IncomingMessage} req @param {ServerResponse} res @returns {Promise<void>} */
  async function handleGitHubWebhook(req, res) {
    if (req.method !== 'POST') {
      send(res, 405, { error: 'method not allowed' });
      return;
    }
    if (ghWebhookSecret === '') {
      send(res, 503, { error: 'github webhook is not configured' });
      return;
    }
    const rawBuf = await readRawBody(req);
    if (!verifyGitHubSignature(rawBuf, req.headers['x-hub-signature-256'], ghWebhookSecret)) {
      send(res, 401, { error: 'invalid signature' });
      return;
    }
    const event = headerString(req.headers['x-github-event']).trim();
    if (event === 'ping' || event !== 'pull_request') {
      send(res, event === 'ping' ? 200 : 202, event === 'ping' ? { ok: true, event: 'ping' } : { accepted: false, event });
      return;
    }
    const delivery = headerString(req.headers['x-github-delivery']).trim();
    if (delivery !== '' && (deliveries.get(delivery) ?? 0) > Date.now()) {
      send(res, 200, { ok: true, duplicate: true, changed: false, rev: store.rev, updated: [] });
      return;
    }
    applyWebhookPr(res, rawBuf, delivery);
  }

  /** @param {IncomingMessage} req @param {ServerResponse} res @param {URL} url @returns {Promise<void>} */
  async function handleBlobUpload(req, res, url) {
    const buf = await readRawBody(req, maxBlobBytes, 'Blob');
    if (buf.length === 0) {
      send(res, 400, { error: 'Empty blob upload' });
      return;
    }
    const { name, mime } = resolveUploadNameAndMime(headerString(req.headers['x-file-name']), url.searchParams.get('name'), req.headers['content-type']);
    const blobId = createHash('sha256').update(buf).digest('hex');
    fs.mkdirSync(BLOBS_DIR, { recursive: true, mode: 0o700 });
    const dest = path.join(BLOBS_DIR, blobId);
    if (!fs.existsSync(dest)) {
      writeFileAtomic(dest, buf, { mode: 0o600 });
    }
    const now = Date.now();
    const prevMeta = blobs.readBlobMeta(blobId);
    const liveLeases = Array.isArray(prevMeta?.leases) ? prevMeta.leases.filter(exp => exp > now) : [];
    liveLeases.push(now + blobLeaseMs);
    const pending = blobRefCounts(store.state?.data).has(blobId) ? false : prevMeta === null || prevMeta.pending !== false;
    blobs.writeBlobMeta(blobId, {
      name: prevMeta?.name !== undefined && prevMeta.name !== '' ? prevMeta.name : name,
      mime: prevMeta !== null && prevMeta.mime !== '' ? prevMeta.mime : mime,
      sizeBytes: buf.length,
      pending,
      deletedUntil: 0,
      leases: liveLeases,
    });
    blobs.scheduleSweep(blobLeaseMs);
    send(res, 201, { blobId, url: `/api/blobs/${blobId}?${new URLSearchParams({ name, mime }).toString()}`, name, mime, sizeBytes: buf.length });
  }

  /** @param {IncomingMessage} req @param {ServerResponse} res @returns {void} */
  function handleEvents(req, res) {
    if (closing !== undefined) {
      send(res, 503, { error: 'server shutting down' }, 'application/json', { connection: 'close' });
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders();
    res.write(`event: rev\ndata: ${JSON.stringify({ rev: store.rev })}\n\n`);
    subscribers.add(res);
    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(ping);
        subscribers.delete(res);
      }
    }, 25000);
    ping.unref();
    req.on('close', () => {
      clearInterval(ping);
      subscribers.delete(res);
    });
  }

  /** @param {ServerResponse} res @returns {Promise<void>} */
  async function handleBackup(res) {
    if (activeBackup?.rev !== store.rev) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-backup-'));
      const file = path.join(dir, 'state.sqlite');
      activeBackup = { rev: store.rev, dir, file, headers: prepareBackup(file), readers: 0 };
    }
    const snapshot = activeBackup;
    snapshot.readers++;
    try {
      const headers = await snapshot.headers;
      if (res.destroyed) {
        return;
      }
      res.writeHead(200, headers);
      await new Promise(resolve => {
        pipeline(fs.createReadStream(snapshot.file), res, err => {
          destroyOnStreamError(res, err);
          resolve(null);
        });
      });
    } finally {
      if (--snapshot.readers === 0) {
        if (activeBackup === snapshot) {
          activeBackup = undefined;
        }
        await fs.promises.rm(snapshot.dir, { recursive: true, force: true });
      }
    }
  }

  /** @param {IncomingMessage} req @param {ServerResponse} res @returns {Promise<void>} */
  async function handleSync(req, res) {
    const parsed = await readJson(req, res);
    if (!parsed.ok) {
      return;
    }
    const body = parsed.value;
    if (!isRecord(body)) {
      send(res, 400, { error: 'invalid state' });
      return;
    }
    const { baseRev, state } = body;
    if (typeof baseRev !== 'number' || !Number.isSafeInteger(baseRev) || baseRev < 0 || !isValidSyncState(state)) {
      send(res, 400, { error: 'invalid state' });
      return;
    }
    if (baseRev !== store.rev) {
      send(res, 409, store);
      return;
    }
    const { changed: blobSanitized, droppedFiles } = sanitizeStateBlobs(state.data, blobRefCounts(store.state?.data), blobs.hasBlob);
    const committed = commitState(state, { isFullSync: true });
    send(res, 200, {
      rev: committed.rev,
      ...(blobSanitized ? { merged: true, state: committed.state } : {}),
      ...(droppedFiles.length > 0 ? { droppedFiles } : {}),
    });
  }

  /** @param {IncomingMessage} req @param {ServerResponse} res */
  const handleIdempotencyReplay = (req, res) => keyedRequest(req, res);

  /** @type {Readonly<Record<string, (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void>>} */
  const authRoutes = {
    'POST /api/blobs': handleBlobUpload,
    'GET /api/events': handleEvents,
    'GET /api/state': (req, res, url) => {
      const lite = url.searchParams.get('lite') === '1';
      const etag = `"rev-${store.rev}${lite ? '-lite' : ''}"`;
      const headers = { etag, 'cache-control': 'private, no-cache' };
      if (matchesETag(req, etag)) {
        res.writeHead(304, { ...headers, vary: 'Accept-Encoding' }).end();
        return;
      }
      send(res, 200, lite ? { rev: store.rev, lite: true, state: liteState(store.state) } : store, 'application/json', headers);
    },
    'GET /api/changes': (_req, res, url) => {
      const raw = url.searchParams.get('since');
      const since = raw !== null && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
      if (since === store.rev) {
        send(res, 200, { rev: store.rev, noop: true });
        return;
      }
      send(res, 200, Number.isSafeInteger(since) ? sqliteStore.changes(since, store.rev) : { rev: store.rev, reset: true });
    },
    'GET /api/status': (_req, res) => {
      const blobIds = [...blobRefCounts(store.state?.data).keys()].sort();
      send(res, 200, { rev: store.rev, initialized: store.state !== null, storage: 'sqlite', ...idempotencyCapabilities, blobIds });
    },
    'GET /api/backup/sqlite': (_req, res) => handleBackup(res),
    'POST /api/sync': handleSync,
    'POST /api/idempotency/replay': handleIdempotencyReplay,
  };

  /** @param {IncomingMessage} req @param {ServerResponse} res @returns {void} */
  function handleConfig(req, res) {
    if (req.method !== 'GET') {
      send(res, 405, { error: 'method not allowed' });
      return;
    }
    const canBootstrap = authorized(req) || trustMode === 'always' || (trustMode === 'tailnet' && isTrustedPrivateRequest(req));
    if (canBootstrap) {
      setBlobCookieHeader(res);
    }
    send(res, 200, { token: canBootstrap ? token : null, authRequired: !canBootstrap, ...idempotencyCapabilities }, 'application/json', {
      'cache-control': 'no-store',
      vary: 'Authorization, Host, Tailscale-User-Login, X-Forwarded-For',
    });
  }

  /** @param {IncomingMessage} req @param {ServerResponse} res @returns {Promise<void>} */
  async function handleAuth(req, res) {
    if (req.method !== 'POST') {
      send(res, 405, { error: 'method not allowed' });
      return;
    }
    const parsed = await readJson(req, res, true);
    if (!parsed.ok) {
      return;
    }
    if (!authorized(req) && !matchesToken(isRecord(parsed.value) ? parsed.value.token : undefined)) {
      send(res, 401, { error: 'unauthorized' }, 'application/json', { 'cache-control': 'no-store' });
      return;
    }
    setBlobCookieHeader(res);
    send(res, 200, { ok: true }, 'application/json', { 'cache-control': 'no-store' });
  }

  /** @type {Map<string, Promise<void>>} */
  const inflightIdempotency = new Map();

  const getStore = () => store;
  const changesSince = sqliteStore.changes.bind(sqliteStore);
  const { hasBlob, hasAttachableBlob } = blobs;

  /** @param {IncomingMessage} req @param {ServerResponse} res @param {URL} url */
  function domainRequest(req, res, url) {
    const method = req.method ?? '';
    const requestPath = url.pathname + url.search;
    const options = { req, res, url, getStore, inboxRev: sqliteStore.inboxRev, changesSince, commitState, readBody, send, hasBlob, hasAttachableBlob };
    if (req.headers['idempotency-key'] === undefined || !eligibleForIdempotency(method, requestPath)) {
      return handleDomainApi(options);
    }
    return keyedRequest(req, res, {
      method,
      path: requestPath,
      write: (raw, idempotency) => handleDomainApi({ ...options, readBody: async () => raw.toString('utf8'), idempotency, syncStoreFromDisk }),
    });
  }

  /**
   * @param {IncomingMessage} req
   * @param {ServerResponse} res
   * @param {{ method: string; path: string; write: (raw: Buffer, receipt: IdempotentWrite) => Promise<void> }} [target]
   */
  async function keyedRequest(req, res, target) {
    res.setHeader('x-gr8r-idempotency', '1');
    const header = req.headers['idempotency-key'];
    const key = headerString(header).trim();
    if (!/^[\x21-\x7e]{1,200}$/.test(key)) {
      send(res, 400, { error: header === undefined ? 'Idempotency-Key header is required' : 'Invalid Idempotency-Key header' });
      return;
    }
    // Drain every upload immediately. Even a failed upload must wait its turn before releasing the key.
    const body = readRawBody(req, target ? MAX_BODY : MAX_REPLAY_BODY);
    const ready = Promise.allSettled([inflightIdempotency.get(key), body]);
    const execute = async () => {
      const raw = await body;
      const request = target ? { ...target, raw } : parseReplayRequest(raw);
      if (!request || !eligibleForIdempotency(request.method, request.path)) {
        send(res, 400, { error: 'Invalid replay request body' });
        return;
      }
      if (request.raw.length > MAX_BODY) {
        throw new PayloadTooLargeError(MAX_BODY);
      }
      const { method, path: requestPath } = request;
      const bodyHash = computeIdempotencyHash(req, method, requestPath, request.raw);
      const result = sqliteStore.resolveIdempotency({ key, method, path: requestPath, bodyHash });
      if ('write' in result) {
        if (target) {
          await target.write(raw, result.write);
        } else {
          send(res, 404, { error: 'Idempotency-Key receipt not found', code: 'idempotency_miss' });
        }
        return;
      }
      syncStoreFromDisk();
      if ('conflict' in result) {
        send(res, 409, { error: new IdempotencyConflictError().message });
      } else {
        send(res, result.replay.status, result.replay.responseJson, 'application/json', { 'x-idempotent-replay': 'true' });
      }
    };
    const slot = ready.then(execute).finally(() => {
      if (inflightIdempotency.get(key) === slot) {
        inflightIdempotency.delete(key);
      }
    });
    inflightIdempotency.set(key, slot);
    return slot;
  }

  /** @type {typeof authRoutes} */
  const publicRoutes = { '/api/config': handleConfig, '/api/auth': handleAuth, '/api/webhooks/github': handleGitHubWebhook };

  /** @param {IncomingMessage} req @param {ServerResponse} res @param {URL} url @returns {Promise<void>} */
  async function api(req, res, url) {
    const readBlob = url.pathname.startsWith('/api/blobs/') && (req.method === 'GET' || req.method === 'HEAD');
    /** @type {typeof authRoutes[string] | undefined} */
    const publicHandler = readBlob ? handleBlobRead : publicRoutes[url.pathname];
    if (!publicHandler) {
      if (!authorized(req)) {
        send(res, 401, { error: 'unauthorized' });
        return;
      }
      setBlobCookieHeader(res);
    }
    const handler = publicHandler ?? authRoutes[`${req.method ?? ''} ${url.pathname}`];
    await (handler ?? domainRequest)(req, res, url);
  }

  /** @param {ServerResponse} res @param {URL} url @returns {void} */
  function serveStatic(res, url) {
    const p = path.join(DIST, decodeURIComponent(url.pathname));
    if (p !== DIST && !p.startsWith(DIST + path.sep)) {
      send(res, 403, { error: 'forbidden' });
      return;
    }
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      send(res, 200, fs.readFileSync(p), MIME[path.extname(p)] ?? 'application/octet-stream', {
        'cache-control': url.pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-store',
      });
      return;
    }
    const index = path.join(DIST, 'index.html');
    if (fs.existsSync(index)) {
      send(res, 200, fs.readFileSync(index), 'text/html; charset=utf-8');
      return;
    }
    send(res, 404, { error: 'no app build' });
  }

  const server = createServer((req, res) => {
    res.once('finish', () => {
      if (closing !== undefined) {
        server.closeIdleConnections();
      }
    });
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        api(req, res, url).catch((/** @type {unknown} */ err) => {
          if (err instanceof StaleRevisionError) {
            send(res, 409, { error: err.message });
            return;
          }
          if (err instanceof PayloadTooLargeError && !res.headersSent && !res.destroyed) {
            sendPayloadTooLarge(req, res, err.message);
            return;
          }
          console.error(err);
          if (!res.headersSent && !res.destroyed) {
            send(res, 500, { error: 'internal' });
          } else if (!res.destroyed) {
            res.destroy(err instanceof Error ? err : undefined);
          }
        });
        return;
      }
      if (req.method !== 'GET') {
        send(res, 405, { error: 'method not allowed' });
        return;
      }
      serveStatic(res, url);
    } catch {
      if (!res.headersSent && !res.destroyed) {
        send(res, 400, { error: 'bad request' });
      }
    }
  });

  function dispose() {
    blobs.dispose();
    sqliteStore.close();
  }

  /** @returns {Promise<void>} */
  function close() {
    closing ??= new Promise(done => {
      for (const sub of subscribers) {
        sub.end();
      }
      subscribers.clear();
      const forceClose = setTimeout(() => server.closeAllConnections(), 5000);
      server.close(() => {
        clearTimeout(forceClose);
        done(null);
      });
    }).then(dispose);
    return closing;
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const addr = server.address();
      resolve({ server, port: typeof addr === 'object' && addr !== null ? addr.port : port, dataFile: DATA, distDir: DIST, close });
    });
  }).catch((/** @type {unknown} */ err) => {
    dispose();
    throw err;
  });
}

/* CLI entry */
const entryPath = process.argv[1];
if (entryPath !== undefined && entryPath !== '' && import.meta.url === pathToFileURL(entryPath).href) {
  const envToken = process.env.GR8R_TOKEN;
  if (envToken === undefined || envToken === '') {
    console.error('gr8r-server: GR8R_TOKEN is required (the sync bearer token).');
    process.exit(1);
  }
  const envHost = process.env.HOST;
  const envPort = process.env.PORT;
  const envData = process.env.GR8R_DATA;
  const envDist = process.env.DIST;
  const { promise: shutdown, resolve: stop } = Promise.withResolvers();
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  const { port, dataFile, distDir, close } = await startServer({
    port: envPort !== undefined && envPort !== '' ? Number(envPort) : 4180,
    host: envHost !== undefined && envHost !== '' ? envHost : '127.0.0.1',
    token: envToken,
    dataFile: envData !== undefined && envData !== '' ? envData : undefined,
    distDir: envDist !== undefined && envDist !== '' ? envDist : undefined,
  });
  console.log(`gr8r-server: http://localhost:${port} (state in ${dataFile}, app in ${distDir})`);
  await shutdown;
  await close();
  process.off('SIGTERM', stop);
  process.off('SIGINT', stop);
}
