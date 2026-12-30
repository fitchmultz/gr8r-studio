import { buildAttachmentBlobUrl } from '../src/core/domain/files.js';
import { isPlainObject } from '../src/core/domain/base.js';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './atomic-file.js';

/**
 * @typedef {Record<string, unknown>} UnknownRecord
 * @typedef {{ name?: string; mime: string; sizeBytes?: number; pending?: boolean; deletedUntil?: number; leases?: number[] }} BlobMeta
 * @typedef {{
 *   changed: boolean;
 *   droppedFiles: string[];
 *   droppedKeys: Set<string>;
 *   prevCounts: ReadonlyMap<string, number>;
 *   hasBlob: ((blobId: string) => boolean) | undefined;
 * }} SanitizeContext
 */

const BLOB_ID_RE = /^[0-9a-f]{64}$/;
const ORPHAN_META_RE = /^[0-9a-f]{64}\.json$/;

export const SAFE_INLINE_BLOB_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain']);
/** @type {Readonly<Record<string, string>>} */
export const EXT_BLOB_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.json': 'application/json',
  '.csv': 'text/csv; charset=utf-8',
  '.zip': 'application/zip',
};

/** @param {unknown} blobId @returns {boolean} */
function isValidBlobId(blobId) {
  return typeof blobId === 'string' && BLOB_ID_RE.test(blobId);
}

/** @param {unknown} value @returns {string} */
export function safeMime(value) {
  if (typeof value !== 'string') {
    return '';
  }
  const mime = value.trim();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:;[ \t]*charset=[a-z0-9._-]+)?$/i.test(mime) ? mime : '';
}

/** @param {unknown} raw @returns {BlobMeta | null} */
export function parseBlobMeta(raw) {
  if (!isPlainObject(raw)) {
    return null;
  }
  /** @type {BlobMeta} */
  const meta = { mime: safeMime(raw['mime']) };
  if (typeof raw['name'] === 'string') {
    meta.name = raw['name'];
  }
  if (typeof raw['sizeBytes'] === 'number' && Number.isFinite(raw['sizeBytes'])) {
    meta.sizeBytes = raw['sizeBytes'];
  }
  if (typeof raw['pending'] === 'boolean') {
    meta.pending = raw['pending'];
  }
  if (typeof raw['deletedUntil'] === 'number' && Number.isFinite(raw['deletedUntil'])) {
    meta.deletedUntil = raw['deletedUntil'];
  }
  if (Array.isArray(raw['leases'])) {
    /** @type {number[]} */
    const leases = [];
    for (const exp of raw['leases']) {
      if (typeof exp === 'number' && Number.isFinite(exp)) {
        leases.push(exp);
      }
    }
    meta.leases = leases;
  }
  return meta;
}

/** @param {BlobMeta | null} meta @param {number} now @returns {boolean} */
export const hasLiveLease = (meta, now) => Array.isArray(meta?.leases) && meta.leases.some(exp => exp > now);

/** @param {URL} url @param {BlobMeta | null} meta @returns {string} */
export function resolveBlobMime(url, meta) {
  const queryMime = safeMime(url.searchParams.get('mime'));
  if (queryMime !== '') {
    return queryMime;
  }
  return meta !== null && meta.mime !== '' ? meta.mime : 'application/octet-stream';
}

/** @param {string} blobId @param {URL} url @param {BlobMeta | null} meta @param {boolean} forceDownload @returns {string} */
export function buildBlobDisposition(blobId, url, meta, forceDownload) {
  const rawName = url.searchParams.get('name') ?? meta?.name ?? blobId;
  const cleaned = rawName.replace(/[/\\\r\n]/g, '_').trim();
  const effectiveName = cleaned !== '' ? cleaned : blobId;
  const asciiCleaned = effectiveName
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\;]/g, '_')
    .trim();
  const asciiName = asciiCleaned !== '' ? asciiCleaned : blobId;
  const utf8Star = encodeURIComponent(effectiveName).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  const kind = forceDownload ? 'attachment' : 'inline';
  return asciiName === effectiveName ? `${kind}; filename="${asciiName}"` : `${kind}; filename="${asciiName}"; filename*=UTF-8''${utf8Star}`;
}

