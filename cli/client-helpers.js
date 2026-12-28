import { asRecord, isRecord, optStr } from './json.js';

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
 */

export const DEFAULT_URL = 'https://m1-mbp.tail854973.ts.net:8443';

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
  const source = rawUrl !== undefined && rawUrl !== '' ? rawUrl : DEFAULT_URL;
  const trimmed = source.trim().replace(/\/+$/, '');
  return trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`;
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
