import fs from 'node:fs';
import { nullableOpt, taskReceiptOptions } from './client.js';
import { parseIfRev, setNonEmptyField, setNonEmptyParam } from './commands-workspace.js';
import {
  fetchPullRequest,
  formatTable,
  formatTaskDetail,
  formatTaskStatus,
  parseClaimTtl,
  parsePullRequestUrl,
  resolveTextArg,
  splitCsvList,
  taskArchiveNote,
} from './format.js';
import { PR_METADATA_FLAGS, unexpectedOperand } from './help.js';
import {
  asRecord,
  bool,
  displayValue,
  errorMessage,
  firstNonEmptyField,
  isRecord,
  nonEmptyStr,
  num,
  optRec,
  optStr,
  parseJson,
  rec,
  recs,
  str,
} from './json.js';

/**
 * @typedef {import('./client.js').Gr8rClient} Gr8rClient
 * @typedef {import('./commands-workspace.js').CliContext} CliContext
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
async function handleTasks(client, { opts, stdout, outJson }) {
  const qs = buildTaskQueryParams(opts).toString();
  const raw = await client.request('GET', `/tasks${qs !== '' ? `?${qs}` : ''}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(
    formatTable(recs(res, 'tasks'), [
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
    ]),
  );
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
    throw new Error('Usage: gr8r task view <key-or-id> [<key-or-id> ...]');
  }
  const views = await client.taskViews(refs);
  if (opts.json === true) {
    if (views.length === 1) {
      return outJson(views[0]);
    }
    const last = asRecord(views.at(-1));
    return outJson({
      rev: last.rev,
      tasks: views.map(view => {
        const record = asRecord(view);
        return {
          ...rec(record, 'task'),
          subIssues: record.subIssues,
          comments: record.comments,
          activity: record.activity,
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
    body.parent = nullableOpt(opts.parent);
  }
  if (opts.priority !== undefined) {
    body.priority = opts.priority;
  }
  if (opts.assignee !== undefined) {
    body.assignee = nullableOpt(opts.assignee);
  }
  if (opts.due !== undefined) {
    body.due = nullableOpt(opts.due);
  }
  if (opts.start !== undefined) {
    body.start = nullableOpt(opts.start);
  }
  if (opts.estimate !== undefined) {
    body.estimate = nullableOpt(opts.estimate);
  }
  if (opts.recur !== undefined) {
    body.recur = nullableOpt(opts.recur);
  }
  if (opts['discovered-from'] !== undefined) {
    body.discoveredFrom = nullableOpt(opts['discovered-from']);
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
    body.labels = lbls;
  }
  const deps = uniqueCsvValues([opts.deps, ...(opts.dep ?? []), ...(opts['add-dep'] ?? [])]);
  if (deps) {
    body.deps = deps;
  }
  if (opts.subtask && opts.subtask.length > 0) {
    body.subtasks = opts.subtask;
  }
  if (opts.fav === true) {
    body.fav = true;
  }
  if (opts['needs-owner'] === true) {
    body.needsOwner = true;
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
    throw new Error('Usage: gr8r task create <title> -p <project> [flags]');
  }
  /** @type {JsonRecord} */
  const body = { title };
  populateTaskScalarFields(opts, body);
  populateTaskCreateListsAndFlags(opts, body);
  if (opts.desc !== undefined || opts['desc-file'] !== undefined) {
    body.desc = await resolveTextArg(opts.desc, opts['desc-file'], readStdin);
  }
  Object.assign(body, taskReceiptOptions(opts, client.sessionId, optStr(body, 'status')));
  const raw = await client.request('POST', '/tasks', body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const task = rec(res, 'task');
  stdout(`Created ${str(task, 'key')}: ${str(task, 'title')}${taskArchiveNote(task)} [rev ${displayValue(res.rev)}]`);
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
    body.parent = opts.parent;
  }
  const lbls = splitCsvList(opts.label ?? opts.labels);
  if (lbls && lbls.length > 0) {
    body.label = lbls.join(',');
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
    stdout(`No ready tasks available [rev ${displayValue(res.rev)}]`);
    return 0;
  }
  stdout(`Claimed ${str(task, 'key')} [${str(task, 'claimedBy')}] -> ${str(task, 'status')}: ${str(task, 'title')} [rev ${displayValue(res.rev)}]`);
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
    throw new Error('Usage: gr8r task claim <key-or-id> [--force] [--agent NAME]  (or --next [-p PROJECT])');
  }
  /** @type {JsonRecord} */
  const body = { ...claim, force: opts.force === true };
  setNonEmptyField(body, 'status', opts.status);
  if (opts.assignee !== undefined) {
    body.assignee = nullableOpt(opts.assignee);
  }
  const raw = await client.request('POST', `/tasks/${encodeURIComponent(ref)}/claim`, body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const task = rec(res, 'task');
  stdout(`Claimed ${str(task, 'key')} [${str(task, 'claimedBy')}] -> ${str(task, 'status')}: ${str(task, 'title')} [rev ${displayValue(res.rev)}]`);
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
    body.labels = opts.labels === 'none' || opts.labels === '' ? [] : splitCsvList(opts.labels);
  } else if (opts.label !== undefined) {
    body.labels = splitCsvList(opts.label);
  }
  if (opts['add-label']) {
    body.addLabels = splitCsvList(opts['add-label']);
  }
  if (opts['remove-label']) {
    body.removeLabels = splitCsvList(opts['remove-label']);
  }
  if (opts.deps !== undefined) {
    body.deps = opts.deps === 'none' || opts.deps === '' ? [] : splitCsvList(opts.deps);
  }
  const addDepValues = [...(opts.dep ?? []), ...(opts['add-dep'] ?? [])];
  if (addDepValues.length > 0) {
    body.addDeps = [...new Set(splitCsvList(addDepValues) ?? [])];
  }
  if (opts['remove-dep']) {
    body.removeDeps = splitCsvList(opts['remove-dep']);
  }
}

