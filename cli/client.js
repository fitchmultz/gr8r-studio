import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { buffer as readStreamBuffer } from 'node:stream/consumers';
import { StringDecoder } from 'node:string_decoder';
import { writeFileAtomic } from '../server/atomic-file.js';
import {
  annotateError,
  assertJsonRecordResponse,
  buildIdempotencyReplayPayload,
  DEFAULT_TIMEOUT_MS,
  fetchTaskViews,
  httpErrorDetail,
  markTaskSubtasksDone,
  normalizeApiBase,
  nullableOpt,
  parseApiBase,
  patchTasksBatch,
  resolveSessionAgentIdentity,
  SharedRequest,
} from './client-helpers.js';
import { errorCode, errorMessage, isOutcomeUnknown, isRecord, optStr, parseJson } from './json.js';
import { Gr8rTransports } from './transports.js';

/**
 * @typedef {import('./client-helpers.js').Gr8rError} Gr8rError
 * @typedef {import('./client-helpers.js').MarkSubtasksDoneOptions} MarkSubtasksDoneOptions
 * @typedef {import('./client-helpers.js').ReceiptInput} ReceiptInput
 * @typedef {import('./client-helpers.js').RequestWriteOptions} RequestWriteOptions
 * @typedef {import('./json.js').JsonRecord} JsonRecord
 * @typedef {import('./transports.js').ProxyRoute} ProxyRoute
 * @typedef {import('./transports.js').TransportAuthState} TransportAuthState
 * @typedef {import('./transports.js').TransportRoute} TransportRoute
 * @typedef {Record<string, string | undefined>} EnvMap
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
 */

const TAILSCALE_PROXY = 'http://127.0.0.1:1055';
const PROXY_RETRY_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH']);
const SESSION_SCAN_CHUNK_BYTES = 65536;

/**
 * @param {EnvMap} [env]
 * @returns {string}
 */
