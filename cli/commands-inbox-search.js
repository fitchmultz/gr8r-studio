import { readAllInboxPages } from '../src/core/inbox-pages.js';
import { clipText, formatTable } from './format.js';
import { CliUsageError, setNonEmptyField, setNonEmptyParam } from './help.js';
import { asRecord, bool, displayValue, firstNonEmptyField, nonEmptyStr, num, optNum, rec, recs, str } from './json.js';
import { taskArchiveNote } from './task-format.js';

/**
 * @import { Gr8rClient } from './client.js'
 * @typedef {import('./gr8r.js').CliContext} CliContext
 * @typedef {import('./json.js').JsonRecord} JsonRecord
 */

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleInboxRead(client, { pos, opts, stdout, outJson }) {
  if (opts.all === true) {
    /** @type {JsonRecord} */
    const body = {};
    setNonEmptyField(body, 'project', opts.project);
    setNonEmptyField(body, 'task', opts.task);
    setNonEmptyField(body, 'type', opts.type);
    const raw = await client.request('POST', '/inbox/read-all', body);
    if (opts.json === true) {
      return outJson(raw);
    }
    const res = asRecord(raw);
    stdout(`Marked ${num(res, 'marked')} notification(s) read (${num(res, 'unreadCount')} unread remaining) [rev ${displayValue(res['rev'])}]`);
    return 0;
  }
  const nid = pos[2];
  if (nid === undefined || nid === '') {
    throw new CliUsageError('Usage: gr8r inbox read <notif-id | --all>');
  }
  const raw = await client.request('PATCH', `/inbox/${encodeURIComponent(nid)}`, { read: true });
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Marked ${str(rec(res, 'notification'), 'id')} read (${num(res, 'unreadCount')} unread remaining) [rev ${displayValue(res['rev'])}]`);
  return 0;
}

/**
 * @param {JsonRecord} n
 * @returns {string}
 */
function formatInboxFrom(n) {
  const who = firstNonEmptyField(n, ['byName', 'by'], '-');
  const agent = nonEmptyStr(n, 'agent');
  return agent !== '' ? `${who} [${agent}]` : who;
}

/**
 * @param {JsonRecord} n
 * @returns {string}
 */
function formatInboxSummary(n) {
  const snippet = str(n, 'snippet').replace(/\s+/g, ' ').trim();
  const text = str(n, 'text');
  const raw = snippet !== '' ? `${text} — ${snippet}` : text;
  return clipText(raw, 110);
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleInboxList(client, { opts, stdout, outJson }) {
  const params = new URLSearchParams();
  if (opts.unread === true) {
    params.set('unread', 'true');
  }
  setNonEmptyParam(params, 'project', opts.project);
  setNonEmptyParam(params, 'task', opts.task);
  setNonEmptyParam(params, 'type', opts.type);
  setNonEmptyParam(params, 'limit', opts.limit);
  /** @param {number} offset */
  const readPage = async offset => {
    params.set('offset', String(offset));
    const raw = asRecord(await client.request('GET', `/inbox?${params.toString()}`));
    const inboxRev = optNum(raw, 'inboxRev');
    return {
      ...raw,
      rev: num(raw, 'rev'),
      ...(inboxRev !== undefined ? { inboxRev } : {}),
      total: num(raw, 'total'),
      notifications: recs(raw, 'notifications'),
    };
  };
  const res = opts.limit !== undefined && opts.limit !== '' ? await readPage(0) : await readAllInboxPages(readPage);
  if (opts.json === true) {
    return outJson(res);
  }
  stdout(`Inbox (${num(res, 'unreadCount')} unread) [rev ${res.rev}]`);
  if (res.notifications.length === 0) {
    stdout('(empty)');
    return 0;
  }
  stdout(
    formatTable(res.notifications, [
      ['ID', n => str(n, 'id')],
      ['STATE', n => (bool(n, 'read') ? 'read' : 'UNREAD')],
      ['TYPE', n => str(n, 'type')],
      ['TASK', n => firstNonEmptyField(n, ['taskKey', 'projectKey'], '-')],
      ['FROM', formatInboxFrom],
      ['SUMMARY', formatInboxSummary],
    ]),
  );
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleInbox(client, ctx) {
  const { pos, opts, stdout, outJson } = ctx;
  const sub = pos[1];
  if (sub === 'read') {
    return await handleInboxRead(client, ctx);
  }
  if (sub === 'unread') {
    const nid = pos[2];
    if (nid === undefined || nid === '') {
      throw new CliUsageError('Usage: gr8r inbox unread <notif-id>');
    }
    const raw = await client.request('PATCH', `/inbox/${encodeURIComponent(nid)}`, { read: false });
    if (opts.json === true) {
      return outJson(raw);
    }
    const res = asRecord(raw);
    stdout(`Marked ${str(rec(res, 'notification'), 'id')} unread (${num(res, 'unreadCount')} unread remaining) [rev ${displayValue(res['rev'])}]`);
    return 0;
  }
  return await handleInboxList(client, ctx);
}

/**
 * @param {JsonRecord} res
 * @param {(line: string) => void} stdout
 * @returns {void}
 */
function printOptionalSearchSections(res, stdout) {
  const people = recs(res, 'people');
  if (people.length > 0) {
    stdout(`People (${people.length}):`);
    for (const m of people) {
      const role = nonEmptyStr(m, 'role');
      stdout(`  ${str(m, 'id')}  ${str(m, 'name')}${role !== '' ? ` (${role})` : ''}`);
    }
  }
  const files = recs(res, 'files');
  if (files.length > 0) {
    stdout(`Files (${files.length}):`);
    for (const f of files) {
      const projLabel = firstNonEmptyField(f, ['projectKey', 'project']);
      stdout(`  ${str(f, 'name')}${projLabel !== '' ? ` (${projLabel})` : ''}`);
    }
  }
  const docs = recs(res, 'docs');
  if (docs.length > 0) {
    stdout(`Docs (${docs.length}):`);
    for (const d of docs) {
      const projLabel = firstNonEmptyField(d, ['projectKey', 'project']);
      stdout(`  [${str(d, 'slug')}] ${str(d, 'title')}${projLabel !== '' ? ` (${projLabel})` : ''}`);
    }
  }
  const comments = recs(res, 'comments');
  if (comments.length > 0) {
    stdout(`Comments (${comments.length}):`);
    for (const c of comments) {
      const author = firstNonEmptyField(c, ['byName', 'by']);
      stdout(`  [${str(c, 'taskKey')}] ${author}: ${str(c, 'text')}`);
    }
  }
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleSearch(client, { pos, opts, stdout, outJson }) {
  const q = opts.query ?? pos.slice(1).join(' ');
  if (q === '') {
    throw new CliUsageError('Usage: gr8r search <query>');
  }
  const raw = await client.request('GET', `/search?q=${encodeURIComponent(q)}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const projects = recs(res, 'projects');
  const tasks = recs(res, 'tasks');
  stdout(`Projects (${projects.length}):`);
  for (const p of projects) {
    stdout(`  ${str(p, 'key')}  ${str(p, 'name')} (${str(p, 'status')})`);
  }
  stdout(`Tasks (${tasks.length}):`);
  for (const t of tasks) {
    stdout(`  ${str(t, 'key')}  [${str(t, 'status')}] ${str(t, 'title')}${taskArchiveNote(t)}`);
  }
  printOptionalSearchSections(res, stdout);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleActivity(client, { opts, stdout, outJson }) {
  const params = new URLSearchParams();
  setNonEmptyParam(params, 'project', opts.project);
  setNonEmptyParam(params, 'task', opts.task);
  setNonEmptyParam(params, 'limit', opts.limit);
  const qs = params.toString();
  const raw = await client.request('GET', `/activity${qs !== '' ? `?${qs}` : ''}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const activity = recs(asRecord(raw), 'activity');
  if (activity.length === 0) {
    stdout('(no activity)');
    return 0;
  }
  for (const a of activity) {
    const baseWho = firstNonEmptyField(a, ['byName', 'by'], '-');
    const agent = nonEmptyStr(a, 'agent');
    const who = `${baseWho}${agent !== '' ? ` [${agent}]` : ''}`;
    const taskKey = nonEmptyStr(a, 'taskKey');
    const target = taskKey !== '' ? `${taskKey} (${str(a, 'taskTitle')})` : str(a, 'projectName');
    const extra = nonEmptyStr(a, 'extra');
    stdout(`${new Date(num(a, 'at')).toISOString()}  ${who} ${str(a, 'verb')} ${target}${extra !== '' ? ` ${extra}` : ''}`);
  }
  return 0;
}
