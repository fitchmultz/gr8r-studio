import { nullableOpt } from './client-helpers.js';
import { resolveTextArg } from './format.js';
import { CliUsageError } from './help.js';
import { asRecord, bool, displayValue, num, optStr, rec, recs, str } from './json.js';
import { formatComment } from './task-format.js';

/**
 * @import { Gr8rClient } from './client.js'
 * @typedef {import('./gr8r.js').CliContext} CliContext
 * @typedef {import('./help.js').CliOpts} CliOpts
 * @typedef {import('./json.js').JsonRecord} JsonRecord
 */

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
    if (marked.length > 0 && err instanceof Error) {
      err.message += ` (${marked.length} subtask(s) already marked done: ${marked.join(', ')})`;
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
      `Subtask ${str(subtask, 'id')} [${bool(subtask, 'done') ? 'x' : ' '}] on ${str(task, 'key')} (${num(task, 'subtaskDoneCount')}/${num(task, 'subtaskCount')}) [rev ${displayValue(item['rev'])}]`,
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
    throw new CliUsageError(`Usage: gr8r subtask ${sub} <task-ref> ${sub === 'done' ? '<targets...> (or --all)' : '<subtask-id>'}`);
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
    `Subtask ${str(subtask, 'id')} [${bool(subtask, 'done') ? 'x' : ' '}] on ${str(task, 'key')} (${num(task, 'subtaskDoneCount')}/${num(task, 'subtaskCount')}) [rev ${displayValue(res['rev'])}]`,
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
    return outJson({ rev: res['rev'], task: task['key'], subtasks });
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
    throw new CliUsageError('Usage: gr8r subtask add <task-ref> <title> [--note TEXT]');
  }
  /** @type {JsonRecord} */
  const body = { title };
  if (opts.note !== undefined) {
    body['note'] = opts.note === '-' ? await readStdin() : opts.note;
  }
  if (opts.due !== undefined) {
    body['due'] = nullableOpt(opts.due);
  }
  if (opts.assignee !== undefined) {
    body['assignee'] = nullableOpt(opts.assignee);
  }
  if (opts.done === true) {
    body['done'] = true;
  }
  const raw = await client.request('POST', `/tasks/${encodeURIComponent(taskRef)}/subtasks`, body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const subtask = rec(res, 'subtask');
  const task = rec(res, 'task');
  stdout(`Added subtask ${str(subtask, 'id')} on ${str(task, 'key')}: ${str(subtask, 'title')} [rev ${displayValue(res['rev'])}]`);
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
    stdout(`Promoted subtask ${subRef} to ${str(task, 'key')}: ${str(task, 'title')} [rev ${displayValue(res['rev'])}]`);
    return 0;
  }
  if (sub === 'remove') {
    const raw = await client.request('DELETE', `/tasks/${encodeURIComponent(taskRef)}/subtasks/${encodeURIComponent(subRef)}`);
    if (opts.json === true) {
      return outJson(raw);
    }
    const res = asRecord(raw);
    stdout(`Removed subtask ${displayValue(res['deleted'])} from ${str(rec(res, 'task'), 'key')} [rev ${displayValue(res['rev'])}]`);
    return 0;
  }
  throw new Error(`Unknown subtask subcommand: ${sub ?? ''}`);
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleSubtask(client, ctx) {
  const { pos } = ctx;
  const sub = pos[1];
  const taskRef = pos[2];
  if (taskRef === undefined || taskRef === '') {
    throw new CliUsageError('Usage: gr8r subtask <list|add|update|done|undone|promote|remove> <task-ref> ...');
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
    throw new CliUsageError(`Usage: gr8r subtask ${sub ?? ''} <task-ref> <subtask-id>`);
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
    stdout(formatComment(c));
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
    throw new CliUsageError('Usage: gr8r comment add <task-ref> <text> (or --body -)');
  }
  const raw = await client.request('POST', `/tasks/${encodeURIComponent(taskRef)}/comments`, {
    text,
    needsOwner: opts['needs-owner'] === true,
  });
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Posted comment ${str(rec(res, 'comment'), 'id')} on ${str(rec(res, 'task'), 'key')} [rev ${displayValue(res['rev'])}]`);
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
    throw new CliUsageError('Usage: gr8r comment update <task-ref> <comment-id> [text] [--needs-owner | --clear-needs-owner]');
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
  stdout(`Updated comment ${str(comment, 'id')} on ${str(comment, 'taskKey')} [rev ${displayValue(res['rev'])}]`);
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
    throw new CliUsageError('Usage: gr8r comment delete <task-ref> <comment-id>');
  }
  const raw = await client.request('DELETE', `/tasks/${encodeURIComponent(taskRef)}/comments/${encodeURIComponent(cid)}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Deleted comment ${displayValue(res['deleted'])} [rev ${displayValue(res['rev'])}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleComment(client, ctx) {
  const sub = ctx.pos[1];
  const taskRef = ctx.pos[2];
  if (taskRef === undefined || taskRef === '') {
    throw new CliUsageError('Usage: gr8r comment <list|add|update|delete> <task-ref> ...');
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
