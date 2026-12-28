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
import { DomainError, UNSAFE_OBJECT_IDS, isPlainObject, taskFormatter, syncGitHubPullRequests } from '../src/core/domain.js';
import { handleDomainApi } from './api.js';
import { writeFileAtomic } from './atomic-file.js';
import { blobRefCounts, sanitizeStateBlobs } from './blobs.js';
import { liteState, SqliteWorkspaceStore, WORKSPACE_TABLES } from './store-sqlite.js';
import { editWorkspace } from './workspace-draft.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/* The workspace blob is ~100 KB; 10 MB bounds request memory while leaving room to grow. */
const MAX_BODY = 10 * 1024 * 1024;
/* Binary attachments (screenshots, recordings, PDFs) are stored out-of-line on disk up to 50 MB. */
const MAX_BLOB_BYTES = 50 * 1024 * 1024;
const PENDING_BLOB_TTL_MS = 5 * 60 * 1000;
const DELETE_GRACE_TTL_MS = 30 * 1000;
const DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DELIVERIES = 2048;
const SAFE_INLINE_BLOB_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain']);
const EXT_BLOB_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.json': 'application/json',
  '.csv': 'text/csv; charset=utf-8',
  '.zip': 'application/zip',
};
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

function stripV4Mapped(raw) {
  const s = String(raw || '')
    .trim()
    .replace(/%[^%]+$/, '');
  return /^::ffff:/i.test(s) && s.includes('.') ? s.slice(7) : s;
}

function isTailnetIp(raw) {
  const ip = stripV4Mapped(raw);
  const ver = net.isIP(ip);
  return !!ver && TAILNET_IPS.check(ip, ver === 6 ? 'ipv6' : 'ipv4');
}

function readLinuxDefaultGateway() {
  try {
    for (const line of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols[1] === '00000000' && /^[0-9A-Fa-f]{8}$/.test(cols[2])) {
        const n = Number.parseInt(cols[2], 16);
        return `${n & 255}.${(n >>> 8) & 255}.${(n >>> 16) & 255}.${(n >>> 24) & 255}`;
      }
    }
  } catch {
    /* non-Linux host */
  }
  return null;
}

const DOCKER_LOOPBACK_GW = process.env.GR8R_DOCKER_LOOPBACK === '1' ? readLinuxDefaultGateway() : null;

function isLocalOrTailnetSocket(raw) {
  const ip = stripV4Mapped(raw);
  return ip === '127.0.0.1' || ip === '::1' || (DOCKER_LOOPBACK_GW !== null && ip === DOCKER_LOOPBACK_GW) || isTailnetIp(ip);
}

export function normalizeTrustBootstrap(val = 'tailnet') {
  const norm = String(val ?? 'tailnet')
    .trim()
    .toLowerCase();
  if (!norm || norm === 'tailnet') return 'tailnet';
  if (['none', 'false', '0', 'off'].includes(norm)) return 'none';
  if (['always', 'all', 'true', '1'].includes(norm)) return 'always';
  throw new Error(`Invalid trustBootstrap "${val}". Expected tailnet, none, or always.`);
}

/* Direct loopback / direct tailnet sockets bootstrap without extra headers.
   Proxied requests only bootstrap when Tailscale Serve injects Tailscale-User-Login
   (which Serve strips from incoming traffic and never sets on Funnel) on a .ts.net
   Host over a single tailnet X-Forwarded-For hop, with no public edge/Funnel headers. */
function bareHost(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  if (!s) return '';
  return s.startsWith('[') ? s.slice(1, s.indexOf(']')) : s.replace(/:\d+$/, '');
}

export function isTrustedPrivateRequest(req) {
  if (!isLocalOrTailnetSocket(req.socket?.remoteAddress)) return false;
  if (
    req.headers['tailscale-funnel-request'] ||
    req.headers['cf-connecting-ip'] ||
    req.headers['cf-ray'] ||
    req.headers['true-client-ip'] ||
    req.headers['cdn-loop']
  ) {
    return false;
  }
  const host = bareHost(req.headers.host);
  if (!host) return false;
  const forwarded = Boolean(
    req.headers['x-forwarded-for'] || req.headers['x-forwarded-proto'] || req.headers['x-forwarded-host'] || req.headers['x-real-ip'] || req.headers.forwarded,
  );
  if (!forwarded) {
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || isTailnetIp(host);
  }
  const fwdHost = req.headers['x-forwarded-host'] ? bareHost(req.headers['x-forwarded-host']) : host;
  if (!host.endsWith('.ts.net') || !fwdHost.endsWith('.ts.net')) return false;
  if (!String(req.headers['tailscale-user-login'] || '').trim()) return false;
  const hops = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return hops.length === 1 && isTailnetIp(hops[0]);
}

