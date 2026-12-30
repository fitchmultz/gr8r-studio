import { nullableOpt, taskReceiptOptions } from './client-helpers.js';
import { formatTaskTable, parseClaimTtl, resolveTextArg, splitCsvList } from './format.js';
import { CliUsageError, parseIfRev, setNonEmptyField, setNonEmptyParam } from './help.js';
import { asRecord, displayValue, optRec, optStr, rec, recs, str } from './json.js';
import { formatTaskDetail, formatTaskStatus, taskArchiveNote } from './task-format.js';

/**
 * @import { Gr8rClient } from './client.js'
 * @typedef {import('./gr8r.js').CliContext} CliContext
 * @typedef {import('./help.js').CliOpts} CliOpts
 * @typedef {import('./json.js').JsonRecord} JsonRecord
 */

/**
 * @param {CliOpts} opts
 * @returns {URLSearchParams}
 */
function buildTaskQueryParams(opts) {
  const params = new URLSearchParams();
  setNonEmptyParam(params, 'project', opts.project);
  if (opts.parent !== undefined) {
    params.set('parent', opts.parent);
  }
  setNonEmptyParam(params, 'status', opts.status);
  setNonEmptyParam(params, 'priority', opts.priority);
  setNonEmptyParam(params, 'assignee', opts.assignee);
  const lbls = splitCsvList(opts.label ?? opts.labels);
  if (lbls && lbls.length > 0) {
    params.set('label', lbls.join(','));
  }
  setNonEmptyParam(params, 'due', opts.due);
  setNonEmptyParam(params, 'q', opts.query);
  setNonEmptyParam(params, 'sort', opts.sort);
  setNonEmptyParam(params, 'dir', opts.dir);
  setNonEmptyParam(params, 'limit', opts.limit);
  if (opts.archived === true) {
    params.set('archived', 'true');
  }
  if (opts.ready === true) {
    params.set('ready', 'true');
  }
  if (opts.claimed !== undefined) {
    params.set('claimed', opts.claimed);
  }
  return params;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleTasks(client, { opts, stdout, outJson }) {
  const qs = buildTaskQueryParams(opts).toString();
  const raw = await client.request('GET', `/tasks${qs !== '' ? `?${qs}` : ''}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(formatTaskTable(recs(res, 'tasks')));
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleTaskView(client, { pos, opts, stdout, outJson }) {
  const refs = pos.slice(2);
  if (refs.length === 0) {
    throw new CliUsageError('Usage: gr8r task view <key-or-id> [<key-or-id> ...]');
  }
  const views = await client.taskViews(refs);
  if (opts.json === true) {
    if (views.length === 1) {
      return outJson(views[0]);
    }
    const last = asRecord(views.at(-1));
    return outJson({
      rev: last['rev'],
      tasks: views.map(view => {
        const record = asRecord(view);
        return {
          ...rec(record, 'task'),
          subIssues: record['subIssues'],
          comments: record['comments'],
          activity: record['activity'],
        };
      }),
    });
  }
  stdout(views.map(formatTaskDetail).join('\n\n'));
  return 0;
}

/**
 * @param {CliOpts} opts
 * @param {JsonRecord} body
 * @returns {void}
 */
function populateTaskScalarFields(opts, body) {
  setNonEmptyField(body, 'project', opts.project);
  if (opts.parent !== undefined) {
    body['parent'] = nullableOpt(opts.parent);
  }
  if (opts.priority !== undefined) {
    body['priority'] = opts.priority;
  }
  if (opts.assignee !== undefined) {
    body['assignee'] = nullableOpt(opts.assignee);
  }
  if (opts.due !== undefined) {
    body['due'] = nullableOpt(opts.due);
  }
  if (opts.start !== undefined) {
    body['start'] = nullableOpt(opts.start);
  }
  if (opts.estimate !== undefined) {
    body['estimate'] = nullableOpt(opts.estimate);
  }
  if (opts.recur !== undefined) {
    body['recur'] = nullableOpt(opts.recur);
  }
  if (opts['discovered-from'] !== undefined) {
    body['discoveredFrom'] = nullableOpt(opts['discovered-from']);
  }
}

/**
 * @param {Array<string | undefined>} rawItems
 * @returns {string[] | undefined}
 */
function uniqueCsvValues(rawItems) {
  const filtered = rawItems.filter(v => v !== undefined);
  if (filtered.length === 0) {
    return;
  }
  const values = [...new Set(splitCsvList(filtered) ?? [])];
  return values.length > 0 ? values : undefined;
}

/**
 * @param {CliOpts} opts
 * @param {JsonRecord} body
 * @returns {void}
 */
function populateTaskCreateListsAndFlags(opts, body) {
  setNonEmptyField(body, 'status', opts.status);
  const lbls = uniqueCsvValues([opts.labels, ...(opts.label ?? []), ...(opts['add-label'] ?? [])]);
  if (lbls) {
    body['labels'] = lbls;
  }
  const deps = uniqueCsvValues([opts.deps, ...(opts.dep ?? []), ...(opts['add-dep'] ?? [])]);
  if (deps) {
    body['deps'] = deps;
  }
  if (opts.subtask && opts.subtask.length > 0) {
    body['subtasks'] = opts.subtask;
  }
  if (opts.fav === true) {
    body['fav'] = true;
  }
  if (opts['needs-owner'] === true) {
    body['needsOwner'] = true;
  }
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleTaskCreate(client, { pos, opts, stdout, outJson, readStdin }) {
  const title = opts.title ?? pos[2];
  if (title === undefined || title === '') {
    throw new CliUsageError('Usage: gr8r task create <title> [-p <project>] [flags]');
  }
  /** @type {JsonRecord} */
  const body = { title };
  populateTaskScalarFields(opts, body);
  populateTaskCreateListsAndFlags(opts, body);
  if (opts.desc !== undefined || opts['desc-file'] !== undefined) {
    body['desc'] = await resolveTextArg(opts.desc, opts['desc-file'], readStdin);
  }
  Object.assign(body, taskReceiptOptions(opts, client.sessionId, optStr(body, 'status')));
  const raw = await client.request('POST', '/tasks', body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const task = rec(res, 'task');
  stdout(`Created ${str(task, 'key')}: ${str(task, 'title')}${taskArchiveNote(task)} [rev ${displayValue(res['rev'])}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {JsonRecord} claim
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleTaskClaimNext(client, claim, { opts, stdout, outJson }) {
  /** @type {JsonRecord} */
  const body = { ...claim };
  setNonEmptyField(body, 'project', opts.project);
  if (opts.parent !== undefined) {
    body['parent'] = opts.parent;
  }
  const lbls = splitCsvList(opts.label ?? opts.labels);
  if (lbls && lbls.length > 0) {
    body['label'] = lbls.join(',');
  }
  setNonEmptyField(body, 'priority', opts.priority);
  setNonEmptyField(body, 'assignee', opts.assignee);
  setNonEmptyField(body, 'claimStatus', opts.status);
  const raw = await client.request('POST', '/tasks/claim-next', body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const task = optRec(res, 'task');
  if (!task) {
    stdout(`No ready tasks available [rev ${displayValue(res['rev'])}]`);
    return 0;
  }
  stdout(`Claimed ${str(task, 'key')} [${str(task, 'claimedBy')}] -> ${str(task, 'status')}: ${str(task, 'title')} [rev ${displayValue(res['rev'])}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleTaskClaim(client, ctx) {
  const { pos, opts, stdout, outJson } = ctx;
  if (client.agent === null || client.agent === '') {
    throw new Error('Agent identifier required: pass --agent <name> or set GR8R_AGENT (auto-detected inside Pi sessions).');
  }
  /** @type {JsonRecord} */
  const claim = { agent: client.agent, ttlMs: parseClaimTtl(opts.ttl), sessionId: client.sessionId };
  if (opts.next === true) {
    return await handleTaskClaimNext(client, claim, ctx);
  }
  const ref = pos[2];
  if (ref === undefined || ref === '') {
    throw new CliUsageError('Usage: gr8r task claim <key-or-id> [--force] [--agent NAME]  (or --next [-p PROJECT])');
  }
  /** @type {JsonRecord} */
  const body = { ...claim, force: opts.force === true };
  setNonEmptyField(body, 'status', opts.status);
  if (opts.assignee !== undefined) {
    body['assignee'] = nullableOpt(opts.assignee);
  }
  const raw = await client.request('POST', `/tasks/${encodeURIComponent(ref)}/claim`, body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const task = rec(res, 'task');
  stdout(`Claimed ${str(task, 'key')} [${str(task, 'claimedBy')}] -> ${str(task, 'status')}: ${str(task, 'title')} [rev ${displayValue(res['rev'])}]`);
  return 0;
}

/**
 * @param {string} sub
 * @param {CliOpts} opts
 * @returns {string | undefined}
 */
function resolveMutateStatus(sub, opts) {
  if (sub === 'start') {
    return 'progress';
  }
  if (sub === 'done') {
    return 'done';
  }
  if (sub === 'cancel') {
    return 'canceled';
  }
  if (sub === 'reopen') {
    return opts.status !== undefined && opts.status !== '' ? opts.status : 'todo';
  }
  return opts.status;
}

/**
 * @param {CliOpts} opts
 * @param {JsonRecord} body
 * @returns {void}
 */
function populateTaskMutateLists(opts, body) {
  if (opts.labels !== undefined) {
    body['labels'] = opts.labels === 'none' || opts.labels === '' ? [] : splitCsvList(opts.labels);
  } else if (opts.label !== undefined) {
    body['labels'] = splitCsvList(opts.label);
  }
  if (opts['add-label']) {
    body['addLabels'] = splitCsvList(opts['add-label']);
  }
  if (opts['remove-label']) {
    body['removeLabels'] = splitCsvList(opts['remove-label']);
  }
  if (opts.deps !== undefined) {
    body['deps'] = opts.deps === 'none' || opts.deps === '' ? [] : splitCsvList(opts.deps);
  }
  const addDepValues = [...(opts.dep ?? []), ...(opts['add-dep'] ?? [])];
  if (addDepValues.length > 0) {
    body['addDeps'] = [...new Set(splitCsvList(addDepValues) ?? [])];
  }
  if (opts['remove-dep']) {
    body['removeDeps'] = splitCsvList(opts['remove-dep']);
  }
}

/**
 * @param {CliOpts} opts
 * @param {JsonRecord} body
 * @returns {void}
 */
function populateTaskMutateFlags(opts, body) {
  if (opts.title !== undefined) {
    body['title'] = opts.title;
  }
  if (opts.fav === true) {
    body['fav'] = true;
  } else if (opts['no-fav'] === true) {
    body['fav'] = false;
  }
  if (opts.archive === true) {
    body['archived'] = true;
  } else if (opts.restore === true) {
    body['archived'] = false;
  }
  if (opts['needs-owner'] === true) {
    body['needsOwner'] = true;
  }
  if (opts['if-rev'] !== undefined) {
    body['ifRev'] = parseIfRev(opts['if-rev']);
  }
}

/**
 * @param {string} sub
 * @param {CliOpts} opts
 * @param {Gr8rClient} client
 * @param {() => Promise<string>} readStdin
 * @returns {Promise<JsonRecord>}
 */
async function buildTaskMutateBody(sub, opts, client, readStdin) {
  const commentText = (await resolveTextArg(opts.comment, undefined, readStdin))?.trim();
  if (commentText !== undefined && commentText === '') {
    throw new Error('--comment cannot be empty');
  }
  /** @type {JsonRecord} */
  const body = {};
  const nextStatus = resolveMutateStatus(sub, opts);
  if (nextStatus !== undefined) {
    body['status'] = nextStatus;
  }
  populateTaskScalarFields(opts, body);
  populateTaskMutateLists(opts, body);
  populateTaskMutateFlags(opts, body);
  if (opts.desc !== undefined || opts['desc-file'] !== undefined) {
    body['desc'] = await resolveTextArg(opts.desc, opts['desc-file'], readStdin);
  }
  if (opts['append-desc'] !== undefined) {
    body['appendDesc'] = opts['append-desc'] === '-' ? await readStdin() : opts['append-desc'];
  }
  Object.assign(body, taskReceiptOptions(opts, client.sessionId, optStr(body, 'status')));
  if (commentText !== undefined) {
    body['comment'] = commentText;
    body['needsOwner'] = opts['needs-owner'] === true;
  }
  return body;
}

/**
 * @param {JsonRecord} res
 * @param {(line: string) => void} stdout
 * @returns {void}
 */
function printTaskMutateResult(res, stdout) {
  const task = rec(res, 'task');
  stdout(`Updated ${str(task, 'key')} -> ${formatTaskStatus(task)}: ${str(task, 'title')} [rev ${displayValue(res['rev'])}]`);
  const spawned = optRec(res, 'spawned');
  if (spawned) {
    stdout(`Spawned next occurrence ${str(spawned, 'key')} (due ${str(spawned, 'due')})`);
  }
  for (const t of recs(res, 'unblocked')) {
    stdout(`Unblocked: ${str(t, 'key')} (${str(t, 'title')})`);
  }
}

/**
 * @param {CliOpts} opts
 * @returns {void}
 */
function assertCompatibleMutateFlags(opts) {
  if (opts.fav === true && opts['no-fav'] === true) {
    throw new Error('Cannot combine --fav and --no-fav');
  }
  if (opts.archive === true && opts.restore === true) {
    throw new Error('Cannot combine --archive and --restore');
  }
  if ((opts.desc !== undefined || opts['desc-file'] !== undefined) && opts['append-desc'] !== undefined) {
    throw new Error('Cannot combine --desc/--desc-file with --append-desc');
  }
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleTaskMutate(client, { pos, opts, stdout, outJson, readStdin }) {
  const sub = pos[1] ?? '';
  const refs = pos.slice(2);
  if (refs.length === 0) {
    throw new CliUsageError(`Usage: gr8r task ${sub} <key-or-id> [flags]`);
  }
  assertCompatibleMutateFlags(opts);
  const body = await buildTaskMutateBody(sub, opts, client, readStdin);
  /** @type {JsonRecord[]} */
  const results = [];
  try {
    for await (const res of client.patchTasks(refs, body)) {
      results.push(res);
      if (opts.json !== true) {
        printTaskMutateResult(res, stdout);
      }
    }
  } finally {
    // A batch error deliberately exposes the committed prefix for recovery.
    if (opts.json === true && refs.length > 1 && results.length > 0) {
      outJson({ rev: results.at(-1)?.['rev'], results });
    }
  }
  if (opts.json === true && refs.length === 1) {
    return outJson(results[0]);
  }
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleTaskRelease(client, { pos, opts, stdout, outJson }) {
  const ref = pos[2];
  if (ref === undefined || ref === '') {
    throw new CliUsageError('Usage: gr8r task release <key-or-id> [--status todo]');
  }
  /** @type {JsonRecord} */
  const body = {};
  setNonEmptyField(body, 'status', opts.status);
  const raw = await client.request('POST', `/tasks/${encodeURIComponent(ref)}/release`, body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const task = rec(res, 'task');
  stdout(`Released ${str(task, 'key')} -> ${str(task, 'status')}: ${str(task, 'title')} [rev ${displayValue(res['rev'])}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleTaskDelete(client, { pos, opts, stdout, outJson }) {
  const ref = pos[2];
  if (ref === undefined || ref === '') {
    throw new CliUsageError('Usage: gr8r task delete <key-or-id> --yes');
  }
  if (opts.yes !== true) {
    throw new CliUsageError('Pass --yes to permanently delete a task (or use --archive on task update).');
  }
  const raw = await client.request('DELETE', `/tasks/${encodeURIComponent(ref)}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Deleted ${str(res, 'key')} (${displayValue(res['deleted'])}) [rev ${displayValue(res['rev'])}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleTask(client, ctx) {
  const sub = ctx.pos[1];
  if (sub === 'view') {
    return await handleTaskView(client, ctx);
  }
  if (sub === 'create') {
    return await handleTaskCreate(client, ctx);
  }
  if (sub === 'claim') {
    return await handleTaskClaim(client, ctx);
  }
  if (sub === 'release') {
    return await handleTaskRelease(client, ctx);
  }
  if (sub === 'update' || sub === 'start' || sub === 'done' || sub === 'cancel' || sub === 'reopen') {
    return await handleTaskMutate(client, ctx);
  }
  if (sub === 'delete') {
    return await handleTaskDelete(client, ctx);
  }
  throw new Error(`Unknown task subcommand: ${sub ?? ''}`);
}
