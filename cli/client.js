import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { writeFileAtomic } from '../server/atomic-file.js';
import { asRecord, errorCode, errorMessage, errorPayload, isOutcomeUnknown, isRecord, optStr, parseJson, rec, recs } from './json.js';
import { Gr8rTransports } from './transports.js';

/**
 * @typedef {import('./json.js').JsonRecord} JsonRecord
 * @typedef {import('./transports.js').TransportAuthState} TransportAuthState
 * @typedef {import('./transports.js').TransportRoute} TransportRoute
 * @typedef {Record<string, string | undefined>} EnvMap
 * @typedef {Error & {
 *   code?: string | undefined;
 *   status?: number | undefined;
 *   payload?: unknown;
 *   outcomeUnknown?: boolean | undefined;
 * }} Gr8rError
 * @typedef {JsonRecord & {
 *   url?: string | undefined;
 *   token?: string | undefined;
 *   proxy?: string | undefined;
 * }} UserConfig
 * @typedef {{
 *   method?: string | undefined;
 *   headers?: Record<string, string | number> | undefined;
 *   body?: string | Uint8Array | Buffer | null | undefined;
 *   agent?: http.Agent | https.Agent | undefined;
 *   timeoutMs?: number | undefined;
 *   signal?: AbortSignal | undefined;
 * }} RawHttpRequestOptions
 * @typedef {{
 *   status: number;
 *   headers: http.IncomingHttpHeaders;
 *   buffer: Buffer;
 *   text: string;
 *   json: unknown;
 * }} RawHttpResponse
 * @typedef {{
 *   url?: string | undefined;
 *   token?: string | undefined;
 *   proxy?: string | undefined;
 *   agent?: string | null | undefined;
 *   env?: EnvMap | undefined;
 *   sessionId?: string | undefined;
 *   signal?: AbortSignal | undefined;
 *   transports?: Gr8rTransports | undefined;
 * }} Gr8rClientOptions
 * @typedef {{
 *   name?: string | undefined;
 *   file?: string | undefined;
 *   id?: string | undefined;
 * }} SessionAgentHints
 * @typedef {{
 *   commit?: string | undefined;
 *   pr?: string | undefined;
 *   verified?: string | undefined;
 * }} ReceiptInput
 * @typedef {{
 *   all?: boolean | undefined;
 *   onMarked?: ((result: JsonRecord) => void) | undefined;
 *   done?: boolean | undefined;
 *   title?: string | undefined;
 *   note?: string | undefined;
 *   due?: string | null | undefined;
 *   assignee?: string | null | undefined;
 * }} MarkSubtasksDoneOptions
 */

const DEFAULT_URL = 'https://m1-mbp.tail854973.ts.net:8443';
const TAILSCALE_PROXY = 'http://127.0.0.1:1055';
const PROXY_RETRY_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH']);
const SESSION_SCAN_CHUNK_BYTES = 65536;

/**
 * @param {Error} error
 * @param {{ code?: string | undefined; status?: number | undefined; payload?: unknown; outcomeUnknown?: boolean | undefined }} props
 * @returns {Gr8rError}
 */
export function annotateError(error, props) {
  /** @type {Gr8rError} */
  const target = error;
  if (props.code !== undefined) {
    target.code = props.code;
  }
  if (props.status !== undefined) {
    target.status = props.status;
  }
  if (props.payload !== undefined) {
    target.payload = props.payload;
  }
  if (props.outcomeUnknown !== undefined) {
    target.outcomeUnknown = props.outcomeUnknown;
  }
  return target;
}

/**
 * @param {EnvMap} [env]
 * @returns {string}
 */
export function configFilePath(env = process.env) {
  if (env.GR8R_CONFIG !== undefined && env.GR8R_CONFIG !== '') {
    return env.GR8R_CONFIG;
  }
  const base = env.XDG_CONFIG_HOME !== undefined && env.XDG_CONFIG_HOME !== '' ? env.XDG_CONFIG_HOME : path.join(os.homedir(), '.config');
  return path.join(base, 'gr8r', 'config.json');
}

/** @type {{ key: string; config: UserConfig } | undefined} */
let cachedConfig;

/**
 * @param {EnvMap} [env]
 * @returns {UserConfig}
 */
