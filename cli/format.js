import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { asRecord, bool, displayValue, nonEmptyStr, num, optNum, optRec, optStr, rec, recs, str, strList } from './json.js';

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
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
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
  const widths = columns.map(([header, getter]) => Math.min(68, Math.max(header.length, ...rows.map(r => displayValue(getter(r)).length))));
  const head = columns.map(([h], i) => (i === columns.length - 1 ? h : pad(h, widths[i] ?? 0))).join('  ');
  const lines = rows.map(r =>
    columns
      .map(([, getter], i) => {
        const raw = displayValue(getter(r));
        const clipped = raw.length > 68 && i < columns.length - 1 ? `${raw.slice(0, 67)}…` : raw;
        return i === columns.length - 1 ? clipped : pad(clipped, widths[i] ?? 0);
      })
      .join('  '),
  );
  return [head, ...lines].join('\n');
}

/**
 * @param {{ archived?: unknown }} project
 * @returns {string}
 */
export const projectArchiveNote = project => (project.archived === true ? ' (archived)' : '');

/**
 * @param {{ archived?: unknown; projectArchived?: unknown }} task
 * @returns {string}
 */
export const taskArchiveNote = task => `${task.archived === true ? ' (task archived)' : ''}${task.projectArchived === true ? ' (project archived)' : ''}`;

/**
 * @param {JsonRecord} task
 * @returns {string}
 */
export const formatTaskStatus = task => str(task, 'status') + taskArchiveNote(task);

/**
 * @param {JsonRecord} t
 * @param {unknown} rev
 * @returns {string[]}
 */
function formatTaskHeaderLines(t, rev) {
  const projectLabel = nonEmptyStr(t, 'projectKey') !== '' ? nonEmptyStr(t, 'projectKey') : str(t, 'project');
  const assignee = nonEmptyStr(t, 'assigneeName') !== '' ? nonEmptyStr(t, 'assigneeName') : 'Unassigned';
  const due = nonEmptyStr(t, 'due');
  const start = nonEmptyStr(t, 'start');
  const estimate = nonEmptyStr(t, 'estimate');
  const claimedBy = nonEmptyStr(t, 'claimedBy');
  const claimedAt = optNum(t, 'claimedAt');
  const parentKey = nonEmptyStr(t, 'parentKey');
  const parentTitle = nonEmptyStr(t, 'parentTitle');
  const discoveredFromKey = nonEmptyStr(t, 'discoveredFromKey');

  const lines = [
    `${str(t, 'key')}  ${str(t, 'title')}`,
    `Status: ${formatTaskStatus(t)} | Priority: ${str(t, 'priority')} | Project: ${projectLabel} (${str(t, 'projectName')}) | Rev: ${displayValue(rev)}`,
    `Assignee: ${assignee}${due !== '' ? ` | Due: ${due}` : ''}${start !== '' ? ` | Start: ${start}` : ''}${estimate !== '' ? ` | Est: ${estimate}` : ''}`,
  ];
  if (claimedBy !== '') {
    lines.push(`Claimed by: ${claimedBy}${claimedAt !== undefined && claimedAt !== 0 ? ` (${new Date(claimedAt).toISOString()})` : ''}`);
  }
  if (parentKey !== '') {
    lines.push(`Parent: ${parentKey}${parentTitle !== '' ? ` (${parentTitle})` : ''}`);
  }
  if (discoveredFromKey !== '') {
    lines.push(`Discovered from: ${discoveredFromKey}`);
  }
  return lines;
}

/**
 * @param {JsonRecord} t
 * @returns {string[]}
 */
function formatTaskRelationsLines(t) {
  /** @type {string[]} */
  const lines = [];
  const spawnedTasks = recs(t, 'spawnedTasks');
  if (spawnedTasks.length > 0) {
    lines.push(`Spawned follow-ups: ${spawnedTasks.map(other => str(other, 'key')).join(', ')}`);
  }
  const receipt = optRec(t, 'receipt');
  if (receipt) {
    const entries = ['summary', 'commit', 'pr', 'verified', 'agent'].filter(key => nonEmptyStr(receipt, key) !== '');
    if (entries.length > 0) {
      lines.push('Receipt:', ...entries.map(key => `  ${key}: ${str(receipt, key)}`));
    }
  }
  const labels = strList(t, 'labels');
  if (labels.length > 0) {
    lines.push(`Labels: ${labels.join(', ')}`);
  }
  const depKeys = strList(t, 'depKeys');
  if (depKeys.length > 0) {
    const openDepKeys = strList(t, 'openDepKeys');
    const openSuffix = openDepKeys.length > 0 ? ` (open: ${openDepKeys.join(', ')})` : ' (all resolved)';
    lines.push(`Blocked by: ${depKeys.join(', ')}${openSuffix}`);
  }
  const blocksKeys = strList(t, 'blocksKeys');
  if (blocksKeys.length > 0) {
    lines.push(`Blocks: ${blocksKeys.join(', ')}`);
  }
  return lines;
}

