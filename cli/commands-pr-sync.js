import fs from 'node:fs';
import { DEFAULT_TIMEOUT_MS } from './client-helpers.js';
import { resolveTextArg } from './format.js';
import { CliUsageError, PR_METADATA_FLAGS, setNonEmptyField, unexpectedOperand } from './help.js';
import { asRecord, bool, displayValue, isRecord, nonEmptyStr, num, optRec, optStr, parseJson, rec, recs, str } from './json.js';

/**
 * @import { Gr8rClient } from './client.js'
 * @typedef {import('./gr8r.js').CliContext} CliContext
 * @typedef {import('./help.js').CliOpts} CliOpts
 * @typedef {import('./json.js').JsonRecord} JsonRecord
 * @typedef {{ repo: string; number: number }} PullRequestRef
 */

/**
 * @param {string} raw
 * @returns {PullRequestRef}
 */
function parsePullRequestUrl(raw) {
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
 * @param {Response} response
 * @param {string} label
 * @returns {Promise<JsonRecord>}
 */
async function readPullRequestBody(response, label) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = await response.json();
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      throw err;
    }
    throw new Error(`GitHub returned invalid JSON for ${label}.`, { cause: err });
  }
  if (!isRecord(parsed)) {
    throw new Error(`GitHub returned an invalid pull request for ${label}: expected a JSON object.`);
  }
  return parsed;
}

/**
 * @param {PullRequestRef} ref
 * @param {string | undefined} token
 * @param {JsonRecord | undefined} task
 * @returns {Promise<JsonRecord>}
 */
async function fetchPullRequest({ repo, number }, token, task) {
  const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${number}`, {
    headers: {
      accept: 'application/vnd.github+json',
      ...(token !== undefined && token !== '' ? { authorization: `Bearer ${token}` } : {}),
    },
    redirect: 'error',
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) {
    const hint = [401, 403, 404].includes(res.status) ? ' Check repository access or set GITHUB_TOKEN for private pull requests.' : '';
    throw new Error(`GitHub could not load ${repo}#${number} (HTTP ${res.status}).${hint}`);
  }
  const j = await readPullRequestBody(res, `${repo}#${number}`);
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
    title: j['title'],
    url: j['html_url'],
    headRef,
    state: j['state'],
    merged: j['merged'],
    draft: j['draft'],
    createdAt: j['created_at'],
    updatedAt: j['updated_at'],
    mergedAt: mergedAt !== '' ? mergedAt : null,
    ...(mentionsTask ? { body: j['body'] } : {}),
  };
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @param {string[]} operands
 * @returns {Promise<unknown[]>}
 */
async function collectGitHubPrs(client, { opts, env, prUrls }, operands) {
  if (opts.task !== undefined && opts.task.trim() === '') {
    throw new Error('--task requires a task key or ID');
  }
  const urls = [...prUrls, ...operands];
  if (opts.task !== undefined && opts.task !== '' && urls.length > 0) {
    throw new Error('Use either --task or GitHub pull request URLs, not both');
  }
  /** @type {JsonRecord | undefined} */
  let task;
  let refs = urls.map(parsePullRequestUrl);
  if (opts.task !== undefined && opts.task !== '') {
    const fetched = asRecord(await client.request('GET', `/tasks/${encodeURIComponent(opts.task)}`));
    task = rec(fetched, 'task');
    refs = recs(task, 'prs').map(pr => ({ repo: str(pr, 'repo'), number: num(pr, 'number') }));
  }
  const githubToken = env['GITHUB_TOKEN'] === client.token || env['GITHUB_TOKEN'] === env['GR8R_TOKEN'] ? undefined : env['GITHUB_TOKEN'];
  /** @type {JsonRecord[]} */
  const pullRequests = [];
  const seen = new Set();
  for (const ref of refs) {
    const key = `${ref.repo.toLowerCase()}#${ref.number}`;
    if (!seen.has(key)) {
      pullRequests.push(await fetchPullRequest(ref, githubToken, task));
    }
    seen.add(key);
  }
  return pullRequests;
}

/**
 * @param {CliOpts} opts
 * @param {JsonRecord} item
 * @returns {void}
 */