export function readUserConfig(env = process.env) {
  const file = configFilePath(env);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat || stat.isCharacterDevice()) {
    return {};
  }
  const { dev, ino, size, mtimeMs, ctimeMs } = stat;
  const key = JSON.stringify([file, dev, ino, size, mtimeMs, ctimeMs]);
  if (cachedConfig?.key !== key) {
    const raw = fs.readFileSync(file, 'utf8');
    let parsed;
    try {
      parsed = parseJson(raw);
    } catch {
      throw new Error(`Invalid JSON in configuration file: ${file}`);
    }
    cachedConfig = { key, config: asRecord(parsed) };
  }
  return { ...cachedConfig.config };
}

/**
 * @param {UserConfig} next
 * @param {EnvMap} [env]
 * @returns {string}
 */
export function writeUserConfig(next, env = process.env) {
  const file = configFilePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/**
 * @param {string | undefined} rawUrl
 * @returns {string}
 */
export function normalizeApiBase(rawUrl) {
  const source = rawUrl !== undefined && rawUrl !== '' ? rawUrl : DEFAULT_URL;
  const trimmed = source.trim().replace(/\/+$/, '');
  return trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`;
}

/**
 * @param {string} host
 * @param {number} port
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<boolean>}
 */
function probeTcpPort(host, port, signal) {
  signal?.throwIfAborted();
  return new Promise(resolve => {
    const sock = net.connect({ host, port, ...(signal ? { signal } : {}) });
    /** @param {boolean} ok */
    const done = ok => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(250, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/**
 * @param {string | undefined} raw
 * @returns {string}
 */
function normalizeProxyUrl(raw) {
  const s = (raw ?? '').trim();
  if (s === '' || s.toLowerCase() === 'direct') {
    return '';
  }
  if (/^https?:\/\//i.test(s)) {
    return s;
  }
  const m = /^(?:[a-z0-9]+:\/\/)?([^/]+)$/i.exec(s);
  return m?.[1] !== undefined ? `http://${m[1]}` : s;
}

/**
 * @param {string | Uint8Array | Buffer | null | undefined} body
 * @returns {Buffer | null}
 */
function toPayloadBuffer(body) {
  if (body === null || body === undefined) {
    return null;
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  return Buffer.from(body);
}

/**
 * @param {string} targetUrl
 * @param {RawHttpRequestOptions} [options]
 * @returns {Promise<RawHttpResponse>}
 */
function rawHttpRequest(targetUrl, options = {}) {
  const { method = 'GET', headers = {}, body, agent, timeoutMs = 20000, signal } = options;
  const u = new URL(targetUrl);
  const isHttps = u.protocol === 'https:';
  const payload = toPayloadBuffer(body);
  /** @type {Record<string, string | number>} */
  const reqHeaders = {
    accept: 'application/json',
    ...(payload ? { 'content-length': payload.length } : {}),
    ...headers,
  };
  const mod = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    let connected = false;
    /** @param {unknown} failure */
    const fail = failure => {
      const err = failure instanceof Error ? failure : new Error(errorMessage(failure));
      if (connected && method !== 'GET') {
        annotateError(err, { outcomeUnknown: true });
      }
      reject(err);
    };
    const req = mod.request(
      u,
      {
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
        ...(agent ? { agent } : {}),
        ...(signal ? { signal } : {}),
      },
      res => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('error', fail);
        res.on('data', (/** @type {Buffer | string} */ chunk) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString('utf8');
          /** @type {unknown} */
          let json = null;
          try {
            json = text !== '' ? parseJson(text) : null;
          } catch {
            /* non-JSON response */
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, buffer, text, json });
        });
      },
    );
    req.once('socket', sock => {
      if (!sock.connecting) {
        connected = true;
      } else {
        sock.once('connect', () => {
          connected = true;
        });
      }
    });
    req.once('timeout', () => {
      const err = annotateError(new Error(`Request timed out: ${method} ${u.href}`), {
        code: connected ? 'ERR_HTTP_REQUEST_TIMEOUT' : 'ETIMEDOUT',
      });
      req.destroy(err);
    });
    req.once('error', fail);
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

/**
 * @param {string} line
 * @returns {string | undefined}
 */
