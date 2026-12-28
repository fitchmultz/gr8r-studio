import {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_URL,
  annotateError,
  assertJsonRecordResponse,
  buildIdempotencyReplayPayload,
  fetchTaskViews,
  httpErrorDetail,
  markTaskSubtasksDone,
  normalizeApiBase,
  patchTasksBatch,
  resolveSessionAgentIdentity,
} from '../../cli/client-helpers.js';
import { asRecord, errorMessage, optStr, parseJson } from '../../cli/json.js';

/** @import { MarkSubtasksDoneOptions, RequestWriteOptions } from '../../cli/client-helpers.js' */
/** @import { JsonRecord } from '../../cli/json.js' */
/** @import { CallContext } from './index.js' */

/**
 * @typedef {{
 *   url?: string | undefined;
 *   token?: string | undefined;
 *   agent?: string | undefined;
 *   sessionId?: string | undefined;
 *   sessionName?: string | undefined;
 *   env?: Record<string, string | undefined> | undefined;
 *   fetch?: typeof globalThis.fetch | undefined;
 *   timeoutMs?: number | undefined;
 *   signal?: AbortSignal | undefined;
 *   defaultUrl?: string | undefined;
 * }} FetchOptions
 * @typedef {{ readTextFile?(path: string, context?: CallContext): Promise<unknown> }} RemoteEnv
 */

/** @returns {Record<string, string | undefined>} */
function readGlobalProcessEnv() {
  /** @type {{ process?: { env?: Record<string, string | undefined> } }} */
  const host = globalThis;
  return 'process' in globalThis ? (host.process?.env ?? {}) : {};
}

/**
 * @param {RemoteEnv | undefined} executionEnv
 * @param {CallContext} [context]
 * @returns {Promise<JsonRecord>}
 */
async function resolveRemoteConfig(executionEnv, context) {
  if (typeof executionEnv?.readTextFile !== 'function') {
    return {};
  }
  try {
    const result = await executionEnv.readTextFile('~/.config/gr8r/config.json', context);
    const file = asRecord(result);
    const text = typeof result === 'string' ? result : optStr(file, 'value');
    return text === undefined || file.ok === false ? {} : asRecord(parseJson(text));
  } catch {
    context?.abortSignal?.throwIfAborted();
    return {};
  }
}

/** @param {string} text */
function parseBody(text) {
  try {
    return parseJson(text);
  } catch {
    return null;
  }
}

/** @param {...(string | undefined)} values */
function first(...values) {
  return values.find(value => value !== undefined && value !== '');
}

