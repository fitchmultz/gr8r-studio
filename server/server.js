/* Self-hosted server for Gr8r Studio: serves the built app and keeps the
   authoritative synced workspace state. See README "Self-hosting".

   GR8R_TOKEN=<secret> npm start
   Environment: PORT (4180), HOST (127.0.0.1), GR8R_TOKEN (required),
   GR8R_TRUST_BOOTSTRAP (tailnet | none | always), GR8R_GITHUB_WEBHOOK_SECRET (optional),
   GR8R_DATA (state file), DIST (static directory). */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DomainError, isPlainObject } from '../src/core/domain/base.js';
import { syncGitHubPullRequests } from '../src/core/domain/github.js';
import { taskFormatter } from '../src/core/domain/query.js';
import { resolveRequestAgent } from './api-input.js';
import { handleDomainApi } from './api.js';
import {
  SAFE_INLINE_BLOB_MIMES,
  blobRefCounts,
  buildBlobDisposition,
  createBlobStore,
  resolveBlobMime,
  resolveUploadNameAndMime,
  sanitizeStateBlobs,
} from './blobs.js';
import {
  MAX_BODY,
  MAX_REPLAY_BODY,
  PayloadTooLargeError,
  createSender,
  destroyOnStreamError,
  headerString,
  matchesETag,
  readBody,
  readJson,
  readRawBody,
  sendPayloadTooLarge,
  serveStatic,
  singleHeader,
} from './http-io.js';
import { IdempotencyConflictError, StaleRevisionError, liteState, parseJson, parseReplayRequest } from './sqlite-deltas.js';
import { SqliteWorkspaceStore } from './store-sqlite.js';
import { isValidSyncState } from './sync-validation.js';
import { createAuthVerifier, isTrustedPrivateRequest, normalizeTrustBootstrap, readLinuxDefaultGateway, verifyGitHubSignature } from './trust-auth.js';
import { editWorkspace } from './workspace-draft.js';

/**
 * @import { IncomingMessage, Server, ServerResponse } from 'node:http';
 * @import { WorkspaceState } from '../types/fork-domain.js';
 * @import { SendFn } from './http-io.js';
 * @import { CommitOptions, CommittedSnapshot, IdempotentWrite, Replay, StoreSnapshot } from './sqlite-deltas.js';
 */

/**
 * @typedef {{
 *   port?: number | undefined;
 *   host?: string | undefined;
 *   token: string;
 *   dataFile?: string | undefined;
 *   distDir?: string | undefined;
 *   trustBootstrap?: string | undefined;
 *   webhookSecret?: string | undefined;
 *   dockerLoopback?: boolean | undefined;
 *   maxBlobBytes?: number | undefined;
 *   blobLeaseMs?: number | undefined;
 *   blobDeleteGraceMs?: number | undefined;
 * }} ServerOptions
 * @typedef {{ server: Server; port: number; dataFile: string; distDir: string; close: () => Promise<void> }} RunningServer
 * @typedef {{ 'content-type': string; 'content-length': number; 'cache-control': string; 'x-gr8r-rev': string; 'x-gr8r-sha256': string }} BackupHeaders
 * @typedef {{ rev: number; dir: string; file: string; headers: Promise<BackupHeaders>; readers: number }} ActiveBackup
 * @typedef {(req: IncomingMessage, res: ServerResponse, url: URL, send: SendFn) => Promise<void> | void} RouteHandler
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
/* Binary attachments (screenshots, recordings, PDFs) are stored out-of-line on disk up to 50 MB. */
const MAX_BLOB_BYTES = 50 * 1024 * 1024;
const PENDING_BLOB_TTL_MS = 5 * 60 * 1000;
const DELETE_GRACE_TTL_MS = 30 * 1000;
const DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DELIVERIES = 2048;
const MAX_SSE_SUBSCRIBERS = 256;
const MAX_SSE_BACKPRESSURE_BYTES = 64 * 1024;
const idempotencyCapabilities = { idempotencyKeys: true, idempotencyReplayOnly: true };

/** @param {string} method @param {string} requestPath @returns {boolean} */
function eligibleForIdempotency(method, requestPath) {
  const pathname = requestPath.split('?', 1)[0] ?? '';
  return (
    ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method) &&
    pathname.startsWith('/api/') &&
    !pathname.startsWith('/api/blobs/') &&
    !['/api/sync', '/api/blobs', '/api/idempotency/replay', '/api/config', '/api/auth', '/api/webhooks/github'].includes(pathname)
  );
}