/** @param {string} hdrName @param {string | null} queryName @param {string | string[] | undefined} contentType @returns {{ name: string; mime: string }} */
export function resolveUploadNameAndMime(hdrName, queryName, contentType) {
  let rawName = '';
  if (hdrName !== '') {
    try {
      rawName = decodeURIComponent(hdrName);
    } catch {
      rawName = hdrName;
    }
  }
  const fallback = rawName !== '' ? rawName : (queryName ?? 'attachment.bin');
  const cleaned = fallback
    .replace(/\p{Cc}/gu, '')
    .replace(/[/\\]/g, '_')
    .trim();
  const name = cleaned !== '' ? cleaned : 'attachment.bin';
  const hdrType = safeMime(contentType);
  const extMime = EXT_BLOB_MIMES[path.extname(name).toLowerCase()];
  const mime = hdrType === '' || hdrType === 'application/octet-stream' ? (extMime ?? 'application/octet-stream') : hdrType;
  return { name, mime };
}

/** @param {unknown} value @returns {string} */
function nonEmptyString(value) {
  return typeof value === 'string' ? value : '';
}

/** @param {unknown} raw @returns {string | null} */
export function normalizeBlobRef(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return null;
  }
  if (typeof raw !== 'string') {
    return 'invalid';
  }
  const norm = raw.trim().toLowerCase();
  return BLOB_ID_RE.test(norm) ? norm : 'invalid';
}

/** @param {Map<string, number>} counts @param {unknown} rawBlobId @returns {boolean} */
function recordBlobRef(counts, rawBlobId) {
  const bid = normalizeBlobRef(rawBlobId);
  if (bid === null || bid === 'invalid') {
    return false;
  }
  counts.set(bid, (counts.get(bid) ?? 0) + 1);
  return true;
}

/** @param {Map<string, number>} counts @param {unknown} tasks @param {Set<string>} seenFileIds @returns {void} */
function collectTaskAttachmentRefs(counts, tasks, seenFileIds) {
  if (!Array.isArray(tasks)) {
    return;
  }
  /** @type {readonly unknown[]} */
  const taskList = tasks;
  for (const task of taskList) {
    if (!isPlainObject(task) || !Array.isArray(task['attachments'])) {
      continue;
    }
    /** @type {readonly unknown[]} */
    const attachments = task['attachments'];
    for (const att of attachments) {
      if (!isPlainObject(att)) {
        continue;
      }
      const id = att['id'];
      if (typeof id === 'string' && id !== '' && seenFileIds.has(id)) {
        continue;
      }
      recordBlobRef(counts, att['blobId']);
    }
  }
}

/** @param {unknown} data @returns {Map<string, number>} */
export function blobRefCounts(data) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  if (!isPlainObject(data)) {
    return counts;
  }
  /** @type {Set<string>} */
  const seenFileIds = new Set();
  if (Array.isArray(data['files'])) {
    /** @type {readonly unknown[]} */
    const files = data['files'];
    for (const file of files) {
      if (!isPlainObject(file)) {
        continue;
      }
      const id = file['id'];
      if (recordBlobRef(counts, file['blobId']) && typeof id === 'string' && id !== '') {
        seenFileIds.add(id);
      }
    }
  }
  collectTaskAttachmentRefs(counts, data['tasks'], seenFileIds);
  return counts;
}

/** @param {SanitizeContext} ctx @param {UnknownRecord} rec @returns {void} */
function noteDropped(ctx, rec) {
  const id = nonEmptyString(rec['id']);
  const name = nonEmptyString(rec['name']);
  const blobId = nonEmptyString(rec['blobId']);
  const key = id !== '' ? id : `${name}:${blobId}`;
  if (!ctx.droppedKeys.has(key)) {
    ctx.droppedKeys.add(key);
    let label = 'attachment';
    if (name !== '') {
      label = name;
    } else if (id !== '') {
      label = id;
    }
    ctx.droppedFiles.push(label);
  }
}

/** @param {SanitizeContext} ctx @param {UnknownRecord} item @param {string} bid @returns {void} */
function normalizeValidBlob(ctx, item, bid) {
  if (item['blobId'] !== bid) {
    item['blobId'] = bid;
    ctx.changed = true;
  }
  const url = item['url'];
  if (typeof url === 'string' && url.startsWith('/api/blobs/')) {
    const nextUrl = buildAttachmentBlobUrl({
      blobId: bid,
      ...(typeof item['name'] === 'string' ? { name: item['name'] } : {}),
      ...(typeof item['mime'] === 'string' ? { mime: item['mime'] } : {}),
    });
    if (url !== nextUrl) {
      item['url'] = nextUrl;
      ctx.changed = true;
    }
  }
}

