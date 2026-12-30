import { asRecord, errorPayload, isRecord, optStr, rec, recs } from './json.js';

/** @template T */
export class SharedRequest {
  /** @type {{ controller: AbortController; promise: Promise<T>; waiters: number } | undefined} */
  #pending;

  /**
   * Join one in-flight operation without tying it to any single caller.
   * @param {(signal: AbortSignal) => Promise<T>} start
   * @param {AbortSignal} [signal]
   * @returns {Promise<T>}
   */
  async run(start, signal) {
    signal?.throwIfAborted();
    if (!this.#pending) {
      const controller = new AbortController();
      const promise = start(controller.signal).finally(() => {
        if (this.#pending?.controller === controller) {
          this.#pending = undefined;
        }
      });
      this.#pending = { controller, promise, waiters: 0 };
    }
    const pending = this.#pending;
    pending.waiters += 1;
    /** @type {PromiseWithResolvers<never>} */
    const cancelled = Promise.withResolvers();
    const abort = () => {
      /** @type {unknown} */
      const reason = signal?.reason;
      cancelled.reject(reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted === true) {
      abort();
    }
    try {
      return await Promise.race([pending.promise, cancelled.promise]);
    } finally {
      signal?.removeEventListener('abort', abort);
      pending.waiters -= 1;
      if (pending.waiters === 0 && this.#pending === pending) {
        this.#pending = undefined;
        pending.controller.abort();
      }
    }
  }
}

/**
 * @import { JsonRecord } from './json.js'
 */

/**
 * @typedef {Error & {
 *   code?: string | undefined;
 *   status?: number | undefined;
 *   payload?: unknown;
 *   outcomeUnknown?: boolean | undefined;
 * }} Gr8rError
 * @typedef {{
 *   code?: string | undefined;
 *   status?: number | undefined;
 *   payload?: unknown;
 *   outcomeUnknown?: boolean | undefined;
 * }} Gr8rErrorProps
 * @typedef {{
 *   commit?: string | undefined;
 *   pr?: string | undefined;
 *   verified?: string | undefined;
 * }} ReceiptInput
 * @typedef {{
 *   name?: string | undefined;
 *   id?: string | undefined;
 * }} SessionIdentityHints
 * @typedef {{
 *   status: number;
 *   text: string;
 *   json: unknown;
 * }} HttpErrorResponseLike
 * @typedef {{
 *   status: number;
 *   headers?: Record<string, unknown> | Headers | undefined;
 *   text: string;
 *   json: unknown;
 * }} HttpResponseLike
 * @typedef {{
 *   idempotencyKey?: string | undefined;
 *   replayOnly?: boolean | undefined;
 * }} RequestWriteOptions
 * @typedef {{
 *   all?: boolean | undefined;
 *   onMarked?: ((result: JsonRecord) => void) | undefined;
 *   done?: boolean | undefined;
 *   title?: string | undefined;
 *   note?: string | undefined;
 *   due?: string | null | undefined;
 *   assignee?: string | null | undefined;
 * }} MarkSubtasksDoneOptions
 * @typedef {(
 *   method: string,
 *   apiPath: string,
 *   body?: unknown,
 *   signal?: AbortSignal,
 *   options?: RequestWriteOptions,
 * ) => Promise<JsonRecord>} ClientRequestFn
 */

export const DEFAULT_URL = 'https://m1-mbp.tail854973.ts.net:8443';
export const DEFAULT_TIMEOUT_MS = 20_000;
export const TASK_VIEW_BATCH_SIZE = 6;

/** @type {Readonly<Record<string, string>>} */
export const TASK_STATUS_ALIASES = Object.freeze({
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
});

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

/**
 * @param {Error} error
 * @param {Gr8rErrorProps} props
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
 * @param {string | undefined} rawUrl
 * @returns {string}
 */
export function normalizeApiBase(rawUrl) {
  const base = parseApiBase(rawUrl ?? DEFAULT_URL);
  if (base === undefined) {
    throw new Error(
      'Invalid Gr8r server URL. Set GR8R_URL or the config URL to an absolute http:// or https:// address, omit query strings, and set credentials via GR8R_TOKEN.',
    );
  }
  return base;
}

/** @param {string} rawUrl */
export function parseApiBase(rawUrl) {
  const endpoint = URL.parse(rawUrl);
  if (
    !endpoint ||
    (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') ||
    endpoint.search !== '' ||
    endpoint.username !== '' ||
    endpoint.password !== ''
  ) {
    return;
  }
  const base = endpoint.origin + endpoint.pathname.replace(/\/+$/, '');
  return base.endsWith('/api') ? base : `${base}/api`;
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
 * @param {JsonRecord[]} subtasks
 * @param {string} taskKey
 * @param {string} target
 * @returns {string}
 */
export function resolveSubtaskTargetId(subtasks, taskKey, target) {
  const exact = subtasks.find(s => s['id'] === target);
  if (exact && typeof exact['id'] === 'string') {
    return exact['id'];
  }
  if (/^[1-9]\d*$/.test(target)) {
    const indexed = subtasks[Number(target) - 1];
    if (indexed && typeof indexed['id'] === 'string') {
      return indexed['id'];
    }
  }
  const lower = target.toLowerCase();
  const matches = subtasks.filter(s => typeof s['title'] === 'string' && s['title'].toLowerCase() === lower);
  if (matches.length > 1) {
    throw new Error(`Multiple subtasks match "${target}" on ${taskKey}; use an ID or index`);
  }
  const firstMatch = matches[0];
  if (!firstMatch || typeof firstMatch['id'] !== 'string') {
    throw new Error(`Subtask "${target}" not found on ${taskKey}; use an ID, index, or exact title`);
  }
  return firstMatch['id'];
}

/**
 * @param {HttpErrorResponseLike} res
 * @returns {string}
 */
export function httpErrorDetail(res) {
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

/**
 * @param {Record<string, unknown> | Headers | undefined} headers
 * @returns {string}
 */
function readContentType(headers) {
  if (!headers) {
    return '';
  }
  if (headers instanceof Headers) {
    return headers.get('content-type') ?? '';
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'content-type') {
      continue;
    }
    if (typeof value === 'string') {
      return value;
    }
    if (Array.isArray(value)) {
      const first = value.find(item => typeof item === 'string');
      return typeof first === 'string' ? first : '';
    }
  }
  return '';
}

/**
 * @param {HttpResponseLike} res
 * @param {string} method
 * @param {string} targetUrl
 * @returns {JsonRecord}
 */
export function assertJsonRecordResponse(res, method, targetUrl) {
  if (isRecord(res.json)) {
    return res.json;
  }
  const contentType = readContentType(res.headers).trim();
  throw annotateError(
    new Error(`Invalid JSON response from ${method} ${targetUrl} (HTTP ${res.status}, content-type: ${contentType !== '' ? contentType : 'unknown'})`),
    {
      status: res.status,
      ...(method.toUpperCase() !== 'GET' ? { outcomeUnknown: true } : {}),
    },
  );
}

/**
 * @param {SessionIdentityHints} hints
 * @returns {string | undefined}
 */
export function resolveSessionAgentIdentity({ name, id }) {
  const trimmedName = name?.trim();
  if (trimmedName !== undefined && trimmedName !== '') {
    return `pi:${trimmedName}`;
  }
  const trimmedId = id?.trim();
  if (trimmedId === undefined || trimmedId === '') {
    return;
  }
  if (UUID_V7_RE.test(trimmedId)) {
    return `pi:${trimmedId.slice(0, 8)}-${trimmedId.slice(-8)}`;
  }
  if (UUID_PREFIX_RE.test(trimmedId)) {
    return `pi:${trimmedId.slice(0, 8)}`;
  }
  return `pi:${trimmedId}`;
}

/**
 * @param {ClientRequestFn} request
 * @param {string[]} refs
 * @param {AbortSignal} [signal]
 * @returns {Promise<JsonRecord[]>}
 */
export async function fetchTaskViews(request, refs, signal) {
  /** @type {JsonRecord[]} */
  const views = [];
  // Limit in-flight reads, but report the first failure in argument order,
  // even when a later key fails faster. Never start another batch on error.
  const controller = new AbortController();
  const batchSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  /** @param {string} ref */
  const fetchView = async ref => request('GET', `/tasks/${encodeURIComponent(ref)}`, undefined, batchSignal);
  try {
    for (let i = 0; i < refs.length; i += TASK_VIEW_BATCH_SIZE) {
      const batch = refs.slice(i, i + TASK_VIEW_BATCH_SIZE).map(ref => {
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
 * @param {ClientRequestFn} request
 * @param {string[]} refs
 * @param {JsonRecord} patch
 * @param {AbortSignal} [signal]
 * @param {RequestWriteOptions} [options]
 * @returns {AsyncGenerator<JsonRecord, void, undefined>}
 */
export async function* patchTasksBatch(request, refs, patch, signal, options) {
  const singleRef = refs[0];
  if (refs.length === 1 && singleRef !== undefined) {
    yield asRecord(await request('PATCH', `/tasks/${encodeURIComponent(singleRef)}`, patch, signal, options));
    return;
  }
  try {
    yield* recs(asRecord(await request('PATCH', '/tasks', { refs, patch }, signal, options)), 'results');
  } catch (failure) {
    const payload = asRecord(errorPayload(failure));
    const { failedRef } = payload;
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
 * @param {ClientRequestFn} request
 * @param {string} ref
 * @param {string[] | undefined} targets
 * @param {MarkSubtasksDoneOptions} [options]
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ rev: unknown; task: JsonRecord; results: JsonRecord[] }>}
 */
export async function markTaskSubtasksDone(request, ref, targets, options = {}, signal) {
  const { all = false, onMarked, ...fields } = options;
  const hasTargets = targets !== undefined && targets.length > 0;
  if (!all && !hasTargets) {
    throw new Error('Pass subtask targets or all');
  }
  if (all && hasTargets) {
    throw new Error('Pass either subtask targets or all, not both');
  }
  const taskPath = `/tasks/${encodeURIComponent(ref)}`;
  const fetched = asRecord(await request('GET', taskPath, undefined, signal));
  const task = rec(fetched, 'task');
  const subtasks = recs(task, 'subtasks');
  const taskKey = optStr(task, 'key') ?? ref;
  /** @type {string[]} */
  const ids = all
    ? subtasks.filter(s => s['done'] !== true && typeof s['id'] === 'string').map(s => String(s['id']))
    : (targets ?? []).map(target => resolveSubtaskTargetId(subtasks, taskKey, target));
  /** @type {JsonRecord[]} */
  const results = [];
  for (const id of new Set(ids)) {
    const result = asRecord(await request('PATCH', `${taskPath}/subtasks/${encodeURIComponent(id)}`, { done: true, ...fields }, signal));
    results.push(result);
    onMarked?.(result);
  }
  const last = results.at(-1);
  return { rev: last ? last['rev'] : fetched['rev'], task: last ? rec(last, 'task') : task, results };
}

/**
 * @param {string} apiBase
 * @param {string} method
 * @param {string} apiPath
 * @param {unknown} body
 * @returns {{ method: string; path: string; body: string }}
 */
export function buildIdempotencyReplayPayload(apiBase, method, apiPath, body) {
  // A reverse proxy strips its mount prefix before the server records the request.
  const target = new URL(`/api${apiPath}`, apiBase);
  return {
    method: method.toUpperCase(),
    path: `${target.pathname}${target.search}`,
    body: body !== undefined ? JSON.stringify(body) : '',
  };
}