function populateMetadataPrOptionalFields(opts, item) {
  if (opts.title !== undefined) {
    item['title'] = opts.title;
  }
  if (opts.head !== undefined) {
    item['headRef'] = opts.head;
  }
  if (opts['pr-url'] !== undefined) {
    item['url'] = opts['pr-url'];
  }
  if (opts['merged-at'] !== undefined) {
    item['mergedAt'] = opts['merged-at'];
  }
}

/**
 * @param {CliContext} ctx
 * @param {string[]} operands
 * @returns {Promise<unknown[]>}
 */
async function collectMetadataPrs({ opts, readStdin }, operands) {
  if (operands.length > 0) {
    unexpectedOperand('pr-sync', operands[0]);
  }
  if (opts.repo === undefined || opts.repo === '' || opts.pr === undefined || opts.pr === '') {
    throw new CliUsageError('Usage: gr8r pr-sync --repo owner/name --pr <number> [--title TEXT] [--state open|merged|closed]');
  }
  const number = Number(opts.pr);
  if (!/^\d+$/.test(opts.pr) || number <= 0 || !Number.isSafeInteger(number)) {
    throw new Error('--pr must be a positive integer');
  }
  /** @type {JsonRecord} */
  const item = { repo: opts.repo, number, merged: opts.merged, draft: opts.draft };
  setNonEmptyField(item, 'state', opts.state);
  populateMetadataPrOptionalFields(opts, item);
  if (opts.body !== undefined || opts['body-file'] !== undefined) {
    item['body'] = await resolveTextArg(opts.body, opts['body-file'], readStdin);
  }
  return [item];
}

/**
 * @param {unknown} value
 * @returns {unknown[] | undefined}
 */
function toUnknownList(value) {
  if (!Array.isArray(value)) {
    return;
  }
  return value.map((/** @type {unknown} */ item) => item);
}

/**
 * @param {CliContext} ctx
 * @param {string[]} operands
 * @returns {Promise<unknown[]>}
 */
async function collectFilePrs({ pos, opts, readStdin }, operands) {
  const max = opts.file !== undefined ? 0 : 1;
  if (operands.length > max) {
    unexpectedOperand('pr-sync', operands[max]);
  }
  const src = opts.file ?? pos[1];
  const raw = src === undefined || src === '-' ? await readStdin(src === undefined) : fs.readFileSync(src, 'utf8');
  if (raw.trim() === '') {
    throw new CliUsageError('Usage: gr8r pr-sync <json-file | -> or pipe JSON to stdin. Run: gr8r pr-sync --help');
  }
  const parsed = parseJson(raw);
  const directList = toUnknownList(parsed);
  if (directList) {
    return directList;
  }
  const nestedList = isRecord(parsed) ? toUnknownList(parsed['pullRequests']) : undefined;
  if (nestedList) {
    return nestedList;
  }
  return [parsed];
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handlePrSync(client, ctx) {
  const { pos, opts, stdout, outJson, prUrls } = ctx;
  const operands = pos.slice(1);
  const metadata = PR_METADATA_FLAGS.some(flag => opts[flag] !== undefined);
  const positionalUrls = operands.some(value => /^https?:\/\//i.test(value));
  const fetchFromGitHub = prUrls.length > 0 || opts.task !== undefined || positionalUrls;
  if (Number(fetchFromGitHub) + Number(metadata) + Number(opts.file !== undefined) > 1) {
    throw new Error('Use one PR source: GitHub URLs/--task, --repo with --pr, or --file');
  }
  /** @type {unknown[]} */
  let pullRequests;
  if (fetchFromGitHub) {
    pullRequests = await collectGitHubPrs(client, ctx, operands);
  } else if (metadata) {
    pullRequests = await collectMetadataPrs(ctx, operands);
  } else {
    pullRequests = await collectFilePrs(ctx, operands);
  }
  const raw = await client.request('POST', '/github/pull-requests', { pullRequests });
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const updated = recs(res, 'updated');
  if (!bool(res, 'changed') || updated.length === 0) {
    stdout(`No task changes [rev ${displayValue(res['rev'])}]`);
    return 0;
  }
  for (const t of updated) {
    stdout(`Synced ${str(t, 'key')} -> ${str(t, 'status')}: ${str(t, 'title')} [rev ${displayValue(res['rev'])}]`);
  }
  return 0;
}
