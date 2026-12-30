import fs from 'node:fs';
import path from 'node:path';
import { pipeline, Readable } from 'node:stream';
import { constants, createBrotliCompress, createGzip } from 'node:zlib';

/**
 * @import { IncomingMessage, ServerResponse } from 'node:http';
 */

/**
 * @typedef {(res: ServerResponse, code: number, body: unknown, type?: string, extra?: Record<string, string | number>) => void} SendFn
 */

/* The workspace blob is ~100 KB; 10 MB bounds request memory while leaving room to grow. */
export const MAX_BODY = 10 * 1024 * 1024;
// Original JSON may double when escaped, plus room for the request path and envelope.
export const MAX_REPLAY_BODY = MAX_BODY * 2 + 64 * 1024;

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

/** @param {string | string[] | undefined} value @returns {string} */
export function headerString(value) {
  return Array.isArray(value) ? value.join(', ') : (value ?? '');
}

/** @param {string | string[] | undefined} value @returns {string} */
export function singleHeader(value) {
  if (Array.isArray(value)) {
    return value.length === 1 ? (value[0] ?? '') : '';
  }
  return value ?? '';
}

/** @param {IncomingMessage} req @param {string} tag @returns {boolean} */
export function matchesETag(req, tag) {
  return headerString(req.headers['if-none-match'])
    .split(',')
    .some(raw => raw.trim() === '*' || raw.trim().replace(/^W\//, '') === tag);
}

/** @param {string} [header] @returns {'gzip' | 'br' | undefined} */
export function responseEncoding(header = '') {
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

/** @param {number} bytes @returns {string} */
const formatByteLimit = bytes => (bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MB` : `${bytes} bytes`);

export class PayloadTooLargeError extends Error {
  /** @param {number} limit @param {string} [kind] */
  constructor(limit, kind = 'Body') {
    super(`${kind} exceeds ${formatByteLimit(limit)} limit`);
  }
}

/** @param {ServerResponse} res @param {Error | null} err @returns {void} */
export function destroyOnStreamError(res, err) {
  if (err && !res.destroyed) {
    res.destroy(err);
  }
}

/**
 * @param {ServerResponse} res
 * @param {number} code
 * @param {unknown} body
 * @param {string} [type]
 * @param {Record<string, string | number>} [extra]
 * @param {string} [acceptEncoding]
 * @returns {void}
 */
export function sendResponse(res, code, body, type = 'application/json', extra = {}, acceptEncoding = '') {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  let headers = extra;
  if (buf.length >= 1024 && /^(application\/json|text\/)/.test(type)) {
    const encoding = responseEncoding(acceptEncoding);
    const existingVary = headers['vary'];
    const vary = [existingVary !== undefined ? String(existingVary) : '', 'Accept-Encoding'].filter(Boolean).join(', ');
    headers = { ...headers, vary };
    if (encoding !== undefined) {
      res.writeHead(code, { 'content-type': type, ...headers, 'content-encoding': encoding });
      const compressor = encoding === 'br' ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }) : createGzip();
      pipeline(Readable.from([buf]), compressor, res, err => destroyOnStreamError(res, err));
      return;
    }
  }
  res.writeHead(code, { 'content-type': type, 'content-length': buf.length, ...headers });
  res.end(buf);
}

/** @param {string} acceptEncoding @returns {SendFn} */
export function createSender(acceptEncoding) {
  return (res, code, body, type = 'application/json', extra = {}) => sendResponse(res, code, body, type, extra, acceptEncoding);
}

/** @param {IncomingMessage} req @param {number} [limit] @param {string} [kind] @returns {Promise<Buffer>} */
export async function readRawBody(req, limit = MAX_BODY, kind = 'Body') {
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

/** @param {IncomingMessage} req @param {ServerResponse} res @param {string} message @param {SendFn} send @returns {void} */
export function sendPayloadTooLarge(req, res, message, send) {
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
}

/** @param {IncomingMessage} req @returns {Promise<string>} */
export function readBody(req) {
  return readRawBody(req).then(buf => buf.toString('utf8'));
}

/**
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 * @param {SendFn} send
 * @param {boolean} [allowEmpty]
 * @returns {Promise<{ ok: true; value: unknown } | { ok: false }>}
 */
export async function readJson(req, res, send, allowEmpty = false) {
  const raw = await readBody(req);
  if (allowEmpty && raw.trim() === '') {
    return { ok: true, value: {} };
  }
  try {
    return { ok: true, value: /** @type {unknown} */ (JSON.parse(raw)) };
  } catch (err) {
    if (err instanceof SyntaxError) {
      send(res, 400, { error: 'invalid body' });
      return { ok: false };
    }
    throw err;
  }
}

/** @param {unknown} err @returns {boolean} */
function isNotFoundFsError(err) {
  return err instanceof Error && 'code' in err && (err.code === 'ENOENT' || err.code === 'ENOTDIR');
}

/** @param {string} distReal @param {string} targetPath @returns {{ status: 'ok'; realPath: string } | { status: 'missing' } | { status: 'forbidden' }} */
function resolveRealFileInDist(distReal, targetPath) {
  /** @type {string} */
  let realPath;
  try {
    realPath = fs.realpathSync(targetPath);
  } catch (err) {
    if (isNotFoundFsError(err)) {
      return { status: 'missing' };
    }
    throw err;
  }
  if (realPath !== distReal && !realPath.startsWith(distReal + path.sep)) {
    return { status: 'forbidden' };
  }
  return fs.statSync(realPath).isFile() ? { status: 'ok', realPath } : { status: 'missing' };
}

/** @param {string} distReal @param {string} distDir @param {string} p @param {string} pathname @param {boolean} asset @returns {{ status: 'ok'; realPath: string; type: string; cacheControl: string } | { status: 'forbidden' } | { status: 'missing' }} */
function resolveStaticAsset(distReal, distDir, p, pathname, asset) {
  const direct = resolveRealFileInDist(distReal, p);
  if (direct.status === 'forbidden') {
    return direct;
  }
  if (direct.status === 'ok') {
    return {
      status: 'ok',
      realPath: direct.realPath,
      type: MIME[path.extname(direct.realPath)] ?? 'application/octet-stream',
      cacheControl: asset ? 'public, max-age=31536000, immutable' : 'no-store',
    };
  }
  if (!asset && path.extname(pathname) === '') {
    const index = resolveRealFileInDist(distReal, path.join(distDir, 'index.html'));
    if (index.status === 'ok') {
      return { status: 'ok', realPath: index.realPath, type: 'text/html; charset=utf-8', cacheControl: 'no-store' };
    }
    return index;
  }
  return { status: 'missing' };
}

/** @param {ServerResponse} res @param {URL} url @param {string} distDir @param {SendFn} send @returns {void} */
export function serveStatic(res, url, distDir, send) {
  /** @type {string} */
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    send(res, 400, { error: 'bad request' });
    return;
  }
  if (pathname.includes('\0')) {
    send(res, 400, { error: 'bad request' });
    return;
  }
  const p = path.join(distDir, pathname);
  if (p !== distDir && !p.startsWith(distDir + path.sep)) {
    send(res, 403, { error: 'forbidden' });
    return;
  }
  const asset = pathname === '/assets' || pathname.startsWith('/assets/');
  try {
    const resolved = resolveStaticAsset(fs.realpathSync(distDir), distDir, p, pathname, asset);
    if (resolved.status === 'forbidden') {
      send(res, 403, { error: 'forbidden' });
      return;
    }
    if (resolved.status === 'ok') {
      send(res, 200, fs.readFileSync(resolved.realPath), resolved.type, { 'cache-control': resolved.cacheControl });
      return;
    }
  } catch (err) {
    if (!isNotFoundFsError(err)) {
      console.error(err);
      send(res, 500, { error: 'internal' });
      return;
    }
  }
  send(res, 404, { error: 'not found' });
}