/**
 * @param {CliOpts} opts
 * @param {JsonRecord} body
 * @returns {void}
 */
function populateTaskMutateFlags(opts, body) {
  if (opts.title !== undefined) {
    body.title = opts.title;
  }
  if (opts.fav === true) {
    body.fav = true;
  } else if (opts['no-fav'] === true) {
    body.fav = false;
  }
  if (opts.archive === true) {
    body.archived = true;
  } else if (opts.restore === true) {
    body.archived = false;
  }
  if (opts['needs-owner'] === true) {
    body.needsOwner = true;
  }
  if (opts['if-rev'] !== undefined) {
    body.ifRev = parseIfRev(opts['if-rev']);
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
    body.status = nextStatus;
  }
  populateTaskScalarFields(opts, body);
  populateTaskMutateLists(opts, body);
  populateTaskMutateFlags(opts, body);
  if (opts.desc !== undefined || opts['desc-file'] !== undefined) {
    body.desc = await resolveTextArg(opts.desc, opts['desc-file'], readStdin);
  }
  if (opts['append-desc'] !== undefined) {
    body.appendDesc = opts['append-desc'] === '-' ? await readStdin() : opts['append-desc'];
  }
  Object.assign(body, taskReceiptOptions(opts, client.sessionId, optStr(body, 'status')));
  if (commentText !== undefined) {
    body.comment = commentText;
    body.needsOwner = opts['needs-owner'] === true;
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
  stdout(`Updated ${str(task, 'key')} -> ${formatTaskStatus(task)}: ${str(task, 'title')} [rev ${displayValue(res.rev)}]`);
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
    throw new Error(`Usage: gr8r task ${sub} <key-or-id> [flags]`);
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
    if (opts.json === true && results.length > 0) {
      outJson(refs.length === 1 ? results[0] : { rev: results.at(-1)?.rev, results });
    }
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
    throw new Error('Usage: gr8r task release <key-or-id> [--status todo]');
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
  stdout(`Released ${str(task, 'key')} -> ${str(task, 'status')}: ${str(task, 'title')} [rev ${displayValue(res.rev)}]`);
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
    throw new Error('Usage: gr8r task delete <key-or-id> --yes');
  }
  if (opts.yes !== true) {
    throw new Error('Pass --yes to permanently delete a task (or use --archive on task update).');
  }
  const raw = await client.request('DELETE', `/tasks/${encodeURIComponent(ref)}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Deleted ${str(res, 'key')} (${displayValue(res.deleted)}) [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleTask(client, ctx) {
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

/**
 * @param {string} sub
 * @param {CliOpts} opts
 * @param {() => Promise<string>} readStdin
 * @returns {Promise<import('./client.js').MarkSubtasksDoneOptions>}
 */
async function buildSubtaskPatchBody(sub, opts, readStdin) {
  /** @type {import('./client.js').MarkSubtasksDoneOptions} */
  const body = {};
  if (sub === 'done' || opts.done === true) {
    body.done = true;
  }
  if (sub === 'undone' || opts.undone === true) {
    body.done = false;
  }
  if (opts.title !== undefined) {
    body.title = opts.title;
  }
  if (opts.note !== undefined) {
    body.note = opts.note === '-' ? await readStdin() : opts.note;
  }
  if (opts.due !== undefined) {
    body.due = nullableOpt(opts.due);
  }
  if (opts.assignee !== undefined) {
    body.assignee = nullableOpt(opts.assignee);
  }
  return body;
}

/**
 * @param {Gr8rClient} client
 * @param {string} taskRef
 * @param {import('./client.js').MarkSubtasksDoneOptions} body
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleSubtaskDone(client, taskRef, body, { pos, opts, stdout, outJson }) {
  /** @type {string[]} */
  const marked = [];
  let res;
  try {
    res = await client.markSubtasksDone(taskRef, pos.slice(3), {
      ...body,
      all: opts.all === true,
      onMarked: item => {
        const id = optStr(rec(item, 'subtask'), 'id');
        if (id !== undefined) {
          marked.push(id);
        }
      },
    });
  } catch (err) {
    if (marked.length > 0) {
      throw new Error(`${errorMessage(err)} (${marked.length} subtask(s) already marked done: ${marked.join(', ')})`, { cause: err });
    }
    throw err;
  }
  if (opts.json === true) {
    return outJson(opts.all !== true && res.results.length === 1 ? res.results[0] : res);
  }
  for (const item of res.results) {
    const subtask = rec(item, 'subtask');
    const task = rec(item, 'task');
    stdout(
      `Subtask ${str(subtask, 'id')} [${bool(subtask, 'done') ? 'x' : ' '}] on ${str(task, 'key')} (${num(task, 'subtaskDoneCount')}/${num(task, 'subtaskCount')}) [rev ${displayValue(item.rev)}]`,
    );
  }
  if (res.results.length === 0) {
    stdout(`No incomplete subtasks on ${str(res.task, 'key')} [rev ${displayValue(res.rev)}]`);
  }
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {string} taskRef
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleSubtaskPatch(client, taskRef, ctx) {
  const { pos, opts, stdout, outJson, readStdin } = ctx;
  const sub = pos[1] ?? '';
  const subRef = pos[3];
  if ((subRef === undefined || subRef === '') && opts.all !== true) {
    throw new Error(`Usage: gr8r subtask ${sub} <task-ref> ${sub === 'done' ? '<targets...> (or --all)' : '<subtask-id>'}`);
  }
  if (opts.done === true && opts.undone === true) {
    throw new Error('Cannot combine --done and --undone');
  }
  const body = await buildSubtaskPatchBody(sub, opts, readStdin);
  if (sub === 'done') {
    return await handleSubtaskDone(client, taskRef, body, ctx);
  }
  const raw = await client.request('PATCH', `/tasks/${encodeURIComponent(taskRef)}/subtasks/${encodeURIComponent(subRef ?? '')}`, body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const subtask = rec(res, 'subtask');
  const task = rec(res, 'task');
  stdout(
    `Subtask ${str(subtask, 'id')} [${bool(subtask, 'done') ? 'x' : ' '}] on ${str(task, 'key')} (${num(task, 'subtaskDoneCount')}/${num(task, 'subtaskCount')}) [rev ${displayValue(res.rev)}]`,
  );
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {string} taskRef
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleSubtaskList(client, taskRef, { opts, stdout, outJson }) {
  const res = asRecord(await client.request('GET', `/tasks/${encodeURIComponent(taskRef)}`));
  const task = rec(res, 'task');
  const subtasks = recs(task, 'subtasks');
  if (opts.json === true) {
    return outJson({ rev: res.rev, task: task.key, subtasks });
  }
  stdout(`Subtasks for ${str(task, 'key')} (${num(task, 'subtaskDoneCount')}/${num(task, 'subtaskCount')})`);
  for (const [i, s] of subtasks.entries()) {
    stdout(`${i + 1}. [${bool(s, 'done') ? 'x' : ' '}] ${str(s, 'id')}  ${str(s, 'title')}`);
  }
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {string} taskRef
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleSubtaskAdd(client, taskRef, { pos, opts, stdout, outJson, readStdin }) {
  const title = opts.title ?? pos[3];
  if (title === undefined || title === '') {
    throw new Error('Usage: gr8r subtask add <task-ref> <title> [--note TEXT]');
  }
  /** @type {JsonRecord} */
  const body = { title };
  if (opts.note !== undefined) {
    body.note = opts.note === '-' ? await readStdin() : opts.note;
  }
  if (opts.due !== undefined) {
    body.due = nullableOpt(opts.due);
  }
  if (opts.assignee !== undefined) {
    body.assignee = nullableOpt(opts.assignee);
  }
  if (opts.done === true) {
    body.done = true;
  }
  const raw = await client.request('POST', `/tasks/${encodeURIComponent(taskRef)}/subtasks`, body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const subtask = rec(res, 'subtask');
  const task = rec(res, 'task');
  stdout(`Added subtask ${str(subtask, 'id')} on ${str(task, 'key')}: ${str(subtask, 'title')} [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {string} taskRef
 * @param {string} subRef
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleSubtaskPromoteOrRemove(client, taskRef, subRef, { pos, opts, stdout, outJson }) {
  const sub = pos[1];
  if (sub === 'promote') {
    const raw = await client.request('POST', `/tasks/${encodeURIComponent(taskRef)}/subtasks/${encodeURIComponent(subRef)}/promote`, {});
    if (opts.json === true) {
      return outJson(raw);
    }
    const res = asRecord(raw);
    const task = rec(res, 'task');
    stdout(`Promoted subtask ${subRef} to ${str(task, 'key')}: ${str(task, 'title')} [rev ${displayValue(res.rev)}]`);
    return 0;
  }
  if (sub === 'remove') {
    const raw = await client.request('DELETE', `/tasks/${encodeURIComponent(taskRef)}/subtasks/${encodeURIComponent(subRef)}`);
    if (opts.json === true) {
      return outJson(raw);
    }
    const res = asRecord(raw);
    stdout(`Removed subtask ${displayValue(res.deleted)} from ${str(rec(res, 'task'), 'key')} [rev ${displayValue(res.rev)}]`);
    return 0;
  }
  throw new Error(`Unknown subtask subcommand: ${sub ?? ''}`);
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleSubtask(client, ctx) {
  const { pos } = ctx;
  const sub = pos[1];
  const taskRef = pos[2];
  if (taskRef === undefined || taskRef === '') {
    throw new Error('Usage: gr8r subtask <list|add|update|done|undone|promote|remove> <task-ref> ...');
  }
  if (sub === 'list') {
    return await handleSubtaskList(client, taskRef, ctx);
  }
  if (sub === 'add') {
    return await handleSubtaskAdd(client, taskRef, ctx);
  }
  if (sub === 'update' || sub === 'done' || sub === 'undone') {
    return await handleSubtaskPatch(client, taskRef, ctx);
  }
  const subRef = pos[3];
  if (subRef === undefined || subRef === '') {
    throw new Error(`Usage: gr8r subtask ${sub ?? ''} <task-ref> <subtask-id>`);
  }
  return await handleSubtaskPromoteOrRemove(client, taskRef, subRef, ctx);
}

/**
 * @param {Gr8rClient} client
 * @param {string} taskRef
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleCommentList(client, taskRef, { opts, stdout, outJson }) {
  const raw = await client.request('GET', `/tasks/${encodeURIComponent(taskRef)}/comments`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const comments = recs(asRecord(raw), 'comments');
  if (comments.length === 0) {
    stdout('(no comments)');
    return 0;
  }
  for (const c of comments) {
    const author = firstNonEmptyField(c, ['byName', 'by']);
    stdout(`[${str(c, 'id')}] ${author} (${new Date(num(c, 'at')).toISOString()}): ${str(c, 'text')}`);
  }
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {string} taskRef
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleCommentAdd(client, taskRef, { pos, opts, stdout, outJson, readStdin }) {
  const text = await resolveTextArg(opts.body ?? pos[3], opts['body-file'], readStdin);
  if (text === undefined || text.trim() === '') {
    throw new Error('Usage: gr8r comment add <task-ref> <text> (or --body -)');
  }
  const raw = await client.request('POST', `/tasks/${encodeURIComponent(taskRef)}/comments`, {
    text,
    needsOwner: opts['needs-owner'] === true,
  });
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Posted comment ${str(rec(res, 'comment'), 'id')} on ${str(rec(res, 'task'), 'key')} [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {string} taskRef
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleCommentUpdate(client, taskRef, { pos, opts, stdout, outJson, readStdin }) {
  const cid = pos[3];
  if (cid === undefined || cid === '') {
    throw new Error('Usage: gr8r comment update <task-ref> <comment-id> [text] [--needs-owner | --clear-needs-owner]');
  }
  if (opts['needs-owner'] === true && opts['clear-needs-owner'] === true) {
    throw new Error('Cannot combine --needs-owner and --clear-needs-owner');
  }
  const text = await resolveTextArg(opts.body ?? pos[4], opts['body-file'], readStdin);
  const needsOwner = opts['clear-needs-owner'] === true ? false : opts['needs-owner'];
  if (text === undefined && needsOwner === undefined) {
    throw new Error('Provide replacement text or --needs-owner/--clear-needs-owner');
  }
  const raw = await client.request('PATCH', `/tasks/${encodeURIComponent(taskRef)}/comments/${encodeURIComponent(cid)}`, { text, needsOwner });
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const comment = rec(res, 'comment');
  stdout(`Updated comment ${str(comment, 'id')} on ${str(comment, 'taskKey')} [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {string} taskRef
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleCommentDelete(client, taskRef, { pos, opts, stdout, outJson }) {
  const cid = pos[3];
  if (cid === undefined || cid === '') {
    throw new Error('Usage: gr8r comment delete <task-ref> <comment-id>');
  }
  const raw = await client.request('DELETE', `/tasks/${encodeURIComponent(taskRef)}/comments/${encodeURIComponent(cid)}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Deleted comment ${displayValue(res.deleted)} [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleComment(client, ctx) {
  const sub = ctx.pos[1];
  const taskRef = ctx.pos[2];
  if (taskRef === undefined || taskRef === '') {
    throw new Error('Usage: gr8r comment <list|add|update|delete> <task-ref> ...');
  }
  if (sub === 'list') {
    return await handleCommentList(client, taskRef, ctx);
  }
  if (sub === 'add') {
    return await handleCommentAdd(client, taskRef, ctx);
  }
  if (sub === 'update') {
    return await handleCommentUpdate(client, taskRef, ctx);
  }
  if (sub === 'delete') {
    return await handleCommentDelete(client, taskRef, ctx);
  }
  throw new Error(`Unknown comment subcommand: ${sub ?? ''}`);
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
  const githubToken = env.GITHUB_TOKEN === client.token || env.GITHUB_TOKEN === env.GR8R_TOKEN ? undefined : env.GITHUB_TOKEN;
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
 * @returns {string}
 */
function resolveMetadataPrState(opts) {
  if (opts.merged === true) {
    return 'merged';
  }
  if (opts.state !== undefined && opts.state !== '') {
    return opts.state;
  }
  return 'open';
}

/**
 * @param {CliOpts} opts
 * @param {JsonRecord} item
 * @returns {void}
 */
function populateMetadataPrOptionalFields(opts, item) {
  if (opts.title !== undefined) {
    item.title = opts.title;
  }
  if (opts.head !== undefined) {
    item.headRef = opts.head;
  }
  if (opts['pr-url'] !== undefined) {
    item.url = opts['pr-url'];
  }
  if (opts['merged-at'] !== undefined) {
    item.mergedAt = opts['merged-at'];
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
    throw new Error('Usage: gr8r pr-sync --repo owner/name --pr <number> [--title TEXT] [--state open|merged|closed]');
  }
  const number = Number(opts.pr);
  if (!/^\d+$/.test(opts.pr) || number <= 0 || !Number.isSafeInteger(number)) {
    throw new Error('--pr must be a positive integer');
  }
  /** @type {JsonRecord} */
  const item = {
    repo: opts.repo,
    number,
    state: resolveMetadataPrState(opts),
    merged: opts.merged === true || opts.state === 'merged',
    draft: opts.draft === true,
  };
  populateMetadataPrOptionalFields(opts, item);
  if (opts.body !== undefined || opts['body-file'] !== undefined) {
    item.body = await resolveTextArg(opts.body, opts['body-file'], readStdin);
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
  const src = opts.file ?? pos[1] ?? '-';
  const raw = src === '-' ? await readStdin() : fs.readFileSync(src, 'utf8');
  if (raw.trim() === '') {
    throw new Error('Usage: gr8r pr-sync <json-file | ->  (or --repo owner/name --pr <n>)');
  }
  const parsed = parseJson(raw);
  const directList = toUnknownList(parsed);
  if (directList) {
    return directList;
  }
  const nestedList = isRecord(parsed) ? toUnknownList(parsed.pullRequests) : undefined;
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
async function handlePrSync(client, ctx) {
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
    stdout(`No task changes [rev ${displayValue(res.rev)}]`);
    return 0;
  }
  for (const t of updated) {
    stdout(`Synced ${str(t, 'key')} -> ${str(t, 'status')}: ${str(t, 'title')} [rev ${displayValue(res.rev)}]`);
  }
  return 0;
}

/**
 * @param {string} cmd
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number | undefined>}
 */
export async function dispatchTaskCommand(cmd, client, ctx) {
  switch (cmd) {
    case 'tasks':
      return await handleTasks(client, ctx);
    case 'task':
      return await handleTask(client, ctx);
    case 'subtask':
      return await handleSubtask(client, ctx);
    case 'comment':
      return await handleComment(client, ctx);
    case 'pr-sync':
      return await handlePrSync(client, ctx);
    default:
      return;
  }
}