function parseSessionNameLine(line) {
  if (!line.includes('session_info')) {
    return;
  }
  try {
    const entry = parseJson(line);
    if (isRecord(entry) && entry.type === 'session_info' && typeof entry.name === 'string' && entry.name.trim() !== '') {
      return entry.name.trim();
    }
  } catch {
    // Ignore malformed or mid-write journal lines.
  }
  return;
}

/**
 * @param {string} complete
 * @returns {string | undefined}
 */
function scanSessionNameChunk(complete) {
  if (!complete.includes('session_info')) {
    return;
  }
  /** @type {string | undefined} */
  let latest;
  for (const line of complete.split('\n')) {
    const parsed = parseSessionNameLine(line);
    if (parsed !== undefined) {
      latest = parsed;
    }
  }
  return latest;
}

/**
 * @param {string | undefined} file
 * @returns {string | undefined}
 */
export function resolveSessionNameFromFile(file) {
  if (file === undefined || file === '') {
    return;
  }
  try {
    const fd = fs.openSync(file, 'r');
    /** @type {string | undefined} */
    let latest;
    try {
      const buf = Buffer.allocUnsafe(SESSION_SCAN_CHUNK_BYTES);
      const decoder = new StringDecoder('utf8');
      let carry = '';
      let offset = 0;
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, offset);
        if (n === 0) {
          break;
        }
        offset += n;
        const text = carry + decoder.write(buf.subarray(0, n));
        const lastNewline = text.lastIndexOf('\n');
        if (lastNewline < 0) {
          carry = text.length > SESSION_SCAN_CHUNK_BYTES ? '' : text;
          continue;
        }
        const parsed = scanSessionNameChunk(text.slice(0, lastNewline));
        carry = text.slice(lastNewline + 1);
        if (parsed !== undefined) {
          latest = parsed;
        }
      }
      carry += decoder.end();
      const tail = parseSessionNameLine(carry);
      if (tail !== undefined) {
        latest = tail;
      }
    } finally {
      fs.closeSync(fd);
    }
    return latest;
  } catch {
    // PI_SESSION_FILE is optional and may no longer exist.
    return;
  }
}

/**
 * @param {EnvMap} [env]
 * @returns {string | undefined}
 */
export function resolveSessionId(env = process.env) {
  const trimmed = env.PI_SESSION_ID?.trim();
  return trimmed !== undefined && trimmed !== '' ? trimmed : undefined;
}

/**
 * @param {SessionAgentHints} hints
 * @returns {string | undefined}
 */
export function resolveSessionAgent({ name, file, id }) {
  const trimmedName = name?.trim();
  const sessionName = trimmedName !== undefined && trimmedName !== '' ? trimmedName : resolveSessionNameFromFile(file?.trim());
  if (sessionName !== undefined && sessionName !== '') {
    return `pi:${sessionName}`;
  }
  const sessionId = id?.trim();
  if (sessionId !== undefined && sessionId !== '') {
    const shortId = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(sessionId) ? sessionId.slice(0, 8) : sessionId;
    return `pi:${shortId}`;
  }
  return;
}

/**
 * @param {string | null | undefined} val
 * @returns {string | null | undefined}
 */
export function nullableOpt(val) {
  if (val === undefined) {
    return;
  }
  if (val === null) {
    return null;
  }
  const s = val.trim();
  const lower = s.toLowerCase();
  return s === '' || lower === 'none' || lower === 'null' || lower === 'clear' ? null : s;
}

/**
 * @param {string | null | undefined} explicitAgent
 * @param {EnvMap} env
 * @returns {string | null}
 */
function resolveDefaultAgent(explicitAgent, env) {
  if (explicitAgent !== undefined) {
    return nullableOpt(explicitAgent) ?? null;
  }
  if (env.GR8R_AGENT !== undefined) {
    return nullableOpt(env.GR8R_AGENT) ?? null;
  }
  return resolveSessionAgent({ name: env.PI_SESSION_NAME, file: env.PI_SESSION_FILE, id: resolveSessionId(env) }) ?? null;
}

/** @type {Record<string, string>} */
const TASK_STATUS_ALIASES = {
  'in-progress': 'progress',
  in_progress: 'progress',
  started: 'progress',
  active: 'progress',
  working: 'progress',
  'in-review': 'review',
  in_review: 'review',
  pr: 'review',
  completed: 'done',
  closed: 'done',
  shipped: 'done',
  cancelled: 'canceled',
  wontfix: 'canceled',
  dropped: 'canceled',
  queued: 'todo',
  next: 'todo',
};