/**
 * @param {JsonRecord} t
 * @returns {string[]}
 */
function formatTaskMediaLines(t) {
  /** @type {string[]} */
  const lines = [];
  const prs = recs(t, 'prs');
  if (prs.length > 0) {
    lines.push('Pull requests:');
    for (const pr of prs) {
      const prState = str(pr, 'state');
      const stateTag = prState === 'open' && bool(pr, 'draft') ? 'draft' : prState;
      const line = `  [${stateTag}] ${str(pr, 'repo')}#${displayValue(pr.number)}  ${str(pr, 'title')}  ${str(pr, 'url')}`;
      lines.push(line.replace(/\s{2,}/g, '  '));
    }
  }
  const attachments = recs(t, 'attachments');
  if (attachments.length > 0) {
    const formatted = attachments.map(a => {
      const id = nonEmptyStr(a, 'id');
      const blobId = nonEmptyStr(a, 'blobId');
      return `${id !== '' ? `[${id}] ` : ''}${str(a, 'name')} (${str(a, 'size')}${blobId !== '' ? ', persisted' : ''})`;
    });
    lines.push(`Attachments (${attachments.length}): ${formatted.join(', ')}`);
  }
  const descMarkdown = nonEmptyStr(t, 'descMarkdown');
  if (descMarkdown !== '') {
    lines.push('', '--- Description ---', descMarkdown);
  }
  return lines;
}

/**
 * @param {JsonRecord} t
 * @param {JsonRecord[]} subIssues
 * @returns {string[]}
 */
function formatSubIssuesLines(t, subIssues) {
  if (subIssues.length === 0) {
    return [];
  }
  const doneCount = optNum(t, 'childDoneCount') ?? 0;
  const totalCount = optNum(t, 'childCount') ?? subIssues.length;
  const lines = ['', `--- Sub-issues (${doneCount}/${totalCount}) ---`];
  for (const c of subIssues) {
    const assigneeName = nonEmptyStr(c, 'assigneeName');
    lines.push(`- [${str(c, 'status')}] ${str(c, 'key')}  ${str(c, 'title')}${assigneeName !== '' ? ` (@${assigneeName})` : ''}`);
  }
  return lines;
}

/**
 * @param {JsonRecord} t
 * @returns {string[]}
 */
function formatSubtasksLines(t) {
  const subtasks = recs(t, 'subtasks');
  if (subtasks.length === 0) {
    return [];
  }
  const lines = ['', `--- Subtasks (${num(t, 'subtaskDoneCount')}/${num(t, 'subtaskCount')}) ---`];
  for (const s of subtasks) {
    const due = nonEmptyStr(s, 'due');
    const note = nonEmptyStr(s, 'note');
    lines.push(`- [${bool(s, 'done') ? 'x' : ' '}] ${str(s, 'id')}  ${str(s, 'title')}${due !== '' ? ` (due ${due})` : ''}`);
    if (note !== '') {
      lines.push(`    note: ${note}`);
    }
  }
  return lines;
}

/**
 * @param {JsonRecord[]} comments
 * @returns {string[]}
 */
function formatCommentsLines(comments) {
  if (comments.length === 0) {
    return [];
  }
  const lines = ['', `--- Comments (${comments.length}) ---`];
  for (const c of comments) {
    const byName = nonEmptyStr(c, 'byName');
    const author = byName !== '' ? byName : str(c, 'by');
    const agent = nonEmptyStr(c, 'agent');
    const who = `${author}${agent !== '' ? ` [${agent}]` : ''}`;
    const ownerTag = bool(c, 'needsOwner') ? ' [NEEDS OWNER]' : '';
    lines.push(`[${str(c, 'id')}] ${who}${ownerTag} (${new Date(num(c, 'at')).toISOString()}): ${str(c, 'text')}`);
  }
  return lines;
}

/**
 * @param {JsonRecord} t
 * @param {JsonRecord[]} subIssues
 * @param {JsonRecord[]} comments
 * @returns {string[]}
 */
function formatTaskChildrenLines(t, subIssues, comments) {
  return [...formatSubIssuesLines(t, subIssues), ...formatSubtasksLines(t), ...formatCommentsLines(comments)];
}

/**
 * @param {unknown} payload
 * @returns {string}
 */
export function formatTaskDetail(payload) {
  const data = asRecord(payload);
  const t = rec(data, 'task');
  const subIssues = recs(data, 'subIssues');
  const comments = recs(data, 'comments');
  return [
    ...formatTaskHeaderLines(t, data.rev),
    ...formatTaskRelationsLines(t),
    ...formatTaskMediaLines(t),
    ...formatTaskChildrenLines(t, subIssues, comments),
  ].join('\n');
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
