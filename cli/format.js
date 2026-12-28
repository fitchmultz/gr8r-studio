import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { asRecord, displayValue, firstNonEmptyField, nonEmptyStr, num, optRec, optStr, str } from './json.js';
import { formatTaskStatus } from './task-format.js';

const segmenter = new Intl.Segmenter();

export { formatTaskDetail, formatTaskStatus, projectArchiveNote, taskArchiveNote } from './task-format.js';

/**
 * @typedef {import('./json.js').JsonRecord} JsonRecord
 * @typedef {{ repo: string; number: number }} PullRequestRef
 */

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

/**
 * @param {string} name
 * @returns {string}
 */
export function downloadName(name) {
  // Check both separator styles, even when the CLI is running on Unix.
  if (name.trim() === '' || name === '.' || name === '..' || name.includes('\0') || path.win32.basename(name) !== name) {
    throw new Error('Unsafe remote filename. Specify a local destination with --output PATH.');
  }
  return name;
}

/**
 * Resolve the kernel-applied mode for a newly created file in the destination
 * directory without calling deprecated process.umask().
 * @param {string} dir
 * @returns {number}
 */
export function defaultDownloadMode(dir) {
  if (process.platform === 'win32') {
    return 0o666;
  }
  const probe = path.join(dir, `.gr8r-mode-${randomUUID()}`);
  const fd = fs.openSync(probe, 'wx', 0o666);
  try {
    return fs.fstatSync(fd).mode & 0o777;
  } finally {
    fs.closeSync(fd);
    fs.rmSync(probe, { force: true });
  }
}

/**
 * @param {string} raw
 * @returns {PullRequestRef}
 */
export function parsePullRequestUrl(raw) {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)(?:\/(?:files|commits|checks)\/?)?\/?(?:[?#].*)?$/i.exec(raw);
  const repo = match?.[1];
  const numStr = match?.[2];
  const number = numStr !== undefined ? Number(numStr) : Number.NaN;
  if (repo === undefined || !Number.isSafeInteger(number)) {
    throw new Error(`Expected a GitHub pull request URL, got "${raw}"`);
  }
  return { repo, number };
}

/**
 * @param {PullRequestRef} ref
 * @param {string | undefined} token
 * @param {JsonRecord | undefined} task
 * @returns {Promise<JsonRecord>}
 */
export async function fetchPullRequest({ repo, number }, token, task) {
  const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${number}`, {
    headers: {
      accept: 'application/vnd.github+json',
      ...(token !== undefined && token !== '' ? { authorization: `Bearer ${token}` } : {}),
    },
    redirect: 'error',
  });
  if (!res.ok) {
    const hint = [401, 403, 404].includes(res.status) ? ' Check repository access or set GITHUB_TOKEN for private pull requests.' : '';
    throw new Error(`GitHub could not load ${repo}#${number} (HTTP ${res.status}).${hint}`);
  }
  /** @type {unknown} */
  const raw = await res.json();
  const j = asRecord(raw);
  const head = optRec(j, 'head');
  const headRef = head ? optStr(head, 'ref') : undefined;
  const title = optStr(j, 'title');
  const body = optStr(j, 'body');
  const taskKey = task ? nonEmptyStr(task, 'key') : '';
  const mentionsTask =
    taskKey !== ''
      ? new RegExp(`(?<![A-Za-z0-9])${RegExp.escape(taskKey)}(?![A-Za-z0-9])`, 'i').test([title ?? '', headRef ?? '', body ?? ''].join('\n'))
      : true;
  const mergedAt = nonEmptyStr(j, 'merged_at');
  return {
    repo,
    number,
    title: j.title,
    url: j.html_url,
    headRef,
    state: j.state,
    merged: j.merged,
    draft: j.draft,
    createdAt: j.created_at,
    updatedAt: j.updated_at,
    mergedAt: mergedAt !== '' ? mergedAt : null,
    ...(mentionsTask ? { body: j.body } : {}),
  };
}