/**
 * @param {string | undefined} value
 * @returns {string | undefined}
 */
export function normalizeTaskStatus(value) {
  if (value === undefined) {
    return;
  }
  return value
    .split(',')
    .map(item => {
      const status = item.trim().toLowerCase();
      return Object.hasOwn(TASK_STATUS_ALIASES, status) ? (TASK_STATUS_ALIASES[status] ?? status) : status;
    })
    .join(',');
}

/**
 * @param {ReceiptInput} receipt
 * @param {string | undefined} sessionId
 * @param {string | undefined} status
 * @returns {{ commit?: string | undefined; pr?: string | undefined; verified?: string | undefined; sessionId?: string | undefined }}
 */
export function taskReceiptOptions({ commit, pr, verified }, sessionId, status) {
  const hasReceipt = commit !== undefined || pr !== undefined || verified !== undefined;
  return {
    ...(hasReceipt ? { commit, pr, verified } : {}),
    ...(sessionId !== undefined && sessionId !== '' && (hasReceipt || status === 'done') ? { sessionId } : {}),
  };
}

/**
 * @param {string | undefined} first
 * @param {string | undefined} second
 * @param {string | undefined} third
 * @param {string} fallback
 * @returns {string}
 */
function firstNonEmpty(first, second, third, fallback) {
  if (first !== undefined && first !== '') {
    return first;
  }
  if (second !== undefined && second !== '') {
    return second;
  }
  if (third !== undefined && third !== '') {
    return third;
  }
  return fallback;
}

/**
 * @param {JsonRecord[]} subtasks
 * @param {string} taskKey
 * @param {string} target
 * @returns {string}
 */
function resolveSubtaskTargetId(subtasks, taskKey, target) {
  const exact = subtasks.find(s => s.id === target);
  if (exact && typeof exact.id === 'string') {
    return exact.id;
  }
  if (/^[1-9]\d*$/.test(target)) {
    const indexed = subtasks[Number(target) - 1];
    if (indexed && typeof indexed.id === 'string') {
      return indexed.id;
    }
  }
  const lower = target.toLowerCase();
  const matches = subtasks.filter(s => typeof s.title === 'string' && s.title.toLowerCase() === lower);
  if (matches.length > 1) {
    throw new Error(`Multiple subtasks match "${target}" on ${taskKey}; use an ID or index`);
  }
  const firstMatch = matches[0];
  if (!firstMatch || typeof firstMatch.id !== 'string') {
    throw new Error(`Subtask "${target}" not found on ${taskKey}; use an ID, index, or exact title`);
  }
  return firstMatch.id;
}

/**
 * @param {TransportAuthState} auth
 * @returns {boolean}
 */
function hasActiveToken(auth) {
  return auth.token !== '';
}

/**
 * @param {RawHttpResponse} res
 * @returns {string}
 */
function httpErrorDetail(res) {
  const jsonErr = optStr(asRecord(res.json), 'error');
  if (jsonErr !== undefined && jsonErr !== '') {
    return jsonErr;
  }
  const trimmedText = res.text.trim();
  if (trimmedText !== '') {
    return trimmedText;
  }
  return `HTTP ${res.status}`;
}

export class Gr8rClient {
  /** @readonly @type {boolean} */
  #ownsTransports;
  /** @type {Promise<boolean> | undefined} */
  #proxyProbe;

  /**
   * @param {Gr8rClientOptions} [options]
   */
  constructor(options = {}) {
    const { url, token, proxy, agent, env = process.env, sessionId = resolveSessionId(env), signal, transports } = options;
    const cfg = readUserConfig(env);
    this.apiBase = normalizeApiBase(firstNonEmpty(url, env.GR8R_URL, optStr(cfg, 'url'), DEFAULT_URL));
    this.explicitToken = firstNonEmpty(token, env.GR8R_TOKEN, optStr(cfg, 'token'), '');
    this.agent = resolveDefaultAgent(agent, env);
    this.sessionId = sessionId;
    this.signal = signal;
    this.#ownsTransports = !transports;
    this.transports = transports ?? new Gr8rTransports();
    const explicitProxy = proxy ?? env.GR8R_PROXY ?? optStr(cfg, 'proxy');
    const ambientProxy = env.HTTPS_PROXY ?? env.HTTP_PROXY ?? env.ALL_PROXY ?? '';
    const rawProxy = explicitProxy !== undefined ? explicitProxy : ambientProxy;
    const proxyUrl = normalizeProxyUrl(rawProxy);
    const noProxy = env.NO_PROXY ?? env.no_proxy ?? (explicitProxy !== undefined ? '' : 'localhost,127.0.0.1,::1');
    this.proxy = proxyUrl;
    this.transport = this.transports.get(this.apiBase, proxyUrl, proxyUrl !== '' ? noProxy : '');
    /** @type {TransportAuthState | undefined} */
    this.auth = this.#initAuth(this.transport);
  }