/** @param {IncomingMessage} req @param {string} method @param {string} requestPath @param {Buffer} raw @returns {string} */
function computeIdempotencyHash(req, method, requestPath, raw) {
  const sessionId = singleHeader(req.headers['x-gr8r-session']).trim();
  const scope = JSON.stringify({ method, path: requestPath, agent: resolveRequestAgent(req), sessionId });
  return createHash('sha256').update(scope).update(raw).digest('hex');
}

/** @param {string} method @param {string} pathname @returns {boolean} */
function isShutdownRejectedRoute(method, pathname) {
  return ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method) || pathname === '/api/events' || pathname === '/api/backup/sqlite';
}

/** @param {string | undefined} dataFile @param {string | undefined} distDir */
function resolveServerPaths(dataFile, distDir) {
  const dataPath = dataFile !== undefined && dataFile !== '' ? dataFile : path.join(HERE, 'data', 'state.sqlite');
  const distPath = path.resolve(distDir !== undefined && distDir !== '' ? distDir : path.join(HERE, '..', 'dist'));
  return { dataPath, blobsDir: path.join(path.dirname(dataPath), 'blobs'), distPath };
}

/** @param {ServerOptions} serverOptions */
function resolveServerConfig(serverOptions) {
  if (serverOptions.token === '') {
    throw new Error('startServer: token is required');
  }
  const blobLeaseMs = serverOptions.blobLeaseMs ?? PENDING_BLOB_TTL_MS;
  const dockerLoopback = serverOptions.dockerLoopback ?? process.env['GR8R_DOCKER_LOOPBACK'] === '1';
  return {
    port: serverOptions.port ?? 0,
    host: serverOptions.host ?? '127.0.0.1',
    token: serverOptions.token,
    ...resolveServerPaths(serverOptions.dataFile, serverOptions.distDir),
    trustMode: normalizeTrustBootstrap(serverOptions.trustBootstrap ?? process.env['GR8R_TRUST_BOOTSTRAP'] ?? 'tailnet'),
    ghWebhookSecret: (serverOptions.webhookSecret ?? process.env['GR8R_GITHUB_WEBHOOK_SECRET'] ?? '').trim(),
    dockerLoopbackGw: dockerLoopback ? readLinuxDefaultGateway() : null,
    maxBlobBytes: serverOptions.maxBlobBytes ?? MAX_BLOB_BYTES,
    blobLeaseMs,
    blobDeleteGraceMs: serverOptions.blobDeleteGraceMs ?? Math.min(DELETE_GRACE_TTL_MS, blobLeaseMs),
  };
}

