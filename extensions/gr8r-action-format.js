import { bool, errorCode, errorMessage, errorStatus, isOutcomeUnknown, num, recs, str, strList } from '../cli/json.js';
import { taskArchiveNote } from '../cli/task-format.js';
import { DEFAULT_LINE_LIMIT, PAGE_SIZE } from './gr8r-schema.js';
import { clip, PREVIEW_LENGTH, short, singleLine, uncheckedPreview } from './gr8r-shared.js';

/**
 * @import { JsonRecord } from '../cli/json.js'
 * @import { PreviewTask } from './gr8r-shared.js'
 * @import { Gr8rActionArgs } from './gr8r-action-args.js'
 * @import { ActionResult, ActionRow, Gr8rToolDetails, Gr8rToolResult } from './gr8r-action-core.js'
 */

/** @typedef {{ value: string; from: number; to: number; field?: string | undefined; ref?: string | undefined }} SearchHit */

const utf8Encoder = new TextEncoder();

/**
 * @param {SearchHit} hit
 * @returns {string}
 */
export function searchExcerpt({ value, from, to }) {
  const text = singleLine(value);
  if (text.length <= PREVIEW_LENGTH) {
    return text;
  }
  const match = text.length - singleLine(value.slice(from)).length;
  const width = singleLine(value.slice(from, to)).length;
  // Leave early matches in place and center late ones between the two ellipses.
  const context = Math.max(0, Math.floor((PREVIEW_LENGTH - 2 - width) / 2));
  const start = match + width < PREVIEW_LENGTH ? 0 : Math.min(match - context, text.length - PREVIEW_LENGTH + 1);
  const prefix = start > 0 ? '…' : '';
  return prefix + clip(text.slice(start), PREVIEW_LENGTH - prefix.length);
}

/**
 * @param {JsonRecord} t
 * @returns {PreviewTask}
 */
export function toPreviewTask(t) {
  const rawSubtasks = recs(t, 'subtasks');
  return {
    subtasks: rawSubtasks.map(s => ({ title: str(s, 'title'), done: bool(s, 'done') })),
  };
}

/**
 * @param {JsonRecord} t
 * @param {string} [title]
 * @returns {string}
 */
export function taskLine(t, title = short(str(t, 'title'))) {
  const openDepKeys = strList(t, 'openDepKeys');
  const blockedSuffix = bool(t, 'blocked') ? ` (blocked by ${short(openDepKeys.join(', '))})` : '';
  return `${str(t, 'key')} [${str(t, 'status')}] ${title}${taskArchiveNote(t)}${blockedSuffix}`;
}

/**
 * @param {JsonRecord} task
 * @param {number} [rev]
 * @returns {string}
 */
export function progress(task, rev) {
  const revision = rev === undefined ? '' : ` · rev ${rev}`;
  const doneCount = num(task, 'subtaskDoneCount');
  const totalCount = num(task, 'subtaskCount');
  return doneCount < totalCount ? ` · subtasks ${doneCount}/${totalCount}${revision}${uncheckedPreview(toPreviewTask(task))}` : '';
}

/**
 * @param {JsonRecord} t
 * @param {SearchHit | null} hit
 * @returns {string}
 */
export function taskSearchLine(t, hit) {
  if (!hit || hit.field === 'key') {
    return taskLine(t);
  }
  const excerpt = searchExcerpt(hit);
  if (hit.field === 'title') {
    return taskLine(t, excerpt);
  }
  const refPrefix = hit.ref !== undefined && hit.ref !== '' ? `${short(hit.ref)}: ` : '';
  return `${taskLine(t)} — ${refPrefix}${excerpt}`;
}

/**
 * @param {string} text
 * @param {string} [key]
 * @returns {ActionRow}
 */
export const row = (text, key) => ({ text, key });

/**
 * Break up long lines so every page can advance, even for a single-line document.
 * @param {string} text
 * @returns {ActionRow[]}
 */
export const lines = text => (text === '' ? [] : text.split(/\r?\n/).flatMap(line => (line.match(/.{1,8000}/gsu) ?? ['']).map(chunk => row(chunk))));

/**
 * @param {number} rev
 * @param {string} heading
 * @param {ActionRow[]} rows
 * @returns {ActionResult}
 */
export const pagedList = (rev, heading, rows) => ({ rev, heading, rows, paged: true });

/**
 * @param {ActionResult} result
 * @param {Gr8rActionArgs} parsedArgs
 * @param {number} [defaultLineLimit]
 * @returns {{ offset: number; total: number; paged: boolean; candidate: ActionRow[] }}
 */
export function selectCandidateRows(result, parsedArgs, defaultLineLimit = DEFAULT_LINE_LIMIT) {
  const { rows = [], paged = false, linePage = false, total = rows.length, rowsOffset = 0 } = result;
  const offset = paged ? Math.min(parsedArgs.offset ?? 0, total) : 0;
  const start = Math.max(0, offset - rowsOffset);
  const pageLimit = parsedArgs.limit ?? (linePage ? defaultLineLimit : PAGE_SIZE);
  const candidate = paged ? rows.slice(start, start + pageLimit) : rows;
  return { offset, total, paged, candidate };
}