/** @param {string} url */
function fetchApiBase(url) {
  const endpoint = URL.parse(url);
  if (endpoint && (endpoint.username !== '' || endpoint.password !== '')) {
    throw new Error('Remove credentials from the Gr8r server URL and use GR8R_TOKEN instead.');
  }
  if (!endpoint || (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') || endpoint.search !== '') {
    throw new Error('Invalid Gr8r server URL. Set GR8R_URL or the config URL to an absolute http:// or https:// address and omit query strings.');
  }
  endpoint.hash = '';
  endpoint.search = '';
  return normalizeApiBase(endpoint.toString());
}

export class FetchGr8rClient {
  /** @type {boolean | undefined} */
  #idempotent;
  /** @type {boolean | undefined} */
  #idempotentReplayOnly;
  /** @type {string | undefined} */
  #token;
  /** @type {Promise<string> | undefined} */
  #pending;

  /**
   * @param {FetchOptions} [options]
   * @param {RemoteEnv} [executionEnv]
   * @param {CallContext} [context]
   * @returns {Promise<FetchGr8rClient>}
   */
  static async create(options = {}, executionEnv, context) {
    const env = options.env ?? readGlobalProcessEnv();
    const url = first(options.url, env.GR8R_URL);
    const token = first(options.token, env.GR8R_TOKEN);
    const config = url === undefined && token === undefined ? await resolveRemoteConfig(executionEnv, context) : {};
    return new FetchGr8rClient({ ...options, env, url: url ?? optStr(config, 'url'), token: token ?? optStr(config, 'token') });
  }

  /** @param {FetchOptions} [options] */
  constructor(options = {}) {
    const env = options.env ?? readGlobalProcessEnv();
    const explicitUrl = first(options.url, env.GR8R_URL, options.defaultUrl);
    const explicitToken = first(options.token, env.GR8R_TOKEN);
    if (explicitUrl === undefined && explicitToken !== undefined) {
      throw new Error('Gr8r token has no server URL. Set url alongside token in ~/.config/gr8r/config.json or supply GR8R_URL and GR8R_TOKEN together.');
    }
    this.apiBase = fetchApiBase(explicitUrl ?? DEFAULT_URL);
    this.sessionId = options.sessionId;
    const name = options.sessionName ?? env.PI_SESSION_NAME;
    this.agent = first(options.agent, env.GR8R_AGENT) ?? resolveSessionAgentIdentity({ name, id: options.sessionId }) ?? null;
    this.signal = options.signal;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#token = explicitToken;
  }

  /**
   * @param {string} method
   * @param {string} path
   * @param {Record<string, string>} headers
   * @param {unknown} body
   * @param {AbortSignal | undefined} signal
   */
  async #send(method, path, headers, body, signal) {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const init = {
      method,
      headers: { accept: 'application/json', ...headers },
      redirect: /** @type {const} */ ('error'),
      signal: combined,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    };
    combined.throwIfAborted();
    try {
      const response = await this.fetch(this.apiBase + path, init);
      const text = await response.text();
      return { status: response.status, headers: response.headers, text, json: parseBody(text) };
    } catch (error) {
      if (method === 'GET') {
        throw error;
      }
      throw annotateError(new Error(errorMessage(error), { cause: error }), { outcomeUnknown: true });
    }
  }

  /** @param {AbortSignal | undefined} signal */
  async #config(signal) {
    const res = await this.#send('GET', '/config', {}, undefined, signal);
    if (res.status !== 200 && res.status !== 404 && res.status !== 405) {
      throw annotateError(new Error(`Failed to read ${this.apiBase}/config (HTTP ${res.status}): ${httpErrorDetail(res)}`), {
        status: res.status,
        payload: res.json,
      });
    }
    const config = res.status === 200 ? assertJsonRecordResponse(res, 'GET', `${this.apiBase}/config`) : {};
    this.#idempotent = res.status === 200 && config.idempotencyKeys === true;
    this.#idempotentReplayOnly = this.#idempotent && config.idempotencyReplayOnly === true;
    return { status: res.status, config };
  }

  /** @param {AbortSignal | undefined} signal */
  async #ensureConfig(signal) {
    signal?.throwIfAborted();
    if (this.#idempotent === undefined) {
      const { status, config } = await this.#config(signal);
      const token = optStr(config, 'token');
      if (status === 200 && token !== undefined && token !== '') {
        this.#token ??= token;
      }
    }
  }

  /**
   * @param {AbortSignal} [signal]
   * @returns {Promise<boolean>}
   */
  async supportsIdempotencyKeys(signal = this.signal) {
    await this.#ensureConfig(signal);
    return this.#idempotent === true;
  }

  /**
   * @param {AbortSignal} [signal]
   * @returns {Promise<boolean>}
   */
  async supportsIdempotencyReplayOnly(signal = this.signal) {
    await this.#ensureConfig(signal);
    return this.#idempotentReplayOnly === true;
  }

  /** @param {AbortSignal | undefined} signal */
  async #bootstrap(signal) {
    const { status, config } = await this.#config(signal);
    const token = optStr(config, 'token');
    if (status === 200 && config.authRequired === true && (token === undefined || token === '')) {
      throw new Error(
        `Server at ${this.apiBase} requires an explicit token on non-Tailscale routes. Set GR8R_TOKEN, pass --token, or run "gr8r config set --token <token>".`,
      );
    }
    if (status !== 200 || token === undefined || token === '') {
      throw new Error(`Failed to obtain token from ${this.apiBase}/config (HTTP ${status})`);
    }
    return token;
  }

  /** @param {AbortSignal | undefined} signal */
  async #refresh(signal) {
    this.#pending ??= this.#bootstrap(signal).finally(() => {
      this.#pending = undefined;
    });
    this.#token = await this.#pending;
    return this.#token;
  }

  /** @param {string} rejected @param {AbortSignal | undefined} signal */
  async #replacement(rejected, signal) {
    try {
      const token = this.#token === rejected ? await this.#refresh(signal) : this.#token;
      return token === rejected ? undefined : token;
    } catch {
      signal?.throwIfAborted();
      // A failed bootstrap must not obscure the original authorization error.
      return;
    }
  }

  /** @param {string} token @param {unknown} body @param {RequestWriteOptions} options */
  #headers(token, body, options) {
    return {
      authorization: `Bearer ${token}`,
      ...(this.agent !== null && this.agent !== '' ? { 'x-gr8r-agent': encodeURIComponent(this.agent) } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.idempotencyKey !== undefined && options.idempotencyKey !== '' ? { 'idempotency-key': options.idempotencyKey } : {}),
    };
  }

  /** @param {string} method @param {string} apiPath @param {unknown} body @param {RequestWriteOptions} options */
  #prepareRequest(method, apiPath, body, options) {
    if (options.replayOnly === true) {
      return {
        replayOnly: true,
        method: 'POST',
        apiPath: '/idempotency/replay',
        body: buildIdempotencyReplayPayload(this.apiBase, method, apiPath, body),
      };
    }
    return { replayOnly: false, method, apiPath, body };
  }

  /**
   * @param {string} method
   * @param {string} apiPath
   * @param {unknown} [body]
   * @param {AbortSignal} [signal]
   * @param {RequestWriteOptions} [options]
   * @returns {Promise<JsonRecord>}
   */
  async request(method, apiPath, body, signal = this.signal, options = {}) {
    signal?.throwIfAborted();
    const token = this.#token ?? (await this.#refresh(signal));
    const prepared = this.#prepareRequest(method, apiPath, body, options);
    const headers = this.#headers(token, prepared.body, options);
    let res = await this.#send(prepared.method, prepared.apiPath, headers, prepared.body, signal);
    if (res.status === 401 || res.status === 403) {
      const replacement = await this.#replacement(token, signal);
      if (replacement !== undefined && (!prepared.replayOnly || this.#idempotentReplayOnly === true)) {
        headers.authorization = `Bearer ${replacement}`;
        res = await this.#send(prepared.method, prepared.apiPath, headers, prepared.body, signal);
      }
    }
    if (res.status < 200 || res.status >= 300) {
      throw annotateError(new Error(httpErrorDetail(res)), {
        status: res.status,
        payload: res.json,
        ...(prepared.method !== 'GET' && res.status >= 500 ? { outcomeUnknown: true } : {}),
      });
    }
    return assertJsonRecordResponse(res, prepared.method, this.apiBase + prepared.apiPath);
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
   * @returns {Promise<{ rev: unknown; task: JsonRecord; results: JsonRecord[] }>}
   */
  markSubtasksDone(ref, targets, options) {
    return markTaskSubtasksDone((method, apiPath, body, signal, reqOptions) => this.request(method, apiPath, body, signal, reqOptions), ref, targets, options);
  }
}