/** @param {ServerOptions} serverOptions @returns {Promise<RunningServer>} */
export function startServer(serverOptions) {
  const {
    port,
    host,
    token,
    dataPath: DATA,
    blobsDir: BLOBS_DIR,
    distPath: DIST,
    trustMode,
    ghWebhookSecret,
    dockerLoopbackGw,
    maxBlobBytes,
    blobLeaseMs,
    blobDeleteGraceMs,
  } = resolveServerConfig(serverOptions);
  const { matchesToken, authorized, hasValidBlobCookie, setBlobCookieHeader } = createAuthVerifier(token);

  const sqliteStore = new SqliteWorkspaceStore(DATA);
  /** @type {StoreSnapshot} */
  let store;
  /** @type {ReturnType<typeof createBlobStore>} */
  let blobs;
  try {
    store = sqliteStore.read();
    blobs = createBlobStore(BLOBS_DIR, { getData: () => store.state?.data, blobLeaseMs, blobDeleteGraceMs });
  } catch (err) {
    sqliteStore.close();
    throw err;
  }

  function syncStoreFromDisk() {
    if (sqliteStore.currentRev() !== store.rev) {
      store = sqliteStore.read();
    }
  }

  /** @type {Map<ServerResponse, () => void>} */
  const subscribers = new Map();
  /** @type {Map<string, number>} */
  const deliveries = new Map();
  /** @type {Set<Promise<void>>} */
  const pendingBackupCleanups = new Set();
  /** @type {Promise<void> | undefined} */
  let closing;
  /** @type {ActiveBackup | undefined} */
  let activeBackup;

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

  /** @param {number} rev @returns {void} */
  function broadcastRevision(rev) {
    const msg = `event: rev\ndata: ${JSON.stringify({ rev })}\n\n`;
    for (const [sub, cleanup] of subscribers) {
      if (sub.destroyed || sub.writableEnded) {
        cleanup();
        continue;
      }
      if (sub.writableNeedDrain && sub.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        cleanup();
        sub.destroy();
        continue;
      }
      try {
        sub.write(msg);
      } catch {
        cleanup();
      }
    }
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
    try {
      blobs.reconcileCommit(prevCounts, state.data, Date.now(), isFullSync);
    } catch (err) {
      // SQLite already committed. Still notify subscribers and return the receipt.
      console.error(err);
    }
    broadcastRevision(committed.rev);
    return committed;
  }

  /** @param {IncomingMessage} req @returns {boolean} */
  const canReadBlob = req =>
    authorized(req) || hasValidBlobCookie(req) || trustMode === 'always' || (trustMode === 'tailnet' && isTrustedPrivateRequest(req, dockerLoopbackGw));

  /** @param {IncomingMessage} req @param {ServerResponse} res @param {URL} url @param {SendFn} send @returns {void} */
  function handleBlobRead(req, res, url, send) {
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
    /** @type {number} */
    let fd;
    try {
      fd = fs.openSync(blobPath, 'r');
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
        send(res, 404, { error: 'blob not found' });
        return;
      }
      throw err;
    }
    let handedOff = false;
    try {
      const stat = fs.fstatSync(fd);
      const meta = stat.isFile() ? blobs.readBlobMeta(blobId) : null;
      if (!stat.isFile() || !blobs.isReadableBlob(blobId, blobPath, meta)) {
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
      res.writeHead(200, { ...headers, 'content-length': stat.size });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(blobPath, { fd, autoClose: true });
      handedOff = true;
      pipeline(stream, res, err => destroyOnStreamError(res, err));
    } finally {
      if (!handedOff) {
        fs.closeSync(fd);
      }
    }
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

  /** @param {ServerResponse} res @param {Buffer} rawBuf @param {string} delivery @param {SendFn} send @returns {void} */
  function applyWebhookPr(res, rawBuf, delivery, send) {
    /** @type {unknown} */
    let payload;
    try {
      payload = parseJson(rawBuf.toString('utf8'));
    } catch (err) {
      if (err instanceof SyntaxError) {
        send(res, 400, { error: 'invalid body' });
        return;
      }
      throw err;
    }
    if (!store.state) {
      send(res, 503, { accepted: false, reason: 'uninitialized', rev: store.rev });
      return;
    }
    try {
      const { state, result } = editWorkspace(store.state, draft => syncGitHubPullRequests(draft.data, [payload]));
      if (result.changed) {
        commitState(state);
        rememberDelivery(delivery);
      }
      send(res, 200, { ok: true, changed: result.changed, rev: store.rev, updated: result.updatedTasks.map(taskFormatter(state.data)) });
    } catch (err) {
      if (err instanceof DomainError) {
        send(res, err.status !== 0 ? err.status : 400, { error: err.message });
        return;
      }
      throw err;
    }
  }

  /** @type {RouteHandler} */
  async function handleGitHubWebhook(req, res, _url, send) {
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
    const event = singleHeader(req.headers['x-github-event']).trim();
    if (event === 'ping' || event !== 'pull_request') {
      send(res, event === 'ping' ? 200 : 202, event === 'ping' ? { ok: true, event: 'ping' } : { accepted: false, event });
      return;
    }
    const delivery = singleHeader(req.headers['x-github-delivery']).trim();
    if (delivery !== '' && (deliveries.get(delivery) ?? 0) > Date.now()) {
      send(res, 200, { ok: true, duplicate: true, changed: false, rev: store.rev, updated: [] });
      return;
    }
    syncStoreFromDisk();
    applyWebhookPr(res, rawBuf, delivery, send);
  }

  /** @type {RouteHandler} */
  async function handleBlobUpload(req, res, url, send) {
    const buf = await readRawBody(req, maxBlobBytes, 'Blob');
    if (buf.length === 0) {
      send(res, 400, { error: 'Empty blob upload' });
      return;
    }
    const { name, mime } = resolveUploadNameAndMime(singleHeader(req.headers['x-file-name']), url.searchParams.get('name'), req.headers['content-type']);
    const blobId = createHash('sha256').update(buf).digest('hex');
    blobs.saveUpload(blobId, buf, name, mime);
    send(res, 201, { blobId, url: `/api/blobs/${blobId}?${new URLSearchParams({ name, mime }).toString()}`, name, mime, sizeBytes: buf.length });
  }

  /** @type {RouteHandler} */
  function handleEvents(req, res, _url, send) {
    if (closing !== undefined) {
      send(res, 503, { error: 'server shutting down' }, 'application/json', { connection: 'close' });
      return;
    }
    if (subscribers.size >= MAX_SSE_SUBSCRIBERS) {
      send(res, 503, { error: 'too many event subscribers' }, 'application/json', { connection: 'close' });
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
    const ping = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        cleanup();
        return;
      }
      if (res.writableNeedDrain) {
        return;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        cleanup();
      }
    }, 25000);
    ping.unref();
    const cleanup = () => {
      clearInterval(ping);
      subscribers.delete(res);
      req.off('close', cleanup);
      res.off('close', cleanup);
      res.off('error', cleanup);
    };
    subscribers.set(res, cleanup);
    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);
  }

  /** @param {string} dir @returns {Promise<void>} */
  function removeBackupDir(dir) {
    const cleanupPromise = fs.promises
      .rm(dir, { recursive: true, force: true })
      .catch((/** @type {unknown} */ err) => {
        console.error(err);
      })
      .finally(() => {
        pendingBackupCleanups.delete(cleanupPromise);
      });
    pendingBackupCleanups.add(cleanupPromise);
    return cleanupPromise;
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
        await removeBackupDir(snapshot.dir);
      }
    }
  }

  /** @type {RouteHandler} */
  async function handleSync(req, res, _url, send) {
    const parsed = await readJson(req, res, send);
    if (!parsed.ok) {
      return;
    }
    const body = parsed.value;
    if (!isPlainObject(body)) {
      send(res, 400, { error: 'invalid state' });
      return;
    }
    const baseRev = body['baseRev'];
    const state = body['state'];
    if (typeof baseRev !== 'number' || !Number.isSafeInteger(baseRev) || baseRev < 0 || !isValidSyncState(state)) {
      send(res, 400, { error: 'invalid state' });
      return;
    }
    syncStoreFromDisk();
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

  /** @type {Readonly<Record<string, RouteHandler>>} */
  const authRoutes = {
    'POST /api/blobs': handleBlobUpload,
    'GET /api/events': handleEvents,
    'GET /api/state': (req, res, url, send) => {
      const lite = url.searchParams.get('lite') === '1';
      const etag = `"rev-${store.rev}${lite ? '-lite' : ''}"`;
      const headers = { etag, 'cache-control': 'private, no-cache' };
      if (matchesETag(req, etag)) {
        res.writeHead(304, { ...headers, vary: 'Accept-Encoding' }).end();
        return;
      }
      send(res, 200, lite ? { rev: store.rev, lite: true, state: liteState(store.state) } : store, 'application/json', headers);
    },
    'GET /api/changes': (_req, res, url, send) => {
      const raw = url.searchParams.get('since');
      const since = raw !== null && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
      if (since === store.rev) {
        send(res, 200, { rev: store.rev, noop: true });
        return;
      }
      send(res, 200, Number.isSafeInteger(since) ? sqliteStore.changes(since, store.rev) : { rev: store.rev, reset: true });
    },
    'GET /api/status': (_req, res, _url, send) => {
      const blobIds = [...blobRefCounts(store.state?.data).keys()].sort();
      send(res, 200, { rev: store.rev, initialized: store.state !== null, storage: 'sqlite', ...idempotencyCapabilities, blobIds });
    },
    'GET /api/backup/sqlite': (_req, res) => handleBackup(res),
    'POST /api/sync': handleSync,
    'POST /api/idempotency/replay': (req, res, _url, send) => keyedRequest(req, res, send),
  };

  /** @type {RouteHandler} */
  function handleConfig(req, res, _url, send) {
    if (req.method !== 'GET') {
      send(res, 405, { error: 'method not allowed' });
      return;
    }
    const canBootstrap = authorized(req) || trustMode === 'always' || (trustMode === 'tailnet' && isTrustedPrivateRequest(req, dockerLoopbackGw));
    if (canBootstrap) {
      setBlobCookieHeader(res);
    }
    send(res, 200, { token: canBootstrap ? token : null, authRequired: !canBootstrap, ...idempotencyCapabilities }, 'application/json', {
      'cache-control': 'no-store',
      vary: 'Authorization, Host, Tailscale-User-Login, X-Forwarded-For',
    });
  }

  /** @type {RouteHandler} */
  async function handleAuth(req, res, _url, send) {
    if (req.method !== 'POST') {
      send(res, 405, { error: 'method not allowed' });
      return;
    }
    const parsed = await readJson(req, res, send, true);
    if (!parsed.ok) {
      return;
    }
    if (!authorized(req) && !matchesToken(isPlainObject(parsed.value) ? parsed.value['token'] : undefined)) {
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

  /** @type {RouteHandler} */
  function domainRequest(req, res, url, send) {
    const method = req.method ?? '';
    const requestPath = url.pathname + url.search;
    const options = { req, res, url, getStore, inboxRev: sqliteStore.inboxRev, changesSince, commitState, send, hasBlob, hasAttachableBlob };
    if (req.headers['idempotency-key'] === undefined || !eligibleForIdempotency(method, requestPath)) {
      // Unkeyed no-ops never reach a commit or receipt revision check.
      const readUnkeyedBody = async () => {
        const body = await readBody(req);
        syncStoreFromDisk();
        return body;
      };
      return handleDomainApi({ ...options, readBody: readUnkeyedBody });
    }
    return keyedRequest(req, res, send, {
      method,
      path: requestPath,
      write: (raw, idempotency) => handleDomainApi({ ...options, readBody: async () => raw.toString('utf8'), idempotency, syncStoreFromDisk }),
    });
  }

  /**
   * @param {IncomingMessage} req
   * @param {ServerResponse} res
   * @param {SendFn} send
   * @param {{ method: string; path: string; write: (raw: Buffer, receipt: IdempotentWrite) => Promise<void> }} [target]
   * @returns {Promise<void>}
   */
  async function keyedRequest(req, res, send, target) {
    res.setHeader('x-gr8r-idempotency', '1');
    const header = req.headers['idempotency-key'];
    const key = singleHeader(header).trim();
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

  /** @type {Readonly<Record<string, RouteHandler>>} */
  const publicRoutes = { '/api/config': handleConfig, '/api/auth': handleAuth, '/api/webhooks/github': handleGitHubWebhook };

  /** @param {IncomingMessage} req @param {ServerResponse} res @param {URL} url @param {SendFn} send @returns {Promise<void>} */
  async function api(req, res, url, send) {
    const method = req.method ?? '';
    if (closing !== undefined && isShutdownRejectedRoute(method, url.pathname)) {
      send(res, 503, { error: 'server shutting down' }, 'application/json', { connection: 'close' });
      return;
    }
    const readBlob = url.pathname.startsWith('/api/blobs/') && (method === 'GET' || method === 'HEAD');
    /** @type {RouteHandler | undefined} */
    let publicHandler;
    if (readBlob) {
      publicHandler = handleBlobRead;
    } else if (Object.hasOwn(publicRoutes, url.pathname)) {
      publicHandler = publicRoutes[url.pathname];
    }
    if (!publicHandler) {
      if (!authorized(req)) {
        send(res, 401, { error: 'unauthorized' });
        return;
      }
      setBlobCookieHeader(res);
    }
    if (method === 'GET' || method === 'HEAD') {
      syncStoreFromDisk();
    }
    const routeKey = `${method} ${url.pathname}`;
    const authHandler = Object.hasOwn(authRoutes, routeKey) ? authRoutes[routeKey] : undefined;
    const handler = publicHandler ?? authHandler ?? domainRequest;
    await handler(req, res, url, send);
  }

  const server = createServer((req, res) => {
    const send = createSender(headerString(req.headers['accept-encoding']));
    res.once('finish', () => {
      if (closing !== undefined) {
        server.closeIdleConnections();
      }
    });
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        api(req, res, url, send).catch((/** @type {unknown} */ err) => {
          if (err instanceof StaleRevisionError) {
            send(res, 409, { error: err.message });
            return;
          }
          if (err instanceof PayloadTooLargeError && !res.headersSent && !res.destroyed) {
            sendPayloadTooLarge(req, res, err.message, send);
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
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        send(res, 405, { error: 'method not allowed' });
        return;
      }
      serveStatic(res, url, DIST, send);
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
  async function drainAndDispose() {
    const leftover = activeBackup;
    if (leftover !== undefined) {
      activeBackup = undefined;
      await leftover.headers.catch(() => undefined);
      await removeBackupDir(leftover.dir);
    }
    await Promise.allSettled(pendingBackupCleanups);
    dispose();
  }

  /** @returns {Promise<void>} */
  function close() {
    closing ??= new Promise(done => {
      for (const [sub, cleanup] of subscribers) {
        cleanup();
        sub.end();
      }
      const forceClose = setTimeout(() => server.closeAllConnections(), 5000);
      server.close(() => {
        clearTimeout(forceClose);
        done(null);
      });
    }).then(drainAndDispose);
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
  const envToken = process.env['GR8R_TOKEN'];
  if (envToken === undefined || envToken === '') {
    console.error('gr8r-server: GR8R_TOKEN is required (the sync bearer token).');
    process.exit(1);
  }
  const envHost = process.env['HOST'];
  const envPort = process.env['PORT'];
  const envData = process.env['GR8R_DATA'];
  const envDist = process.env['DIST'];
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