function matchesETag(req, tag) {
  return String(req.headers['if-none-match'] || '')
    .split(',')
    .some(raw => raw.trim() === '*' || raw.trim().replace(/^W\//, '') === tag);
}

function responseEncoding(header = '') {
  const weights = new Map(
    header
      .toLowerCase()
      .split(',')
      .map(part => {
        const [name, q = '1'] = part.trim().split(/\s*;\s*q\s*=\s*/);
        return [name, Number(q)];
      }),
  );
  const weight = name => weights.get(name) ?? weights.get('*') ?? 0;
  return ['gzip', 'br'].filter(k => weight(k) > 0).sort((a, b) => weight(b) - weight(a))[0];
}

function safeMime(value) {
  if (typeof value !== 'string') return '';
  const mime = value.trim();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:;[ \t]*charset=[a-z0-9._-]+)?$/i.test(mime) ? mime : '';
}

function hasUnsafeOwnKey(obj) {
  for (const key of Object.keys(obj)) {
    if (UNSAFE_OBJECT_IDS.has(key)) return true;
  }
  return false;
}

function isStrictPlainObject(value) {
  return isPlainObject(value) && Object.getPrototypeOf(value) === Object.prototype && !hasUnsafeOwnKey(value);
}

function validSyncRow(row) {
  return (
    isPlainObject(row) &&
    Object.getPrototypeOf(row) === Object.prototype &&
    typeof row.id === 'string' &&
    row.id.trim() !== '' &&
    !UNSAFE_OBJECT_IDS.has(row.id)
  );
}

const SYNC_ROW_COLLECTIONS = [...WORKSPACE_TABLES, 'members', 'teams', 'labels', 'events', 'savedViews', 'workspaces'];
const SYNC_DATA_OBJECTS = ['ws', 'prWatermarks'];

function isValidSyncState(state) {
  if (!isStrictPlainObject(state)) return false;
  if (!isStrictPlainObject(state.data) || !Array.isArray(state.data.tasks)) return false;
  for (const table of SYNC_ROW_COLLECTIONS) {
    const rows = state.data[table];
    if (rows === undefined) continue;
    if (!Array.isArray(rows)) return false;
    const seen = new Set();
    for (const row of rows) {
      if (!validSyncRow(row) || seen.has(row.id)) return false;
      seen.add(row.id);
    }
  }
  if (state.data.projOrder !== undefined) {
    if (!Array.isArray(state.data.projOrder)) return false;
    for (const id of state.data.projOrder) {
      if (typeof id !== 'string' || id.trim() === '' || UNSAFE_OBJECT_IDS.has(id)) return false;
    }
  }
  for (const field of SYNC_DATA_OBJECTS) {
    if (state.data[field] !== undefined && !isPlainObject(state.data[field])) return false;
  }
  if (state.prefs !== undefined && !isStrictPlainObject(state.prefs)) return false;
  if (state.views !== undefined) {
    if (!isStrictPlainObject(state.views)) return false;
    for (const value of Object.values(state.views)) {
      if (!isStrictPlainObject(value)) return false;
    }
  }
  if (state.collapsed !== undefined && typeof state.collapsed !== 'boolean') return false;
  return true;
}

function formatByteLimit(bytes) {
  return bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MB` : `${bytes} bytes`;
}

function isPayloadTooLarge(err) {
  return !!err && typeof err === 'object' && 'code' in err && err.code === 'PAYLOAD_TOO_LARGE';
}

function verifyGitHubSignature(rawBuf, sigHeader, secret) {
  if (!secret || typeof sigHeader !== 'string' || !/^sha256=[0-9a-f]{64}$/i.test(sigHeader)) return false;
  const expected = createHmac('sha256', secret).update(rawBuf).digest();
  const actual = Buffer.from(sigHeader.slice(7), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function startServer({
  port = 0,
  host = '127.0.0.1',
  token,
  dataFile,
  distDir,
  trustBootstrap = process.env.GR8R_TRUST_BOOTSTRAP || 'tailnet',
  webhookSecret = process.env.GR8R_GITHUB_WEBHOOK_SECRET || '',
  maxBlobBytes = MAX_BLOB_BYTES,
  blobLeaseMs = PENDING_BLOB_TTL_MS,
  blobDeleteGraceMs = Math.min(DELETE_GRACE_TTL_MS, blobLeaseMs),
}) {
  if (!token) throw new Error('startServer: token is required');
  const trustMode = normalizeTrustBootstrap(trustBootstrap);
  const ghWebhookSecret = String(webhookSecret || '').trim();
  const tokenKey = createHash('sha256').update(token).digest();
  const blobSessionCookie = createHmac('sha256', tokenKey).update('gr8r-blob-read-v1').digest('hex');
  const matchesToken = candidate =>
    typeof candidate === 'string' && candidate.length > 0 && timingSafeEqual(createHash('sha256').update(candidate).digest(), tokenKey);
  const hasValidBlobCookie = req => {
    const raw = String(req.headers.cookie || '');
    for (const part of raw.split(';')) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k === 'gr8r_blob' && v.length === blobSessionCookie.length) {
        const a = Buffer.from(v);
        const b = Buffer.from(blobSessionCookie);
        if (a.length === b.length && timingSafeEqual(a, b)) return true;
      }
    }
    return false;
  };
  const DATA = dataFile || path.join(HERE, 'data', 'state.sqlite');
  const BLOBS_DIR = path.join(path.dirname(DATA), 'blobs');
  const DIST = path.resolve(distDir || path.join(HERE, '..', 'dist'));
  const sqliteStore = new SqliteWorkspaceStore(DATA);
  let store = sqliteStore.read();
  const subscribers = new Set();
  const deliveries = new Map();
  const sweepTimers = new Set();
  let closing;
  let activeBackup;

  async function prepareBackup(file) {
    const rev = await sqliteStore.backupTo(file);
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return {
      'content-type': 'application/vnd.sqlite3',
      'content-length': fs.statSync(file).size,
      'cache-control': 'no-store',
      'x-gr8r-rev': String(rev),
      'x-gr8r-sha256': hash.digest('hex'),
    };
  }

  const readBlobMeta = blobId => {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(BLOBS_DIR, `${blobId}.json`), 'utf8'));
      meta.mime = safeMime(meta.mime);
      return meta;
    } catch {
      return null;
    }
  };
  const hasBlob = blobId => {
    if (!/^[0-9a-f]{64}$/.test(String(blobId || '')) || !fs.existsSync(path.join(BLOBS_DIR, blobId))) return false;
    const meta = readBlobMeta(blobId);
    if (!meta?.deletedUntil) return true;
    const now = Date.now();
    const hasUploadLease = Array.isArray(meta.leases) && meta.leases.some(exp => exp > now);
    return hasUploadLease || now < meta.deletedUntil;
  };
  const hasAttachableBlob = blobId => {
    if (!hasBlob(blobId)) return false;
    const meta = readBlobMeta(blobId);
    if (!meta?.deletedUntil) return true;
    const now = Date.now();
    const hasUploadLease = Array.isArray(meta.leases) && meta.leases.some(exp => exp > now);
    return hasUploadLease || blobRefCounts(store.state?.data).has(blobId);
  };
  const writeBlobMeta = (blobId, meta) => {
    const dest = path.join(BLOBS_DIR, blobId);
    if (!fs.existsSync(dest)) return;
    const file = `${dest}.json`;
    const existing = fs.lstatSync(file, { throwIfNoEntry: false });
    const permissions = existing?.isFile() ? { finalMode: existing.mode & 0o777, preserveGid: existing.gid } : {};
    writeFileAtomic(file, JSON.stringify(meta), { mode: 0o600, ...permissions });
  };
  const unlinkBlob = blobId => {
    try {
      fs.rmSync(path.join(BLOBS_DIR, blobId), { force: true });
      fs.rmSync(path.join(BLOBS_DIR, `${blobId}.json`), { force: true });
    } catch {
      /* best-effort unreferenced blob cleanup */
    }
  };
  const scheduleSweep = delayMs => {
    const tm = setTimeout(
      () => {
        sweepTimers.delete(tm);
        sweepPendingBlobs();
      },
      Math.max(1, delayMs) + 25,
    );
    tm.unref?.();
    sweepTimers.add(tm);
  };
  function sweepPendingBlobs(now = Date.now(), { sweepAllUnreferenced = false, armTimers = false } = {}) {
    if (!fs.existsSync(BLOBS_DIR)) return;
    const refCounts = blobRefCounts(store.state?.data);
    for (const file of fs.readdirSync(BLOBS_DIR, { withFileTypes: true })) {
      if (!file.isFile()) continue;
      const entry = file.name;
      if (entry.endsWith('.tmp')) {
        fs.rmSync(path.join(BLOBS_DIR, entry), { force: true });
        continue;
      }
      if (!/^[0-9a-f]{64}$/.test(entry) || refCounts.has(entry)) continue;
      const meta = readBlobMeta(entry);
      let liveLeases = Array.isArray(meta?.leases) ? meta.leases.filter(exp => exp > now) : [];
      const deletedUntil = typeof meta?.deletedUntil === 'number' && meta.deletedUntil > now ? meta.deletedUntil : 0;
      let isPending = meta?.pending === true;
      if (!meta) {
        try {
          const exp = fs.statSync(path.join(BLOBS_DIR, entry)).mtimeMs + blobLeaseMs;
          isPending = true;
          if (exp > now) liveLeases = [exp];
        } catch {
          continue;
        }
      }
      const maxHold = Math.max(0, ...liveLeases, deletedUntil);
      if (maxHold > now && !(sweepAllUnreferenced && liveLeases.length === 0)) {
        if (armTimers) scheduleSweep(maxHold - now);
        continue;
      }
      if (sweepAllUnreferenced || isPending) {
        unlinkBlob(entry);
      }
    }
  }
  sweepPendingBlobs(Date.now(), { armTimers: true });

  const broadcastRev = rev => {
    const msg = `event: rev\ndata: ${JSON.stringify({ rev })}\n\n`;
    for (const sub of subscribers) {
      try {
        sub.write(msg);
      } catch {
        subscribers.delete(sub);
      }
    }
  };
  const commitState = (state, { isFullSync = false } = {}) => {
    const prevCounts = blobRefCounts(store.state?.data);
    store = sqliteStore.commit(state, store, { isFullSync });
    const now = Date.now();
    const nextCounts = blobRefCounts(state?.data);
    for (const [bid, nextCount] of nextCounts) {
      const prevCount = prevCounts.get(bid) || 0;
      if (nextCount === prevCount) continue;
      const meta = readBlobMeta(bid);
      if (meta) {
        const liveLeases = Array.isArray(meta.leases) ? meta.leases.filter(exp => exp > now) : [];
        if (nextCount > prevCount) liveLeases.splice(0, nextCount - prevCount);
        if (meta.pending !== false || meta.deletedUntil || !Array.isArray(meta.leases) || meta.leases.length !== liveLeases.length) {
          writeBlobMeta(bid, { ...meta, pending: false, deletedUntil: 0, leases: liveLeases });
        }
      }
    }
    for (const [bid] of prevCounts) {
      if (!nextCounts.has(bid)) {
        const meta = readBlobMeta(bid);
        const liveLeases = Array.isArray(meta?.leases) ? meta.leases.filter(exp => exp > now) : [];
        if (liveLeases.length > 0 && meta) {
          writeBlobMeta(bid, { ...meta, pending: true, deletedUntil: 0, leases: liveLeases });
          scheduleSweep(Math.max(...liveLeases) - now);
        } else if (blobDeleteGraceMs > 0) {
          writeBlobMeta(bid, { ...(meta || {}), pending: true, deletedUntil: now + blobDeleteGraceMs, leases: [] });
          scheduleSweep(blobDeleteGraceMs);
        } else {
          unlinkBlob(bid);
        }
      }
    }
    sweepPendingBlobs(now, { sweepAllUnreferenced: isFullSync });
    broadcastRev(store.rev);
    return store;
  };

  const authorized = req => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    return !!m && matchesToken(m[1]);
  };
  const send = (res, code, body, type = 'application/json', extra = {}) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    if (buf.length >= 1024 && /^(application\/json|text\/)/.test(type)) {
      const encoding = responseEncoding(res.req.headers['accept-encoding']);
      extra = { ...extra, vary: [extra.vary, 'Accept-Encoding'].filter(Boolean).join(', ') };
      if (encoding) {
        res.writeHead(code, { 'content-type': type, ...extra, 'content-encoding': encoding });
        const compressor = encoding === 'br' ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }) : createGzip();
        pipeline(Readable.from([buf]), compressor, res, () => {});
        return;
      }
    }
    res.writeHead(code, { 'content-type': type, 'content-length': buf.length, ...extra });
    res.end(buf);
  };
  const readRawBody = (req, limit = MAX_BODY) =>
    new Promise((resolve, reject) => {
      let n = 0;
      let overLimit = false;
      let settled = false;
      const hardCap = limit + 16 * 1024 * 1024;
      const chunks = [];
      const cleanup = () => {
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
      };
      const failTooLarge = () => {
        if (settled) return;
        settled = true;
        cleanup();
        req.pause();
        const err = new Error('body too large');
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
      };
      const onData = c => {
        n += c.length;
        if (n > limit) {
          if (!overLimit) {
            overLimit = true;
            chunks.length = 0;
          }
          if (n > hardCap) failTooLarge();
          return;
        }
        chunks.push(c);
      };
      const onEnd = () => {
        if (settled) return;
        if (overLimit) {
          failTooLarge();
          return;
        }
        settled = true;
        cleanup();
        resolve(Buffer.concat(chunks));
      };
      const onError = err => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
    });
  const sendPayloadTooLarge = (req, res, message) => {
    const teardown = () => {
      res.off('finish', teardown);
      res.off('close', teardown);
      req.removeAllListeners('data');
      req.removeAllListeners('end');
      req.removeAllListeners('error');
      if (!req.complete) req.destroy();
    };
    res.once('finish', teardown);
    res.once('close', teardown);
    return send(res, 413, { error: message }, 'application/json', { connection: 'close' });
  };
  const readBody = req => readRawBody(req).then(buf => buf.toString('utf8'));
  const setBlobCookieHeader = res => {
    res.setHeader('set-cookie', `gr8r_blob=${blobSessionCookie}; Path=/api/blobs; Max-Age=2592000; HttpOnly; SameSite=Strict`);
  };

  async function api(req, res, url) {
    /* On loopback and private Tailscale Serve routes, /api/config bootstraps
       GR8R_TOKEN so browsers on the tailnet need no separate login. Public
       tunnels, Funnel, non-tailnet proxies, or GR8R_TRUST_BOOTSTRAP=none
       withhold the token until the caller presents GR8R_TOKEN explicitly. */
    if (url.pathname === '/api/config') {
      if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });
      const canBootstrap = authorized(req) || trustMode === 'always' || (trustMode === 'tailnet' && isTrustedPrivateRequest(req));
      if (canBootstrap) setBlobCookieHeader(res);
      return send(res, 200, { token: canBootstrap ? token : null, authRequired: !canBootstrap }, 'application/json', {
        'cache-control': 'no-store',
        vary: 'Authorization, Host, Tailscale-User-Login, X-Forwarded-For',
      });
    }
    if (url.pathname === '/api/auth') {
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
      let body;
      try {
        const raw = await readBody(req);
        body = raw.trim() ? JSON.parse(raw) : {};
      } catch (err) {
        if (isPayloadTooLarge(err)) return sendPayloadTooLarge(req, res, `Body exceeds ${formatByteLimit(MAX_BODY)} limit`);
        return send(res, 400, { error: 'invalid body' });
      }
      const ok = authorized(req) || matchesToken(body?.token);
      if (!ok) return send(res, 401, { error: 'unauthorized' }, 'application/json', { 'cache-control': 'no-store' });
      setBlobCookieHeader(res);
      return send(res, 200, { ok: true }, 'application/json', { 'cache-control': 'no-store' });
    }
    if (url.pathname.startsWith('/api/blobs/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const canRead = authorized(req) || hasValidBlobCookie(req) || trustMode === 'always' || (trustMode === 'tailnet' && isTrustedPrivateRequest(req));
      if (!canRead) return send(res, 401, { error: 'unauthorized' });
      const blobId = url.pathname.slice('/api/blobs/'.length).toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(blobId)) return send(res, 400, { error: 'invalid blob id' });
      const blobPath = path.join(BLOBS_DIR, blobId);
      if (!fs.existsSync(blobPath)) return send(res, 404, { error: 'blob not found' });
      const meta = readBlobMeta(blobId) || {};
      if (meta.deletedUntil) {
        const now = Date.now();
        const hasUploadLease = Array.isArray(meta.leases) && meta.leases.some(exp => exp > now);
        if (!hasUploadLease && !blobRefCounts(store.state?.data).has(blobId)) {
          return send(res, 404, { error: 'blob not found' });
        }
      }
      const effectiveMime = safeMime(url.searchParams.get('mime')) || meta.mime || 'application/octet-stream';
      const rawMime = String(effectiveMime).split(';')[0].trim().toLowerCase();
      const forceDownload = url.searchParams.get('download') === '1' || !SAFE_INLINE_BLOB_MIMES.has(rawMime);
      const effectiveName =
        String(url.searchParams.get('name') || meta.name || blobId)
          .replace(/[/\\\r\n]/g, '_')
          .trim() || blobId;
      const asciiName =
        effectiveName
          .normalize('NFKD')
          .replace(/[^\x20-\x7e]/g, '_')
          .replace(/["\\;]/g, '_')
          .trim() || blobId;
      const utf8Star = encodeURIComponent(effectiveName).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
      const disposition =
        asciiName === effectiveName
          ? `${forceDownload ? 'attachment' : 'inline'}; filename="${asciiName}"`
          : `${forceDownload ? 'attachment' : 'inline'}; filename="${asciiName}"; filename*=UTF-8''${utf8Star}`;
      const headers = {
        'content-type': effectiveMime,
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
        'content-disposition': disposition,
      };
      headers.etag = `"${blobId}"`;
      if (matchesETag(req, headers.etag)) return res.writeHead(304, headers).end();
      res.writeHead(200, { ...headers, 'content-length': fs.statSync(blobPath).size });
      if (req.method === 'HEAD') return res.end();
      pipeline(fs.createReadStream(blobPath), res, () => {});
      return;
    }
    if (url.pathname === '/api/webhooks/github') {
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
      if (!ghWebhookSecret) return send(res, 503, { error: 'github webhook is not configured' });
      let rawBuf;
      try {
        rawBuf = await readRawBody(req);
      } catch (err) {
        if (isPayloadTooLarge(err)) return sendPayloadTooLarge(req, res, `Body exceeds ${formatByteLimit(MAX_BODY)} limit`);
        throw err;
      }
      if (!verifyGitHubSignature(rawBuf, req.headers['x-hub-signature-256'], ghWebhookSecret)) {
        return send(res, 401, { error: 'invalid signature' });
      }
      const event = String(req.headers['x-github-event'] || '').trim();
      if (event === 'ping') return send(res, 200, { ok: true, event: 'ping' });
      if (event !== 'pull_request') return send(res, 202, { accepted: false, event });
      const delivery = req.headers['x-github-delivery']?.trim();
      if (delivery && deliveries.get(delivery) > Date.now()) {
        return send(res, 200, { ok: true, duplicate: true, changed: false, rev: store.rev, updated: [] });
      }
      let payload;
      try {
        payload = JSON.parse(rawBuf.toString('utf8'));
      } catch {
        return send(res, 400, { error: 'invalid body' });
      }
      if (!store.state) return send(res, 202, { accepted: false, reason: 'uninitialized', rev: store.rev });
      try {
        const { state, result } = editWorkspace(store.state, draft => syncGitHubPullRequests(draft.data, [payload]));
        const { changed, updatedTasks } = result;
        const rev = changed ? commitState(state).rev : store.rev;
        // Remember only successfully processed deliveries so GitHub can retry failures.
        if (delivery) {
          deliveries.delete(delivery);
          deliveries.set(delivery, Date.now() + DELIVERY_TTL_MS);
          if (deliveries.size > MAX_DELIVERIES) deliveries.delete(deliveries.keys().next().value);
        }
        return send(res, 200, {
          ok: true,
          changed,
          rev,
          updated: updatedTasks.map(taskFormatter(state.data)),
        });
      } catch (err) {
        if (err instanceof DomainError) return send(res, err.status || 400, { error: err.message });
        throw err;
      }
    }
    if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
    setBlobCookieHeader(res);
    if (url.pathname === '/api/blobs' && req.method === 'POST') {
      let buf;
      try {
        buf = await readRawBody(req, maxBlobBytes);
      } catch (err) {
        if (isPayloadTooLarge(err)) {
          return sendPayloadTooLarge(req, res, `Blob exceeds ${formatByteLimit(maxBlobBytes)} limit`);
        }
        throw err;
      }
      if (!buf.length) return send(res, 400, { error: 'Empty blob upload' });
      let rawName = '';
      const hdrName = req.headers['x-file-name'];
      if (hdrName) {
        try {
          rawName = decodeURIComponent(Array.isArray(hdrName) ? hdrName[0] : hdrName);
        } catch {
          rawName = String(Array.isArray(hdrName) ? hdrName[0] : hdrName);
        }
      }
      const name = (rawName || url.searchParams.get('name') || 'attachment.bin').replace(/[/\\]/g, '_').trim();
      const hdrType = safeMime(req.headers['content-type']);
      const extMime = EXT_BLOB_MIMES[path.extname(name).toLowerCase()];
      const mime = !hdrType || hdrType === 'application/octet-stream' ? extMime || 'application/octet-stream' : hdrType;
      const blobId = createHash('sha256').update(buf).digest('hex');
      fs.mkdirSync(BLOBS_DIR, { recursive: true, mode: 0o700 });
      const dest = path.join(BLOBS_DIR, blobId);
      if (!fs.existsSync(dest)) writeFileAtomic(dest, buf, { mode: 0o600 });
      const now = Date.now();
      const refCounts = blobRefCounts(store.state?.data);
      const prevMeta = readBlobMeta(blobId);
      const liveLeases = Array.isArray(prevMeta?.leases) ? prevMeta.leases.filter(exp => exp > now) : [];
      liveLeases.push(now + blobLeaseMs);
      const pending = refCounts.has(blobId) ? false : prevMeta ? prevMeta.pending !== false : true;
      writeBlobMeta(blobId, {
        name: prevMeta?.name || name,
        mime: prevMeta?.mime || mime,
        sizeBytes: buf.length,
        pending,
        deletedUntil: 0,
        leases: liveLeases,
      });
      scheduleSweep(blobLeaseMs);
      const qp = new URLSearchParams({ name, mime });
      return send(res, 201, {
        blobId,
        url: `/api/blobs/${blobId}?${qp.toString()}`,
        name,
        mime,
        sizeBytes: buf.length,
      });
    }
    if (url.pathname === '/api/events' && req.method === 'GET') {
      if (closing) return send(res, 503, { error: 'server shutting down' }, 'application/json', { connection: 'close' });
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.flushHeaders?.();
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
      return;
    }
    if (url.pathname === '/api/state' && req.method === 'GET') {
      const lite = url.searchParams.get('lite') === '1';
      const etag = `"rev-${store.rev}${lite ? '-lite' : ''}"`;
      const headers = { etag, 'cache-control': 'private, no-cache' };
      if (matchesETag(req, etag)) return res.writeHead(304, { ...headers, vary: 'Accept-Encoding' }).end();
      return send(res, 200, lite ? { rev: store.rev, lite: true, state: liteState(store.state) } : store, 'application/json', headers);
    }
    if (url.pathname === '/api/changes' && req.method === 'GET') {
      const raw = url.searchParams.get('since');
      const since = raw !== null && /^\d+$/.test(raw) ? Number(raw) : NaN;
      const rev = store.rev;
      if (since === rev) return send(res, 200, { rev, noop: true });
      return send(res, 200, Number.isSafeInteger(since) ? sqliteStore.changes(since, rev) : { rev, reset: true });
    }
    if (url.pathname === '/api/status' && req.method === 'GET') {
      return send(res, 200, {
        rev: store.rev,
        initialized: !!store.state,
        storage: 'sqlite',
        blobIds: [...blobRefCounts(store.state?.data).keys()].sort(),
      });
    }
    if (url.pathname === '/api/backup/sqlite' && req.method === 'GET') {
      // Share the snapshot and its digest, but stream independently to each reader.
      if (activeBackup?.rev !== store.rev) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-backup-'));
        const file = path.join(dir, 'state.sqlite');
        activeBackup = { rev: store.rev, dir, file, headers: prepareBackup(file), readers: 0 };
      }
      const snapshot = activeBackup;
      snapshot.readers++;
      try {
        const headers = await snapshot.headers;
        if (res.destroyed) return;
        res.writeHead(200, headers);
        await new Promise(resolve => pipeline(fs.createReadStream(snapshot.file), res, resolve));
      } finally {
        if (--snapshot.readers === 0) {
          if (activeBackup === snapshot) activeBackup = undefined;
          await fs.promises.rm(snapshot.dir, { recursive: true, force: true });
        }
      }
      return;
    }
    if (url.pathname === '/api/sync' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (err) {
        if (isPayloadTooLarge(err)) return sendPayloadTooLarge(req, res, `Body exceeds ${formatByteLimit(MAX_BODY)} limit`);
        return send(res, 400, { error: 'invalid body' });
      }
      if (!isPlainObject(body)) return send(res, 400, { error: 'invalid state' });
      const { baseRev, state } = body;
      if (typeof baseRev !== 'number' || !Number.isSafeInteger(baseRev) || baseRev < 0 || !isValidSyncState(state)) {
        return send(res, 400, { error: 'invalid state' });
      }
      if (baseRev !== store.rev) return send(res, 409, store);
      const prevCounts = blobRefCounts(store.state?.data);
      // JSON.parse already gave this request an isolated snapshot.
      const { changed: blobSanitized, droppedFiles } = sanitizeStateBlobs(state.data, prevCounts, hasBlob);
      commitState(state, { isFullSync: true });
      return send(res, 200, {
        rev: store.rev,
        ...(blobSanitized ? { merged: true, state: store.state } : {}),
        ...(droppedFiles.length ? { droppedFiles } : {}),
      });
    }
    return handleDomainApi({
      req,
      res,
      url,
      getStore: () => store,
      inboxRev: sqliteStore.inboxRev,
      changesSince: since => sqliteStore.changes(since, store.rev),
      commitState,
      readBody,
      send,
      hasBlob,
      hasAttachableBlob,
    });
  }

  function serveStatic(res, url) {
    const p = path.join(DIST, decodeURIComponent(url.pathname));
    if (p !== DIST && !p.startsWith(DIST + path.sep)) return send(res, 403, { error: 'forbidden' });
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      return send(res, 200, fs.readFileSync(p), MIME[path.extname(p)] || 'application/octet-stream', {
        'cache-control': url.pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-store',
      });
    }
    /* every route is hash-based, so anything unknown falls back to the app */
    const index = path.join(DIST, 'index.html');
    if (fs.existsSync(index)) return send(res, 200, fs.readFileSync(index), 'text/html; charset=utf-8');
    send(res, 404, { error: 'no app build' });
  }

  const server = createServer((req, res) => {
    res.once('finish', () => {
      if (closing) server.closeIdleConnections();
    });
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        api(req, res, url).catch(e => {
          console.error(e);
          if (isPayloadTooLarge(e) && !res.headersSent && !res.destroyed) {
            sendPayloadTooLarge(req, res, `Body exceeds ${formatByteLimit(MAX_BODY)} limit`);
            return;
          }
          if (!res.headersSent && !res.destroyed) send(res, 500, { error: 'internal' });
          else if (!res.destroyed) res.destroy(e instanceof Error ? e : undefined);
        });
        return;
      }
      if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });
      serveStatic(res, url);
    } catch {
      /* a malformed request target or undecodable path must never take the server down */
      if (!res.headersSent && !res.destroyed) send(res, 400, { error: 'bad request' });
    }
  });

  function dispose() {
    for (const tm of sweepTimers) clearTimeout(tm);
    sweepTimers.clear();
    sqliteStore.close();
  }

  function close() {
    closing ??= new Promise(done => {
      for (const sub of subscribers) sub.end();
      subscribers.clear();
      // Leave time for SQLite to close before Docker's default 10-second stop deadline.
      const forceClose = setTimeout(() => server.closeAllConnections(), 5000);
      server.close(() => {
        clearTimeout(forceClose);
        done();
      });
    }).then(dispose);
    return closing;
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve({ server, port: server.address().port, dataFile: DATA, distDir: DIST, close });
    });
  }).catch(err => {
    dispose();
    throw err;
  });
}

/* CLI entry */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.GR8R_TOKEN) {
    console.error('gr8r-server: GR8R_TOKEN is required (the sync bearer token).');
    process.exit(1);
  }
  // Remember signals during startup and close only once, even if more arrive during the drain.
  const { promise: shutdown, resolve: stop } = Promise.withResolvers();
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  const { port, dataFile, distDir, close } = await startServer({
    port: +(process.env.PORT || 4180),
    host: process.env.HOST || '127.0.0.1',
    token: process.env.GR8R_TOKEN,
    dataFile: process.env.GR8R_DATA,
    distDir: process.env.DIST,
  });
  console.log(`gr8r-server: http://localhost:${port} (state in ${dataFile}, app in ${distDir})`);
  await shutdown;
  await close();
  process.off('SIGTERM', stop);
  process.off('SIGINT', stop);
}
