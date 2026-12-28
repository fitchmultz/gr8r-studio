import { strList } from '../cli/json.js';

/**
 * @import { JsonRecord } from '../cli/json.js'
 * @typedef {{ title: string; done?: boolean | undefined }} PreviewSubtask
 * @typedef {{ subtasks?: PreviewSubtask[] | undefined }} PreviewTask
 */

export const PREVIEW_LENGTH = 160;
export const keyPattern = /^[A-Z0-9]+-\d+$/;
export const TASK_BODY_FIELDS = /** @type {const} */ ([
  'title',
  'project',
  'status',
  'priority',
  'assignee',
  'parent',
  'due',
  'labels',
  'deps',
  'discoveredFrom',
  'needsOwner',
]);

/** @param {JsonRecord} record */
export function keysOf(record) {
  return [
    ...new Set(
      strList(record, 'keys')
        .map(key => key.trim())
        .filter(key => key !== ''),
    ),
  ];
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function toText(value) {
  if (typeof value === 'string') {
    return value;
  }
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || typeof value === 'symbol') {
    return String(value);
  }
  if (value instanceof Error) {
    return value.toString();
  }
  if (typeof value === 'function') {
    return value.toString();
  }
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export const singleLine = value => toText(value).replace(/\s+/g, ' ').trim();

/**
 * In Unicode mode this removes only unpaired halves at a cut, not intact pairs.
 * @param {string} text
 * @param {number} length
 * @returns {string}
 */
export const clip = (text, length) => (text.length > length ? `${text.slice(0, length - 1)}…` : text).replace(/\p{Surrogate}/gu, '');

/**
 * @param {unknown} value
 * @param {number} [length]
 * @returns {string}
 */
export const short = (value, length = PREVIEW_LENGTH) => clip(singleLine(value), length);

/**
 * Use the same 1-based position as subtask_done, even when titles repeat or are clipped.
 * @param {PreviewTask} task
 * @returns {string}
 */
export function uncheckedPreview(task) {
  const subtasks = task.subtasks;
  if (!subtasks) {
    return '';
  }
  const index = subtasks.findIndex(s => s.done !== true);
  if (index < 0) {
    return '';
  }
  const item = subtasks[index];
  return item ? ` · unchecked #${index + 1}: ${short(item.title, 80)}` : '';
}