/** @param {SanitizeContext} ctx @param {unknown} item @returns {boolean} */
function keepSanitizedRecord(ctx, item) {
  if (!isPlainObject(item)) {
    return true;
  }
  const bid = normalizeBlobRef(item['blobId']);
  if (bid === null) {
    return true;
  }
  if (bid !== 'invalid' && (ctx.prevCounts.has(bid) || !ctx.hasBlob || ctx.hasBlob(bid))) {
    normalizeValidBlob(ctx, item, bid);
    return true;
  }
  ctx.changed = true;
  noteDropped(ctx, item);
  if (typeof item['dataUrl'] === 'string' && item['dataUrl'] !== '') {
    delete item['blobId'];
    if (typeof item['url'] === 'string' && item['url'].startsWith('/api/blobs/')) {
      delete item['url'];
    }
    return true;
  }
  return false;
}

/** @param {SanitizeContext} ctx @param {unknown[]} list @returns {unknown[]} */
function sanitizeList(ctx, list) {
  /** @type {unknown[]} */
  const kept = [];
  for (const item of list) {
    if (keepSanitizedRecord(ctx, item)) {
      kept.push(item);
    }
  }
  return kept;
}

/* Normalize valid blobIds to lowercase hex and strip newly introduced attachment
   references whose blob bytes are missing on disk (keeping any inline dataUrl fallback)
   so batch syncs preserve all unrelated edits without committing dangling 404 refs. */
/**
 * @param {unknown} data
 * @param {ReadonlyMap<string, number>} prevCounts
 * @param {(blobId: string) => boolean} [hasBlob]
 * @returns {{ changed: boolean; droppedFiles: string[] }}
 */
export function sanitizeStateBlobs(data, prevCounts, hasBlob) {
  /** @type {SanitizeContext} */
  const ctx = {
    changed: false,
    droppedFiles: [],
    droppedKeys: new Set(),
    prevCounts,
    hasBlob,
  };
  if (!isPlainObject(data)) {
    return { changed: ctx.changed, droppedFiles: ctx.droppedFiles };
  }
  if (Array.isArray(data['files'])) {
    const nextFiles = sanitizeList(ctx, data['files']);
    if (nextFiles.length !== data['files'].length) {
      data['files'] = nextFiles;
    }
  }
  if (Array.isArray(data['tasks'])) {
    /** @type {readonly unknown[]} */
    const tasks = data['tasks'];
    for (const task of tasks) {
      if (isPlainObject(task) && Array.isArray(task['attachments'])) {
        const nextAtts = sanitizeList(ctx, task['attachments']);
        if (nextAtts.length !== task['attachments'].length) {
          task['attachments'] = nextAtts;
        }
      }
    }
  }
  return { changed: ctx.changed, droppedFiles: ctx.droppedFiles };
}

/**
 * @param {string} blobsDir
 * @param {{
 *   getData: () => unknown;
 *   blobLeaseMs: number;
 *   blobDeleteGraceMs: number;
 * }} opts
 * @returns {{
 *   readBlobMeta: (blobId: string) => BlobMeta | null;
 *   saveUpload: (blobId: string, buf: Buffer, name: string, mime: string) => void;
 *   hasBlob: (blobId: string) => boolean;
 *   hasAttachableBlob: (blobId: string) => boolean;
 *   isReadableBlob: (blobId: string, blobPath: string, meta: BlobMeta | null) => boolean;
 *   reconcileCommit: (prevCounts: ReadonlyMap<string, number>, nextData: unknown, now: number, isFullSync: boolean) => void;
 *   dispose: () => void;
 * }}
 */
