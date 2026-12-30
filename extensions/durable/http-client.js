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
  SharedRequest,
} from '../../cli/client-helpers.js';
import { asRecord, errorCode, errorMessage, optStr, parseJson } from '../../cli/json.js';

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
 *   authorizedRequest?: ((request: {
 *     method: string;
 *     path: string;
 *     headers: Readonly<Record<string, string>>;
 *     body: string | undefined;
 *     signal: AbortSignal;
 *   }) => Promise<{ status: number; text: string; contentType: string | null }>) | undefined;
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
 * @param {Record<string, string | undefined>} env
 * @param {CallContext} [context]
 * @returns {Promise<JsonRecord>}
 */
async function resolveRemoteConfig(executionEnv, env, context) {
  if (!executionEnv?.readTextFile) {
    return {};
  }
  const root = first(env['XDG_CONFIG_HOME']) ?? '~/.config';
  const path = first(env['GR8R_CONFIG']) ?? `${root.replace(/[\\/]+$/u, '')}/gr8r/config.json`;
  const result = await executionEnv.readTextFile(path, context);
  context?.abortSignal?.throwIfAborted();
  const file = asRecord(result);
  if (file['ok'] === false) {
    if (errorCode(file['error']) === 'not_found') {
      return {};
    }
    if (errorCode(file['error']) === 'aborted') {
      throw new DOMException('Reading Gr8r config was aborted.', 'AbortError');
    }
    throw new Error(`Could not read Gr8r config at ${path}: ${errorMessage(file['error'])}`, { cause: file['error'] });
  }
  const text = typeof result === 'string' ? result : optStr(file, 'value');
  try {
    return text === undefined ? {} : asRecord(parseJson(text));
  } catch (error) {
    throw new Error(`Invalid JSON in Gr8r config at ${path}.`, { cause: error });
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

/** @param {string | undefined} url @param {string | undefined} savedUrl */
function matchesTokenOrigin(url, savedUrl) {
  const origin = url === undefined ? undefined : URL.parse(url)?.origin;
  return origin !== undefined && savedUrl !== undefined && origin === URL.parse(savedUrl)?.origin;
}

/** @param {FetchOptions} options @param {Record<string, string | undefined>} env */
function explicitToken(options, env) {
  if (options.authorizedRequest !== undefined) {
    return;
  }
  const envUrl = first(env['GR8R_URL']);
  const useEnvToken = matchesTokenOrigin(first(options.url, envUrl), envUrl);
  return first(options.token, useEnvToken ? env['GR8R_TOKEN'] : undefined);
}

/** @param {string | undefined} url @param {string | undefined} token */
function requireTokenUrl(url, token) {
  if (url === undefined && token !== undefined) {
    throw new Error('Gr8r token has no server URL. Set url alongside token in ~/.config/gr8r/config.json or supply GR8R_URL and GR8R_TOKEN together.');
  }
}

export class FetchGr8rClient {
  /** @type {boolean | undefined} */
  #idempotent;
  /** @type {boolean | undefined} */
  #idempotentReplayOnly;
  /** @type {string | undefined} */
  #token;
  /** @readonly @type {SharedRequest<string>} */
  #tokenRefresh = new SharedRequest();

  /**
   * @param {FetchOptions} [options]
   * @param {RemoteEnv} [executionEnv]
   * @param {CallContext} [context]
   * @returns {Promise<FetchGr8rClient>}
   */
  static async create(options = {}, executionEnv, context) {
    const env = options.env ?? readGlobalProcessEnv();
    const url = first(options.url, env['GR8R_URL']);
    const useLocalToken = options.authorizedRequest === undefined;
    const token = explicitToken(options, env);
    const config =
      url === undefined || (useLocalToken && token === undefined)
        ? await resolveRemoteConfig(executionEnv, env, context).catch((/** @type {unknown} */ error) => {
            context?.abortSignal?.throwIfAborted();
            if (url === undefined || (error instanceof Error && error.name === 'AbortError')) {
              throw error;
            }
            return {};
          })
        : {};
    const savedUrl = first(optStr(config, 'url'));
    const targetUrl = url ?? savedUrl;
    const fileToken = useLocalToken ? first(optStr(config, 'token')) : undefined;
    requireTokenUrl(first(targetUrl, options.defaultUrl), fileToken);
    // A saved token belongs to its saved origin, even when a setting or GR8R_URL overrides the URL.
    const savedToken = matchesTokenOrigin(targetUrl, savedUrl) ? fileToken : undefined;
    return new FetchGr8rClient({ ...options, env, url: targetUrl, token: token ?? savedToken });
  }

  /** @param {FetchOptions} [options] */
  constructor(options = {}) {
    const env = options.env ?? readGlobalProcessEnv();
    const explicitUrl = first(options.url, env['GR8R_URL'], options.defaultUrl);
    const token = explicitToken(options, env);
    if (options.authorizedRequest === undefined) {
      requireTokenUrl(explicitUrl, first(options.token, env['GR8R_TOKEN']));
    }
    this.apiBase = normalizeApiBase(explicitUrl ?? DEFAULT_URL);
    this.sessionId = options.sessionId;
    const name = options.sessionName ?? env['PI_SESSION_NAME'];
    this.agent = first(options.agent, env['GR8R_AGENT']) ?? resolveSessionAgentIdentity({ name, id: options.sessionId }) ?? null;
    this.signal = options.signal;
    this.authorizedRequest = options.authorizedRequest;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#token = token;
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
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const init = {
      method,
      headers: { accept: 'application/json', ...headers },
      redirect: /** @type {const} */ ('error'),
      signal: combined,
      ...(payload !== undefined ? { body: payload } : {}),
    };
    combined.throwIfAborted();
    try {
      if (this.authorizedRequest !== undefined) {
        const { status, text, contentType } = await this.authorizedRequest({ method, path, headers: init.headers, body: payload, signal: combined });
        return { status, text, headers: contentType === null ? undefined : { 'content-type': contentType }, json: parseBody(text) };
      }
      const response = await this.fetch(this.apiBase + path, init);
      const text = await response.text();
      return { status: response.status, headers: response.headers, text, json: parseBody(text) };
    } catch (error) {
      const refusal = this.authorizedRequest === undefined ? undefined : errorCode(error);
      if (method === 'GET' || refusal === 'forbidden' || refusal === 'invalid') {
        throw error;
      }
      throw annotateError(new Error(errorMessage(error), { cause: error }), { outcomeUnknown: true });
    }
  }

  /** @param {AbortSignal | undefined} signal */
  async #config(signal) {
    const res = await this.#send('GET', '/config', {}, undefined, signal);
    signal?.throwIfAborted();
    if (res.status !== 200 && res.status !== 404 && res.status !== 405) {
      throw annotateError(new Error(`Failed to read ${this.apiBase}/config (HTTP ${res.status}): ${httpErrorDetail(res)}`), {
        status: res.status,
        payload: res.json,
      });
    }
    const config = res.status === 200 ? assertJsonRecordResponse(res, 'GET', `${this.apiBase}/config`) : {};
    this.#idempotent = res.status === 200 && config['idempotencyKeys'] === true;
    this.#idempotentReplayOnly = this.#idempotent && config['idempotencyReplayOnly'] === true;
    return { status: res.status, config };
  }

  /** @param {AbortSignal | undefined} signal */
  async #ensureConfig(signal) {
    signal?.throwIfAborted();
    if (this.#idempotent === undefined) {
      const { status, config } = await this.#config(signal);
      const token = optStr(config, 'token');
      if (this.authorizedRequest === undefined && status === 200 && token !== undefined && token !== '') {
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
    if (status === 200 && config['authRequired'] === true && (token === undefined || token === '')) {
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
    return await this.#tokenRefresh.run(async bootstrapSignal => {
      const token = await this.#bootstrap(bootstrapSignal);
      bootstrapSignal.throwIfAborted();
      this.#token = token;
      return token;
    }, signal);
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

  /** @param {AbortSignal | undefined} signal */
  async #requestToken(signal) {
    return this.authorizedRequest === undefined ? (this.#token ?? (await this.#refresh(signal))) : undefined;
  }

  /** @param {string | undefined} token @param {unknown} body @param {RequestWriteOptions} options */
  #headers(token, body, options) {
    return {
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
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
    const token = await this.#requestToken(signal);
    const prepared = this.#prepareRequest(method, apiPath, body, options);
    const headers = this.#headers(token, prepared.body, options);
    let res = await this.#send(prepared.method, prepared.apiPath, headers, prepared.body, signal);
    if (token !== undefined && (res.status === 401 || res.status === 403)) {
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
}