  /**
   * @param {TransportRoute} route
   * @returns {TransportAuthState}
   */
  #initAuth(route) {
    const existing = route.tokens.get(this.explicitToken);
    if (existing) {
      return existing;
    }
    /** @type {TransportAuthState} */
    const state = { explicitToken: this.explicitToken, token: this.explicitToken, generation: 0 };
    route.tokens.set(this.explicitToken, state);
    return state;
  }

  /** @returns {void} */
  destroy() {
    if (this.#ownsTransports) {
      this.transports.destroy();
    }
    this.auth = undefined;
    this.explicitToken = '';
  }

  /** @returns {void} */
  [Symbol.dispose]() {
    this.destroy();
  }

  /**
   * @param {string} proxy
   * @param {string} [noProxy]
   * @returns {void}
   */
  selectTransport(proxy, noProxy = '') {
    this.proxy = proxy;
    this.transport = this.transports.get(this.apiBase, proxy, noProxy);
    this.auth = this.#initAuth(this.transport);
  }

  /** @returns {string | undefined} */
  get token() {
    return this.auth?.token;
  }

  /** @returns {boolean} */
  #hasProxy() {
    return this.proxy !== '';
  }

  /**
   * @param {unknown} failure
   * @param {AbortSignal} [signal]
   * @param {string} [usedProxy]
   * @returns {Promise<boolean>}
   */
  async tryProxy(failure, signal = this.signal, usedProxy = this.proxy) {
    const code = errorCode(failure);
    if (signal?.aborted === true || isOutcomeUnknown(failure) || usedProxy !== '' || code === undefined || !PROXY_RETRY_CODES.has(code)) {
      return false;
    }
    // A sibling may already have switched while this direct request was in flight.
    if (this.#hasProxy()) {
      return true;
    }
    if (!new URL(this.apiBase).hostname.endsWith('.ts.net')) {
      return false;
    }
    const direct = this.transport;
    const p = new URL(TAILSCALE_PROXY);
    // The probe belongs to the client, not whichever batch failed first.
    this.#proxyProbe ??= probeTcpPort(p.hostname, Number(p.port), this.signal).finally(() => {
      this.#proxyProbe = undefined;
    });
    const reachable = await this.#proxyProbe;
    signal?.throwIfAborted();
    if (this.#hasProxy()) {
      return true;
    }
    if (!reachable) {
      return false;
    }
    direct.tokens.delete(this.explicitToken);
    this.selectTransport(TAILSCALE_PROXY);
    return true;
  }

  /**
   * @param {string} apiPath
   * @param {RawHttpRequestOptions} [opts]
   * @param {AbortSignal} [signal]
   * @returns {Promise<RawHttpResponse>}
   */
  async sendRaw(apiPath, opts = {}, signal = this.signal) {
    signal?.throwIfAborted();
    return rawHttpRequest(this.apiBase + apiPath, { ...opts, agent: this.transport.agent, signal });
  }

  /**
   * @param {AbortSignal} signal
   * @returns {Promise<string>}
   */
  async fetchToken(signal) {
    const res = await this.sendRaw('/config', {}, signal);
    const body = asRecord(res.json);
    const token = optStr(body, 'token');
    if (res.status === 200 && body.authRequired === true && (token === undefined || token === '')) {
      throw new Error(
        `Server at ${this.apiBase} requires an explicit token on non-Tailscale routes. Set GR8R_TOKEN, pass --token, or run "gr8r config set --token <token>".`,
      );
    }
    if (res.status !== 200 || token === undefined || token === '') {
      throw new Error(`Failed to obtain token from ${this.apiBase}/config (HTTP ${res.status})`);
    }
    return token;
  }

  /**
   * @param {AbortSignal} [signal]
   * @returns {Promise<string>}
   */
  async ensureToken(signal = this.signal) {
    const { auth, proxy } = this;
    signal?.throwIfAborted();
    if (!auth) {
      throw new Error('Gr8r client has been destroyed');
    }
    if (hasActiveToken(auth)) {
      return auth.token;
    }

    // The bootstrap belongs to all waiters, not the first Pi call's signal.
    if (!auth.pending) {
      const controller = new AbortController();
      const promise = this.fetchToken(controller.signal).then(token => {
        if (auth.pending?.controller === controller) {
          auth.token = token;
          auth.generation += 1;
        }
        return token;
      });
      auth.pending = { controller, waiters: 0, promise };
    }
    const pending = auth.pending;
    pending.waiters += 1;
    /** @type {PromiseWithResolvers<never>} */
    const cancelled = Promise.withResolvers();
    const abort = () => {
      /** @type {unknown} */
      const reason = signal?.reason;
      cancelled.reject(reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      return await Promise.race([pending.promise, cancelled.promise]);
    } catch (failure) {
      // Each waiter switches routes before joining the proxy's own bootstrap.
      if (await this.tryProxy(failure, signal, proxy)) {
        return await this.ensureToken(signal);
      }
      throw failure;
    } finally {
      signal?.removeEventListener('abort', abort);
      pending.waiters -= 1;
      if (pending.waiters === 0) {
        auth.pending = undefined;
        if (!hasActiveToken(auth)) {
          pending.controller.abort();
          auth.token = auth.explicitToken;
        }
      }
    }
  }

  /**
   * @param {string} apiPath
   * @param {RawHttpRequestOptions} opts
   * @param {string} token
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<RawHttpResponse>}
   */
  async #sendAuthorized(apiPath, opts, token, signal) {
    const writes = opts.method !== 'GET';
    signal?.throwIfAborted();
    const usedProxy = this.proxy;
    try {
      return await this.sendRaw(
        apiPath,
        {
          ...opts,
          headers: {
            authorization: `Bearer ${token}`,
            ...(this.agent !== null && this.agent !== '' ? { 'x-gr8r-agent': encodeURIComponent(this.agent) } : {}),
            ...opts.headers,
          },
        },
        signal,
      );
    } catch (failure) {
      if (await this.tryProxy(failure, signal, usedProxy)) {
        return await this.authorizedRequest(apiPath, opts, signal);
      }
      if (!writes || !isOutcomeUnknown(failure)) {
        throw failure;
      }
      throw annotateError(new Error(errorMessage(failure), { cause: failure }), { outcomeUnknown: true });
    }
  }

  /**
   * @param {string} apiPath
   * @param {RawHttpRequestOptions} opts
   * @param {AbortSignal} [signal]
   * @returns {Promise<RawHttpResponse>}
   */
  async authorizedRequest(apiPath, opts, signal = this.signal) {
    const writes = opts.method !== 'GET';
    /** @type {RawHttpResponse | undefined} */
    let res;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.ensureToken(signal);
      signal?.throwIfAborted();
      const auth = this.auth;
      if (!auth) {
        throw new Error('Gr8r client has been destroyed');
      }
      const generation = auth.generation;
      res = await this.#sendAuthorized(apiPath, opts, token, signal);
      if (res.status !== 401 && res.status !== 403) {
        break;
      }
      // A concurrent request may have already refreshed the rejected token or switched routes.
      if (this.auth === auth && this.auth.generation === generation) {
        this.auth.token = attempt === 0 ? '' : this.auth.explicitToken;
      }
    }
    if (!res) {
      throw new Error(`Request failed without response: ${apiPath}`);
    }
    if (res.status < 200 || res.status >= 300) {
      throw annotateError(new Error(httpErrorDetail(res)), {
        status: res.status,
        payload: res.json,
        ...(writes && res.status >= 500 ? { outcomeUnknown: true } : {}),
      });
    }
    return res;
  }

  /**
   * @param {string} method
   * @param {string} apiPath
   * @param {unknown} [body]
   * @param {AbortSignal} [signal]
   * @returns {Promise<unknown>}
   */
  async request(method, apiPath, body, signal = this.signal) {
    const res = await this.authorizedRequest(
      apiPath,
      {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      signal,
    );
    return res.json;
  }

  /**
   * @param {string[]} refs
   * @returns {Promise<unknown[]>}
   */
  async taskViews(refs) {
    /** @type {unknown[]} */
    const views = [];
    // Limit in-flight reads, but report the first failure in argument order,
    // even when a later key fails faster. Never start another batch on error.
    const batchSize = 6;
    const controller = new AbortController();
    const signal = this.signal ? AbortSignal.any([this.signal, controller.signal]) : controller.signal;
    /** @param {string} ref */
    const fetchView = async ref => this.request('GET', `/tasks/${encodeURIComponent(ref)}`, undefined, signal);
    try {
      for (let i = 0; i < refs.length; i += batchSize) {
        const batch = refs.slice(i, i + batchSize).map(ref => {
          const view = fetchView(ref);
          // Observe early rejections until their turn in the ordered loop.
          view.catch(() => undefined);
          return view;
        });
        for (const view of batch) {
          views.push(await view);
        }
      }
    } catch (failure) {
      controller.abort();
      throw failure;
    }
    return views;
  }

  /**
   * @param {string[]} refs
   * @param {JsonRecord} patch
   * @returns {AsyncGenerator<JsonRecord, void, undefined>}
   */
  async *patchTasks(refs, patch) {
    const singleRef = refs[0];
    if (refs.length === 1 && singleRef !== undefined) {
      yield asRecord(await this.request('PATCH', `/tasks/${encodeURIComponent(singleRef)}`, patch));
      return;
    }
    try {
      const response = asRecord(await this.request('PATCH', '/tasks', { refs, patch }));
      yield* recs(response, 'results');
    } catch (failure) {
      const payload = asRecord(errorPayload(failure));
      const failedRef = payload.failedRef;
      if (failedRef !== undefined) {
        yield* recs(payload, 'results');
        if (failure instanceof Error) {
          const refLabel = typeof failedRef === 'string' || typeof failedRef === 'number' ? String(failedRef) : JSON.stringify(failedRef);
          failure.message = `Stopped at ${refLabel}: ${failure.message}`;
        }
      }
      throw failure;
    }
  }

  /**
   * @param {string} ref
   * @param {string[] | undefined} targets
   * @param {MarkSubtasksDoneOptions} [options]
   * @returns {Promise<{ rev: unknown; task: JsonRecord; results: JsonRecord[] }>}
   */
  async markSubtasksDone(ref, targets, options = {}) {
    const { all = false, onMarked, ...fields } = options;
    const hasTargets = targets !== undefined && targets.length > 0;
    if (all === hasTargets) {
      throw new Error('Pass either subtask targets or all, not both');
    }
    const taskPath = `/tasks/${encodeURIComponent(ref)}`;
    const fetched = asRecord(await this.request('GET', taskPath));
    const task = rec(fetched, 'task');
    const rev = fetched.rev;
    const subtasks = recs(task, 'subtasks');
    const taskKey = optStr(task, 'key') ?? ref;
    /** @type {string[]} */
    const ids = all
      ? subtasks.filter(s => s.done !== true && typeof s.id === 'string').map(s => String(s.id))
      : (targets ?? []).map(target => resolveSubtaskTargetId(subtasks, taskKey, target));
    /** @type {JsonRecord[]} */
    const results = [];
    for (const id of new Set(ids)) {
      const result = asRecord(await this.request('PATCH', `${taskPath}/subtasks/${encodeURIComponent(id)}`, { done: true, ...fields }));
      results.push(result);
      onMarked?.(result);
    }
    const last = results.at(-1);
    return { rev: last ? last.rev : rev, task: last ? rec(last, 'task') : task, results };
  }

  /**
   * @param {Buffer | Uint8Array} buf
   * @param {string} fileName
   * @returns {Promise<unknown>}
   */
  async uploadBlob(buf, fileName) {
    const res = await this.authorizedRequest('/blobs', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(fileName) },
      body: buf,
      timeoutMs: 60000,
    });
    return res.json;
  }

  /**
   * @param {string} blobId
   * @returns {Promise<Buffer>}
   */
  async downloadBlob(blobId) {
    const res = await this.authorizedRequest(`/blobs/${encodeURIComponent(blobId)}?download=1`, { method: 'GET', timeoutMs: 60000 });
    return res.buffer;
  }
}
