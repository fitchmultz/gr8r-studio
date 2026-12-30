import fs from 'node:fs';
import { displayValue, firstNonEmptyField, nonEmptyStr, num, str } from './json.js';
import { formatTaskStatus } from './task-format.js';

const segmenter = new Intl.Segmenter();

/** @typedef {import('./json.js').JsonRecord} JsonRecord */

/**
 * @param {string | undefined} inlineVal
 * @param {string | undefined} fileVal
 * @param {() => Promise<string>} readStdin
 * @returns {Promise<string | undefined>}
 */
export async function resolveTextArg(inlineVal, fileVal, readStdin) {
  if (inlineVal !== undefined && fileVal !== undefined) {
    throw new Error('Pass either inline text or file flag, not both');
  }
  if (fileVal !== undefined) {
    return fs.readFileSync(fileVal, 'utf8');
  }
  if (inlineVal === '-') {
    return await readStdin();
  }
  return inlineVal;
}

/**
 * @param {string | string[] | undefined} values
 * @returns {string[] | undefined}
 */
export function splitCsvList(values) {
  if (values === undefined) {
    return;
  }
  const arr = Array.isArray(values) ? values : [values];
  /** @type {string[]} */
  const out = [];
  for (const item of arr) {
    for (const part of item.split(',')) {
      const v = part.trim();
      if (v !== '') {
        out.push(v);
      }
    }
  }
  return out;
}

/**
 * @param {unknown} value
 * @param {number} width
 * @returns {string}
 */
export function pad(value, width) {
  const s = displayValue(value);
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

/**
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 */
export function clipText(value, max = 110) {
  const s = displayValue(value).replace(/\s+/g, ' ').trim();
  if (s.length <= max) {
    return s;
  }
  const end = segmenter.segment(s).containing(max - 1)?.index ?? 0;
  return `${s.slice(0, end)}…`;
}

/**
 * @template T
 * @param {T[]} rows
 * @param {ReadonlyArray<readonly [string, (row: T) => unknown]>} columns
 * @returns {string}
 */
export function formatTable(rows, columns) {
  if (rows.length === 0) {
    return '(none)';
  }
  const widths = columns.map(([header]) => header.length);
  const lines = rows.map(row =>
    columns.map(([, getter], i) => {
      const cell = clipText(getter(row), i === columns.length - 1 ? Infinity : 68);
      widths[i] = Math.max(widths[i] ?? 0, cell.length);
      return cell;
    }),
  );
  const header = columns.map(([name]) => name);
  return [header, ...lines].map(cells => cells.map((cell, i) => (i === columns.length - 1 ? cell : pad(cell, widths[i] ?? 0))).join('  ')).join('\n');
}

/** @param {JsonRecord[]} tasks */
export function formatTaskTable(tasks) {
  return formatTable(tasks, [
    ['KEY', t => str(t, 'key')],
    ['STATUS', formatTaskStatus],
    ['PRIO', t => str(t, 'priority')],
    [
      'ASSIGNEE',
      t => {
        const name = firstNonEmptyField(t, ['assigneeName'], '-');
        const claimedBy = nonEmptyStr(t, 'claimedBy');
        return claimedBy !== '' ? `${name} [${claimedBy}]` : name;
      },
    ],
    ['SUBS', t => (num(t, 'subtaskCount') > 0 ? `${num(t, 'subtaskDoneCount')}/${num(t, 'subtaskCount')}` : '-')],
    ['DUE', t => firstNonEmptyField(t, ['due'], '-')],
    ['TITLE', t => str(t, 'title')],
  ]);
}

/**
 * @param {string | undefined} raw
 * @returns {number | undefined}
 */
export function parseClaimTtl(raw) {
  if (raw === undefined) {
    return;
  }
  const match = /^(\d+)([mh])?$/i.exec(raw.trim());
  const ms = match ? Number(match[1]) * (match[2]?.toLowerCase() === 'h' ? 3600000 : 60000) : Number.NaN;
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    throw new Error(`Invalid --ttl "${raw}": use positive minutes (240 or 240m) or hours (4h)`);
  }
  return ms;
}