/**
 * @param {boolean} paged
 * @param {number} offset
 * @param {number} next
 * @param {number} shownCount
 * @param {number} total
 * @returns {string}
 */
export function formatPageBadge(paged, offset, next, shownCount, total) {
  if (!paged) {
    return '';
  }
  if (total === 0) {
    return ' [Empty]';
  }
  return shownCount > 0 ? ` [${offset + 1}-${next} of ${total}]` : ` [End of ${total}]`;
}

/**
 * @param {string} action
 * @param {Gr8rToolDetails} details
 * @param {unknown} err
 * @param {number | undefined} status
 * @param {boolean} outcomeUnknown
 * @returns {string}
 */
function errorHint(action, details, err, status, outcomeUnknown) {
  if (outcomeUnknown || details.count > 0 || (action === 'task_claim' && status === 409)) {
    if (action.startsWith('doc_')) {
      return 'Use gr8r with action "doc_view" to check the document.';
    }
    if (action === 'task_create' && details.keys.length === 0) {
      return 'Use gr8r with action "tasks" or "search" to check whether the task was created.';
    }
    return 'Use gr8r with action "task_view" to check the affected tasks.';
  }
  return requestHint(err, status);
}

/** @param {unknown} err @param {number | undefined} status */
function requestHint(err, status = 0) {
  if (status >= 200 && status < 300) {
    return 'Check that GR8R_URL points to your Gr8r server.';
  }
  if (status === 401 || status === 403) {
    return 'Check Gr8r access and credentials with gr8r config show.';
  }
  if (status === 404) {
    return 'Check the requested item with gr8r search.';
  }
  if (status === 409) {
    return 'Check the current state before retrying.';
  }
  if (status >= 500) {
    return 'The server could not handle the request. Try again later.';
  }
  if (err instanceof Error && err.name === 'TimeoutError') {
    return 'The request timed out. Check connectivity with gr8r status.';
  }
  if (errorCode(err) !== undefined || (err instanceof TypeError && errorCode(err.cause) !== undefined)) {
    return 'Check connectivity with gr8r status.';
  }
  return '';
}

/**
 * @param {string} action
 * @param {Gr8rToolDetails} details
 * @param {unknown} err
 * @param {AbortSignal | undefined} signal
 * @returns {Gr8rToolResult}
 */
export function buildErrorResult(action, details, err, signal) {
  const outcomeUnknown = isOutcomeUnknown(err);
  const status = errorStatus(err);

  let applied = 'No changes made.';
  if (details.count > 0) {
    applied = `${details.count} change(s) applied: ${short(details.keys.join(', '), 400)}.`;
  } else if (outcomeUnknown) {
    applied = 'No changes confirmed.';
  }
  const uncertain = outcomeUnknown ? ' The last write has an unknown outcome; inspect state before retrying.' : '';
  const hint = errorHint(action, details, err, status, outcomeUnknown);

  const problem = signal?.aborted === true ? 'Cancelled' : short(errorMessage(err), 500);
  const text = [`${action} failed: ${problem}`, applied + uncertain, hint].filter(Boolean).join('\n');
  // Codemode rejects failed calls only when there is no structured payload.
  return { isError: true, content: [{ type: 'text', text }], details };
}

/**
 * @param {string} value
 * @returns {number}
 */
function utf8ByteLength(value) {
  return utf8Encoder.encode(value).byteLength;
}

/**
 * @param {string} content
 * @returns {string[]}
 */
function splitLinesForCounting(content) {
  if (content.length === 0) {
    return [];
  }
  const split = content.split('\n');
  if (content.endsWith('\n')) {
    split.pop();
  }
  return split;
}

/**
 * @param {string} text
 * @param {number} maxLines
 * @param {number} maxBytes
 * @returns {{ content: string; truncated: boolean; outputLines: number }}
 */
export function truncateHeadPure(text, maxLines, maxBytes) {
  const totalBytes = utf8ByteLength(text);
  const allLines = splitLinesForCounting(text);
  if (allLines.length <= maxLines && totalBytes <= maxBytes) {
    return { content: text, truncated: false, outputLines: allLines.length };
  }
  const firstLine = allLines[0];
  if (firstLine === undefined || maxLines <= 0 || utf8ByteLength(firstLine) > maxBytes) {
    return { content: '', truncated: true, outputLines: 0 };
  }
  /** @type {string[]} */
  const out = [];
  let bytes = 0;
  for (let i = 0; i < allLines.length && i < maxLines; i++) {
    const line = allLines[i];
    if (line === undefined) {
      break;
    }
    const lineBytes = utf8ByteLength(line) + (i > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      break;
    }
    out.push(line);
    bytes += lineBytes;
  }
  return { content: out.join('\n'), truncated: true, outputLines: out.length };
}