export function createBlobStore(blobsDir, { getData, blobLeaseMs, blobDeleteGraceMs }) {
  /** @type {NodeJS.Timeout | null} */
  let sweepTimer = null;
  let sweepDueAt = Number.POSITIVE_INFINITY;

  /** @param {string} blobId @returns {BlobMeta | null} */
  const readBlobMeta = blobId => {
    if (!isValidBlobId(blobId)) {
      return null;
    }
    /** @type {string} */
    let raw;
    try {
      raw = fs.readFileSync(path.join(blobsDir, `${blobId}.json`), 'utf8');
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
        return null;
      }
      throw err;
    }
    try {
      return parseBlobMeta(/** @type {unknown} */ (JSON.parse(raw)));
    } catch (err) {
      if (err instanceof SyntaxError) {
        console.error(`Corrupt blob metadata for ${blobId}:`, err);
        return null;
      }
      throw err;
    }
  };
  /** @param {string} blobId @returns {boolean} */
  const hasBlob = blobId => {
    if (!isValidBlobId(blobId) || !fs.existsSync(path.join(blobsDir, blobId))) {
      return false;
    }
    const meta = readBlobMeta(blobId);
    const deletedUntil = meta?.deletedUntil ?? 0;
    return deletedUntil === 0 || hasLiveLease(meta, Date.now()) || Date.now() < deletedUntil;
  };
  /** @param {string} blobId @returns {boolean} */
  const hasAttachableBlob = blobId => {
    if (!hasBlob(blobId)) {
      return false;
    }
    const meta = readBlobMeta(blobId);
    return (meta?.deletedUntil ?? 0) === 0 || hasLiveLease(meta, Date.now()) || blobRefCounts(getData()).has(blobId);
  };
  /** @param {string} blobId @param {string} blobPath @param {BlobMeta | null} meta @returns {boolean} */
  const isReadableBlob = (blobId, blobPath, meta) =>
    isValidBlobId(blobId) &&
    fs.existsSync(blobPath) &&
    ((meta?.deletedUntil ?? 0) === 0 || hasLiveLease(meta, Date.now()) || blobRefCounts(getData()).has(blobId));
  /** @param {string} blobId @param {BlobMeta} meta @returns {void} */
  const writeBlobMeta = (blobId, meta) => {
    if (!isValidBlobId(blobId)) {
      throw new Error('Invalid blob id');
    }
    const dest = path.join(blobsDir, blobId);
    if (!fs.existsSync(dest)) {
      return;
    }
    const file = `${dest}.json`;
    const existing = fs.lstatSync(file, { throwIfNoEntry: false });
    const permissions = existing?.isFile() === true ? { finalMode: existing.mode & 0o777, preserveGid: existing.gid } : {};
    writeFileAtomic(file, JSON.stringify(meta), { mode: 0o600, ...permissions });
  };
  /** @param {string} blobId @returns {void} */
  const unlinkBlob = blobId => {
    if (!isValidBlobId(blobId)) {
      return;
    }
    try {
      fs.rmSync(path.join(blobsDir, blobId), { force: true });
      fs.rmSync(path.join(blobsDir, `${blobId}.json`), { force: true });
    } catch {
      /* best-effort unreferenced blob cleanup */
    }
  };
  /** @param {number} delayMs @returns {void} */
  const scheduleSweep = delayMs => {
    const clampedDelay = Math.max(1, delayMs) + 25;
    const dueAt = Date.now() + clampedDelay;
    if (sweepTimer !== null && sweepDueAt <= dueAt) {
      return;
    }
    if (sweepTimer !== null) {
      clearTimeout(sweepTimer);
    }
    sweepDueAt = dueAt;
    sweepTimer = setTimeout(() => {
      sweepTimer = null;
      sweepDueAt = Number.POSITIVE_INFINITY;
      try {
        sweepPendingBlobs(Date.now(), { armTimers: true });
      } catch (err) {
        console.error(err);
      }
    }, clampedDelay);
    sweepTimer.unref();
  };

  /** @param {BlobMeta | null} prev @param {string} name @param {string} mime @param {number} sizeBytes @param {number[]} leases @param {string} blobId @returns {BlobMeta} */
  function buildUploadMeta(prev, name, mime, sizeBytes, leases, blobId) {
    return {
      name: prev?.name !== undefined && prev.name !== '' ? prev.name : name,
      mime: prev !== null && prev.mime !== '' ? prev.mime : mime,
      sizeBytes,
      pending: prev?.pending !== false && !blobRefCounts(getData()).has(blobId),
      deletedUntil: 0,
      leases,
    };
  }

  /** @param {string} blobId @param {Buffer} buf @param {string} name @param {string} mime @returns {void} */
  function saveUpload(blobId, buf, name, mime) {
    if (!isValidBlobId(blobId)) {
      throw new Error('Invalid blob id');
    }
    fs.mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
    const dest = path.join(blobsDir, blobId);
    const created = !fs.existsSync(dest);
    if (created) {
      writeFileAtomic(dest, buf, { mode: 0o600 });
    }
    const now = Date.now();
    const prev = readBlobMeta(blobId);
    const leases = prev?.leases?.filter(exp => exp > now) ?? [];
    leases.push(now + blobLeaseMs);
    try {
      writeBlobMeta(blobId, buildUploadMeta(prev, name, mime, buf.length, leases, blobId));
    } catch (err) {
      if (created) {
        try {
          fs.rmSync(dest, { force: true });
        } catch {
          // Preserve the original metadata write error if rollback fails.
        }
      }
      throw err;
    }
    scheduleSweep(blobLeaseMs);
  }

  /** @param {string} entry @param {number} now @param {boolean} sweepAll @param {boolean} arm @returns {void} */
  function sweepOneBlob(entry, now, sweepAll, arm) {
    const meta = readBlobMeta(entry);
    /** @type {number[]} */
    let liveLeases = [];
    let deletedUntil = 0;
    let isPending = true;
    if (meta !== null) {
      liveLeases = Array.isArray(meta.leases) ? meta.leases.filter(exp => exp > now) : [];
      deletedUntil = (meta.deletedUntil ?? 0) > now ? (meta.deletedUntil ?? 0) : 0;
      isPending = meta.pending === true;
    } else {
      try {
        const exp = fs.statSync(path.join(blobsDir, entry)).mtimeMs + blobLeaseMs;
        if (exp > now) {
          liveLeases = [exp];
        }
      } catch {
        return;
      }
    }
    const maxHold = Math.max(0, ...liveLeases, deletedUntil);
    if (maxHold > now) {
      if (arm) {
        scheduleSweep(maxHold - now);
      }
      return;
    }
    if (sweepAll || isPending) {
      unlinkBlob(entry);
    }
  }

  /** @param {number} [now] @param {{ sweepAllUnreferenced?: boolean | undefined; armTimers?: boolean | undefined }} [opts] @returns {void} */
  function sweepPendingBlobs(now = Date.now(), { sweepAllUnreferenced = false, armTimers = false } = {}) {
    if (!fs.existsSync(blobsDir)) {
      return;
    }
    const refCounts = blobRefCounts(getData());
    const entries = fs.readdirSync(blobsDir, { withFileTypes: true }).filter(file => file.isFile());
    const presentBlobs = new Set(entries.map(file => file.name).filter(name => BLOB_ID_RE.test(name)));
    for (const file of entries) {
      if (file.name.endsWith('.tmp')) {
        fs.rmSync(path.join(blobsDir, file.name), { force: true });
      } else if (BLOB_ID_RE.test(file.name) && !refCounts.has(file.name)) {
        sweepOneBlob(file.name, now, sweepAllUnreferenced, armTimers);
      } else if (ORPHAN_META_RE.test(file.name) && !presentBlobs.has(file.name.slice(0, 64))) {
        fs.rmSync(path.join(blobsDir, file.name), { force: true });
      }
    }
  }

  /** @param {string} bid @param {number} prevCount @param {number} nextCount @param {number} now @returns {void} */
  const reconcileRef = (bid, prevCount, nextCount, now) => {
    const meta = readBlobMeta(bid);
    if (meta === null) {
      return;
    }
    const liveLeases = Array.isArray(meta.leases) ? meta.leases.filter(exp => exp > now) : [];
    if (nextCount > prevCount) {
      liveLeases.splice(0, nextCount - prevCount);
    }
    if (meta.pending !== false || (meta.deletedUntil ?? 0) > 0 || !Array.isArray(meta.leases) || meta.leases.length !== liveLeases.length) {
      writeBlobMeta(bid, { ...meta, pending: false, deletedUntil: 0, leases: liveLeases });
    }
  };

  /** @param {string} bid @param {number} now @returns {void} */
  const releaseRef = (bid, now) => {
    const meta = readBlobMeta(bid);
    const liveLeases = Array.isArray(meta?.leases) ? meta.leases.filter(exp => exp > now) : [];
    if (liveLeases.length > 0 && meta !== null) {
      writeBlobMeta(bid, { ...meta, pending: true, deletedUntil: 0, leases: liveLeases });
      scheduleSweep(Math.max(...liveLeases) - now);
    } else if (blobDeleteGraceMs > 0) {
      writeBlobMeta(bid, { mime: '', ...meta, pending: true, deletedUntil: now + blobDeleteGraceMs, leases: [] });
      scheduleSweep(blobDeleteGraceMs);
    } else {
      unlinkBlob(bid);
    }
  };

  /** @param {ReadonlyMap<string, number>} prevCounts @param {unknown} nextData @param {number} now @param {boolean} isFullSync @returns {void} */
  const reconcileCommit = (prevCounts, nextData, now, isFullSync) => {
    const nextCounts = blobRefCounts(nextData);
    for (const [bid, nextCount] of nextCounts) {
      const prevCount = prevCounts.get(bid) ?? 0;
      if (nextCount !== prevCount) {
        reconcileRef(bid, prevCount, nextCount, now);
      }
    }
    for (const [bid] of prevCounts) {
      if (!nextCounts.has(bid)) {
        releaseRef(bid, now);
      }
    }
    sweepPendingBlobs(now, { sweepAllUnreferenced: isFullSync });
  };

  const dispose = () => {
    if (sweepTimer !== null) {
      clearTimeout(sweepTimer);
      sweepTimer = null;
    }
    sweepDueAt = Number.POSITIVE_INFINITY;
  };

  sweepPendingBlobs(Date.now(), { armTimers: true });
  return { readBlobMeta, saveUpload, hasBlob, hasAttachableBlob, isReadableBlob, reconcileCommit, dispose };
}