export function configFilePath(env = process.env) {
  if (env['GR8R_CONFIG'] !== undefined && env['GR8R_CONFIG'] !== '') {
    return env['GR8R_CONFIG'];
  }
  const base = env['XDG_CONFIG_HOME'] !== undefined && env['XDG_CONFIG_HOME'] !== '' ? env['XDG_CONFIG_HOME'] : path.join(os.homedir(), '.config');
  return path.join(base, 'gr8r', 'config.json');
}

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
  const raw = fs.readFileSync(file, 'utf8');
  let parsed;
  try {
    parsed = parseJson(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in configuration file: ${file}`, { cause: err });
  }
  if (!isRecord(parsed)) {
    throw new Error(`Configuration file must contain a JSON object: ${file}`);
  }
  return parsed;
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
 * @param {EnvMap} [env]
 * @returns {string}
 */
export function resolveEffectiveApiBase(env = process.env) {
  if (env['GR8R_URL'] !== undefined && env['GR8R_URL'] !== '') {
    return normalizeApiBase(env['GR8R_URL']);
  }
  const cfg = readUserConfig(env);
  return normalizeApiBase(firstNonEmpty(optStr(cfg, 'url')));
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
    let connected = false;
    sock.once('close', () => resolve(connected));
    sock.setTimeout(250, () => sock.destroy());
    sock.once('error', () => sock.destroy());
    sock.once('connect', () => {
      connected = true;
      sock.destroy();
    });
  });
}

/**
 * @param {string | undefined} raw
 * @returns {string}
 */
export function normalizeProxyUrl(raw) {
  const s = (raw ?? '').trim();
  if (s === '' || s.toLowerCase() === 'direct') {
    return '';
  }
  const proxy = URL.parse(s.includes('://') ? s : `http://${s}`);
  if (!proxy || (proxy.protocol !== 'http:' && proxy.protocol !== 'https:')) {
    throw new Error('Invalid proxy URL. Use an HTTP or HTTPS proxy or "direct".');
  }
  return proxy.href.replace(/\/$/, '');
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
  const { method = 'GET', headers = {}, body, agent, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = options;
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
        readStreamBuffer(res)
          .then(buffer => {
            const text = buffer.toString('utf8');
            /** @type {unknown} */
            let json = null;
            try {
              json = text !== '' ? parseJson(text) : null;
            } catch {
              /* non-JSON response */
            }
            resolve({ status: res.statusCode ?? 0, headers: res.headers, buffer, text, json });
          })
          .catch(fail);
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
    if (isRecord(entry) && entry['type'] === 'session_info' && typeof entry['name'] === 'string' && entry['name'].trim() !== '') {
      return entry['name'].trim();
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
  const trimmed = env['PI_SESSION_ID']?.trim();
  return trimmed !== undefined && trimmed !== '' ? trimmed : undefined;
}

/**
 * @param {SessionAgentHints} hints
 * @returns {string | undefined}
 */
export function resolveSessionAgent({ name, file, id }) {
  const trimmedName = name?.trim();
  const sessionName = trimmedName !== undefined && trimmedName !== '' ? trimmedName : resolveSessionNameFromFile(file?.trim());
  return resolveSessionAgentIdentity({ name: sessionName, id });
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
  if (env['GR8R_AGENT'] !== undefined) {
    return nullableOpt(env['GR8R_AGENT']) ?? null;
  }
  return resolveSessionAgent({ name: env['PI_SESSION_NAME'], file: env['PI_SESSION_FILE'], id: resolveSessionId(env) }) ?? null;
}

/** @param {...(string | undefined)} values */
function firstNonEmpty(...values) {
  return values.find(value => value !== undefined && value !== '');
}

/** @param {string} apiBase @param {string | undefined} explicit @param {EnvMap} env @returns {ProxyRoute} */
function resolveProxy(apiBase, explicit, env) {
  const httpsTarget = apiBase.startsWith('https:');
  const lower = httpsTarget ? 'https_proxy' : 'http_proxy';
  const upper = httpsTarget ? 'HTTPS_PROXY' : 'HTTP_PROXY';
  const lowerProxy = firstNonEmpty(env[lower]);
  const proxy = normalizeProxyUrl(explicit ?? lowerProxy ?? firstNonEmpty(env[upper], env['all_proxy'], env['ALL_PROXY']));
  if (proxy === '') {
    return { proxy, noProxy: '' };
  }

  // Explicit bypass variables (including empty ones) replace Gr8r's ambient loopback default.
  const defaultBypass = explicit === undefined && env['no_proxy'] === undefined && env['NO_PROXY'] === undefined ? 'localhost,127.0.0.1,::1' : '';
  const noProxy = firstNonEmpty(env['no_proxy'], env['NO_PROXY']) ?? defaultBypass;
  const proxyEnv = {
    ...(explicit === undefined
      ? { http_proxy: env['http_proxy'], HTTP_PROXY: env['HTTP_PROXY'], https_proxy: env['https_proxy'], HTTPS_PROXY: env['HTTPS_PROXY'] }
      : {}),
    [explicit === undefined && lowerProxy !== undefined ? lower : upper]: proxy,
    no_proxy: env['no_proxy'],
    NO_PROXY: env['NO_PROXY'] ?? defaultBypass,
  };
  return { proxy, noProxy, proxyEnv };
}

/**
 * @param {TransportAuthState} auth
 * @returns {boolean}
 */
function hasActiveToken(auth) {
  return auth.token !== '';
}

export class Gr8rClient {
  /** @readonly @type {boolean} */
  #ownsTransports;
  /** @readonly */
  #lifetime = new AbortController();
  /** @readonly @type {SharedRequest<boolean>} */
  #proxyProbe = new SharedRequest();

  /**
   * @param {EnvMap} [env]
   * @returns {string}
   */
  static resolveEffectiveApiBase(env = process.env) {
    return resolveEffectiveApiBase(env);
  }

  /**
   * @param {Gr8rClientOptions} [options]
   */
  constructor(options = {}) {
    const { url, token, proxy, agent, env = process.env, sessionId = resolveSessionId(env), signal, transports } = options;
    const cfg = readUserConfig(env);
    const configuredUrl = firstNonEmpty(optStr(cfg, 'url'));
    const override = url ?? firstNonEmpty(env['GR8R_URL']);
    this.apiBase = normalizeApiBase(override ?? configuredUrl);
    this.explicitToken = firstNonEmpty(token, env['GR8R_TOKEN']) ?? '';
    if (this.explicitToken === '' && (override === undefined || (configuredUrl !== undefined && this.apiBase === parseApiBase(configuredUrl)))) {
      this.explicitToken = optStr(cfg, 'token') ?? '';
    }
    this.agent = resolveDefaultAgent(agent, env);
    this.sessionId = sessionId;
    this.signal = signal;
    this.#ownsTransports = !transports;
    this.transports = transports ?? new Gr8rTransports();
    const route = resolveProxy(this.apiBase, proxy ?? env['GR8R_PROXY'] ?? optStr(cfg, 'proxy'), env);
    this.proxy = route.proxy;
    this.transport = this.transports.get(this.apiBase, route);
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
    this.#lifetime.abort(new Error('Gr8r client has been destroyed'));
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

  /** @param {AbortSignal | undefined} signal */
  #requestSignal(signal) {
    return signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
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
    const requestSignal = this.#requestSignal(signal);
    if (requestSignal.aborted || isOutcomeUnknown(failure) || usedProxy !== '' || code === undefined || !PROXY_RETRY_CODES.has(code)) {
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
    const reachable = await this.#proxyProbe.run(probeSignal => probeTcpPort(p.hostname, Number(p.port), probeSignal), requestSignal);
    requestSignal.throwIfAborted();
    if (this.#hasProxy()) {
      return true;
    }
    if (!reachable) {
      return false;
    }
    direct.tokens.delete(this.explicitToken);
    const route = resolveProxy(this.apiBase, TAILSCALE_PROXY, {});
    this.proxy = route.proxy;
    this.transport = this.transports.get(this.apiBase, route);
    this.auth = this.#initAuth(this.transport);
    return true;
  }

  /**
   * @param {string} apiPath
   * @param {RawHttpRequestOptions} [opts]
   * @param {AbortSignal} [signal]
   * @returns {Promise<RawHttpResponse>}
   */
  async sendRaw(apiPath, opts = {}, signal = this.signal) {
    const requestSignal = this.#requestSignal(signal);
    requestSignal.throwIfAborted();
    return rawHttpRequest(this.apiBase + apiPath, { ...opts, agent: this.transport.agent, signal: requestSignal });
  }

  /**
   * @param {AbortSignal} signal
   * @returns {Promise<string>}
   */
  async #fetchToken(signal) {
    // Bootstrap belongs to the transport's waiters, even if its first client is disposed.
    const res = await rawHttpRequest(`${this.apiBase}/config`, { agent: this.transport.agent, signal });
    if (res.status !== 200) {
      throw new Error(`Failed to obtain token from ${this.apiBase}/config: ${httpErrorDetail(res)}`);
    }
    const body = assertJsonRecordResponse(res, 'GET', `${this.apiBase}/config`);
    const token = optStr(body, 'token');
    if (token !== undefined && token !== '') {
      return token;
    }
    if (body['authRequired'] === true) {
      if (this.explicitToken !== '') {
        throw new Error(`Server at ${this.apiBase} requires an explicit token and rejected the configured one. Check GR8R_TOKEN or --token.`);
      }
      throw new Error(
        `Server at ${this.apiBase} requires an explicit token on non-Tailscale routes. Set GR8R_TOKEN, pass --token, or run "gr8r config set --token <token>".`,
      );
    }
    throw new Error(`No token returned by ${this.apiBase}/config`);
  }

  /**
   * @param {AbortSignal} [signal]
   * @returns {Promise<string>}
   */
  async ensureToken(signal = this.signal) {
    const { auth, proxy } = this;
    const requestSignal = this.#requestSignal(signal);
    requestSignal.throwIfAborted();
    if (!auth) {
      throw new Error('Gr8r client has been destroyed');
    }
    if (hasActiveToken(auth)) {
      return auth.token;
    }

    // The bootstrap belongs to all waiters, not the first Pi call's signal.
    if (!auth.pending) {
      const controller = new AbortController();
      const promise = this.#fetchToken(controller.signal).then(token => {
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
      const reason = requestSignal.reason;
      cancelled.reject(reason);
    };
    requestSignal.addEventListener('abort', abort, { once: true });
    try {
      return await Promise.race([pending.promise, cancelled.promise]);
    } catch (failure) {
      // Each waiter switches routes before joining the proxy's own bootstrap.
      if (await this.tryProxy(failure, signal, proxy)) {
        return await this.ensureToken(signal);
      }
      throw failure;
    } finally {
      requestSignal.removeEventListener('abort', abort);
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
   * @param {RequestWriteOptions} [options]
   * @returns {Promise<JsonRecord>}
   */
  async request(method, apiPath, body, signal = this.signal, options) {
    const idempotencyKey = options?.idempotencyKey;
    const replayOnly = options?.replayOnly === true;
    const reqMethod = replayOnly ? 'POST' : method;
    const reqPath = replayOnly ? '/idempotency/replay' : apiPath;
    const reqBody = replayOnly ? buildIdempotencyReplayPayload(this.apiBase, method, apiPath, body) : body;
    const res = await this.authorizedRequest(
      reqPath,
      {
        method: reqMethod,
        headers: {
          ...(reqBody !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(idempotencyKey !== undefined && idempotencyKey !== '' ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body: reqBody !== undefined ? JSON.stringify(reqBody) : undefined,
      },
      signal,
    );
    return assertJsonRecordResponse(res, reqMethod, this.apiBase + reqPath);
  }

  /**
   * @param {string[]} refs
   * @returns {Promise<JsonRecord[]>}
   */
  taskViews(refs) {
    return fetchTaskViews((method, apiPath, body, signal, options) => this.request(method, apiPath, body, signal, options), refs, this.signal);
  }

  /**
   * @param {string[]} refs
   * @param {JsonRecord} patch
   * @param {RequestWriteOptions} [options]
   * @returns {AsyncGenerator<JsonRecord, void, undefined>}
   */
  patchTasks(refs, patch, options) {
    return patchTasksBatch(
      (method, apiPath, body, signal, reqOptions) => this.request(method, apiPath, body, signal, reqOptions),
      refs,
      patch,
      this.signal,
      options,
    );
  }

  /**
   * @param {string} ref
   * @param {string[] | undefined} targets
   * @param {MarkSubtasksDoneOptions} [options]
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ rev: unknown; task: JsonRecord; results: JsonRecord[] }>}
   */
  markSubtasksDone(ref, targets, options, signal = this.signal) {
    return markTaskSubtasksDone(
      (method, apiPath, body, abort, reqOptions) => this.request(method, apiPath, body, abort, reqOptions),
      ref,
      targets,
      options,
      signal,
    );
  }

  /**
   * @param {Buffer | Uint8Array} buf
   * @param {string} fileName
   * @returns {Promise<JsonRecord>}
   */
  async uploadBlob(buf, fileName) {
    const res = await this.authorizedRequest('/blobs', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(fileName) },
      body: buf,
      timeoutMs: 60000,
    });
    return assertJsonRecordResponse(res, 'POST', `${this.apiBase}/blobs`);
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
