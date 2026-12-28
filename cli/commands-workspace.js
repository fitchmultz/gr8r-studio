import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../server/atomic-file.js';
import { readAllInboxPages } from '../src/core/inbox-pages.js';
import { configFilePath, Gr8rClient, nullableOpt, readUserConfig, writeUserConfig } from './client.js';
import { clipText, defaultDownloadMode, downloadName, formatTable, formatTaskStatus, projectArchiveNote, resolveTextArg, taskArchiveNote } from './format.js';
import { asRecord, bool, displayValue, errorCode, errorMessage, firstNonEmptyField, nonEmptyStr, num, optNum, optStr, rec, recs, str } from './json.js';

/**
 * @typedef {import('./client.js').EnvMap} EnvMap
 * @typedef {import('./help.js').CliOpts} CliOpts
 * @typedef {import('./json.js').JsonRecord} JsonRecord
 * @typedef {{
 *   pos: string[];
 *   opts: CliOpts;
 *   stdout: (line: string) => void;
 *   stderr: (line: string) => void;
 *   outJson: (data: unknown) => number;
 *   readStdin: () => Promise<string>;
 *   env: EnvMap;
 *   prUrls: string[];
 * }} CliContext
 */

/**
 * @param {string} raw
 * @returns {{ name: string; date: string }}
 */
function parseMilestoneSpec(raw) {
  const at = raw.lastIndexOf('@');
  if (at <= 0) {
    throw new Error(`Invalid milestone "${raw}". Expected "Name@YYYY-MM-DD"`);
  }
  return { name: raw.slice(0, at).trim(), date: raw.slice(at + 1).trim() };
}

/**
 * @param {string} raw
 * @returns {number}
 */
export function parseIfRev(raw) {
  const rev = Number(raw);
  if (!Number.isInteger(rev) || rev < 0) {
    throw new Error(`Invalid --if-rev "${raw}": expected non-negative integer`);
  }
  return rev;
}

/**
 * @param {URLSearchParams} params
 * @param {string} key
 * @param {string | undefined} value
 * @returns {void}
 */
export function setNonEmptyParam(params, key, value) {
  if (value !== undefined && value !== '') {
    params.set(key, value);
  }
}

/**
 * @param {JsonRecord} body
 * @param {string} key
 * @param {string | undefined} value
 * @returns {void}
 */
export function setNonEmptyField(body, key, value) {
  if (value !== undefined && value !== '') {
    body[key] = value;
  }
}

/**
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleConfigShow({ opts, stdout, outJson, env }) {
  using client = new Gr8rClient({ url: opts.url, token: opts.token, proxy: opts.proxy, env });
  /** @type {{ reachable: true; rev: unknown; workspace: string | undefined; projects: number } | { reachable: false; error: string }} */
  let statusInfo;
  try {
    const ws = asRecord(await client.request('GET', '/workspace'));
    statusInfo = {
      reachable: true,
      rev: ws.rev,
      workspace: optStr(rec(ws, 'ws'), 'name'),
      projects: recs(ws, 'projects').length,
    };
  } catch (err) {
    statusInfo = { reachable: false, error: errorMessage(err) };
  }
  const info = {
    configFile: configFilePath(env),
    apiBase: client.apiBase,
    proxy: client.proxy !== '' ? client.proxy : null,
    ...statusInfo,
  };
  if (opts.json === true) {
    return outJson(info);
  }
  stdout(`API:       ${info.apiBase}`);
  stdout(`Config:    ${info.configFile}`);
  stdout(`Proxy:     ${info.proxy ?? '(direct)'}`);
  stdout(
    statusInfo.reachable
      ? `Status:    connected (workspace "${statusInfo.workspace ?? ''}", rev ${displayValue(statusInfo.rev)}, ${statusInfo.projects} projects)`
      : `Status:    unreachable (${statusInfo.error})`,
  );
  return statusInfo.reachable ? 0 : 1;
}

/**
 * @param {CliContext} ctx
 * @returns {number}
 */
function handleConfigSet({ opts, stdout, outJson, env }) {
  const cur = readUserConfig(env);
  if (opts.url !== undefined && opts.url !== '') {
    cur.url = opts.url.trim().replace(/\/+$/, '');
  }
  setNonEmptyField(cur, 'token', opts.token);
  if (opts['clear-token'] === true) {
    delete cur.token;
  }
  if (opts.proxy !== undefined && opts.proxy !== '') {
    cur.proxy = opts.proxy.trim();
  }
  if (opts['clear-proxy'] === true) {
    delete cur.proxy;
  }
  const savedPath = writeUserConfig(cur, env);
  if (opts.json === true) {
    const hasToken = Boolean(cur.token);
    return outJson({ saved: savedPath, config: { ...cur, ...(hasToken ? { token: '***' } : {}) } });
  }
  stdout(`Saved configuration to ${savedPath}`);
  return 0;
}

/**
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleConfig(ctx) {
  const sub = ctx.pos[1];
  if (sub === undefined || sub === '' || sub === 'show') {
    return await handleConfigShow(ctx);
  }
  if (sub === 'set') {
    return handleConfigSet(ctx);
  }
  throw new Error(`Unknown config subcommand: ${sub}`);
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleStatus(client, { opts, stdout, outJson }) {
  const raw = await client.request('GET', '/workspace');
  if (opts.json === true) {
    return outJson(raw);
  }
  const ws = asRecord(raw);
  const vocab = rec(ws, 'vocab');
  stdout(`Workspace: ${str(rec(ws, 'ws'), 'name')} (rev ${displayValue(ws.rev)})`);
  stdout(
    `Statuses:  ${recs(vocab, 'statuses')
      .map(s => str(s, 'id'))
      .join(', ')}`,
  );
  stdout(
    `Labels:    ${recs(vocab, 'labels')
      .map(l => str(l, 'id'))
      .join(', ')}`,
  );
  stdout('');
  stdout(
    formatTable(recs(ws, 'projects'), [
      ['KEY', p => str(p, 'key')],
      ['NAME', p => str(p, 'name')],
      ['STATUS', p => str(p, 'status')],
      ['OPEN', p => num(p, 'openCount')],
      ['DONE', p => num(p, 'doneCount')],
      ['PROGRESS', p => `${num(p, 'progress')}%`],
      ['DUE', p => firstNonEmptyField(p, ['due'], '-')],
    ]),
  );
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleProjects(client, { opts, stdout, outJson }) {
  const qs = opts.archived === true ? '?archived=true' : '';
  const raw = await client.request('GET', `/projects${qs}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(
    formatTable(recs(res, 'projects'), [
      ['KEY', p => str(p, 'key')],
      ['ID', p => str(p, 'id')],
      ['NAME', p => str(p, 'name')],
      ['STATUS', p => str(p, 'status') + projectArchiveNote(p)],
      ['TASKS', p => `${num(p, 'doneCount')}/${num(p, 'taskCount') - num(p, 'canceledCount')}`],
      ['DUE', p => firstNonEmptyField(p, ['due'], '-')],
    ]),
  );
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleProjectView(client, { pos, opts, stdout, outJson }) {
  const ref = pos[2];
  if (ref === undefined || ref === '') {
    throw new Error('Usage: gr8r project view <key-or-id>');
  }
  const raw = await client.request('GET', `/projects/${encodeURIComponent(ref)}${opts.archived === true ? '?archived=true' : ''}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const p = rec(res, 'project');
  const canceledCount = num(p, 'canceledCount');
  const activeTotal = num(p, 'taskCount') - canceledCount;
  const cancelSuffix = canceledCount > 0 ? `, ${canceledCount} canceled` : '';
  stdout(
    `${str(p, 'key')}  ${str(p, 'name')} (${str(p, 'status')})${projectArchiveNote(p)} — ${num(p, 'progress')}% (${num(p, 'doneCount')}/${activeTotal} done${cancelSuffix}) | rev ${displayValue(res.rev)}`,
  );
  const desc = nonEmptyStr(p, 'desc');
  if (desc !== '') {
    stdout(desc);
  }
  const milestones = recs(p, 'milestones');
  if (milestones.length > 0) {
    stdout('\nMilestones:');
    for (const m of milestones) {
      stdout(`- ${str(m, 'date')}  ${str(m, 'name')}`);
    }
  }
  stdout('\nTasks:');
  stdout(
    formatTable(recs(res, 'tasks'), [
      ['KEY', t => str(t, 'key')],
      ['STATUS', formatTaskStatus],
      ['PRIO', t => str(t, 'priority')],
      ['SUBS', t => (num(t, 'subtaskCount') > 0 ? `${num(t, 'subtaskDoneCount')}/${num(t, 'subtaskCount')}` : '-')],
      ['DUE', t => firstNonEmptyField(t, ['due'], '-')],
      ['TITLE', t => str(t, 'title')],
    ]),
  );
  return 0;
}

/**
 * @param {CliOpts} opts
 * @param {() => Promise<string>} readStdin
 * @param {JsonRecord} body
 * @returns {Promise<void>}
 */
async function populateProjectCommonFields(opts, readStdin, body) {
  if (opts.desc !== undefined || opts['desc-file'] !== undefined) {
    body.desc = await resolveTextArg(opts.desc, opts['desc-file'], readStdin);
  }
  if (opts.status !== undefined) {
    body.status = opts.status;
  }
  if (opts.color !== undefined) {
    body.color = opts.color;
  }
  if (opts.icon !== undefined) {
    body.icon = opts.icon;
  }
  if (opts.lead !== undefined) {
    body.lead = opts.lead;
  }
  if (opts.team !== undefined) {
    body.team = opts.team;
  }
  if (opts.start !== undefined) {
    body.start = nullableOpt(opts.start);
  }
  if (opts.due !== undefined) {
    body.due = nullableOpt(opts.due);
  }
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleProjectCreate(client, { pos, opts, stdout, outJson, readStdin }) {
  const name = opts.name ?? pos[2];
  if (name === undefined || name === '') {
    throw new Error('Usage: gr8r project create <name> [--key KEY] ...');
  }
  /** @type {JsonRecord} */
  const body = { name };
  setNonEmptyField(body, 'key', opts.key);
  await populateProjectCommonFields(opts, readStdin, body);
  if (opts.fav === true) {
    body.fav = true;
  }
  if (opts.private === true) {
    body.private = true;
  }
  if (opts['add-milestone']) {
    body.milestones = opts['add-milestone'].map(parseMilestoneSpec);
  }
  const raw = await client.request('POST', '/projects', body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const project = rec(res, 'project');
  stdout(`Created project ${str(project, 'key')} (${str(project, 'id')}): ${str(project, 'name')} [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {CliOpts} opts
 * @param {JsonRecord} body
 * @returns {void}
 */
function populateProjectUpdateFlags(opts, body) {
  if (opts.name !== undefined) {
    body.name = opts.name;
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
  if (opts['remove-milestone']) {
    body.removeMilestones = opts['remove-milestone']
      .map(raw => {
        const s = raw.trim();
        const at = s.lastIndexOf('@');
        return at > 0 && /^\d{4}-\d{2}-\d{2}$/.test(s.slice(at + 1).trim()) ? s.slice(0, at).trim() : s;
      })
      .filter(s => s !== '');
  }
  if (opts['add-milestone']) {
    body.addMilestones = opts['add-milestone'].map(parseMilestoneSpec);
  }
  if (opts['if-rev'] !== undefined) {
    body.ifRev = parseIfRev(opts['if-rev']);
  }
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleProjectUpdate(client, { pos, opts, stdout, outJson, readStdin }) {
  const ref = pos[2];
  if (ref === undefined || ref === '') {
    throw new Error('Usage: gr8r project update <ref> [flags]');
  }
  if (opts.fav === true && opts['no-fav'] === true) {
    throw new Error('Cannot combine --fav and --no-fav');
  }
  if (opts.archive === true && opts.restore === true) {
    throw new Error('Cannot combine --archive and --restore');
  }
  /** @type {JsonRecord} */
  const body = {};
  await populateProjectCommonFields(opts, readStdin, body);
  populateProjectUpdateFlags(opts, body);
  const raw = await client.request('PATCH', `/projects/${encodeURIComponent(ref)}`, body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const project = rec(res, 'project');
  stdout(
    `Updated project ${str(project, 'key')}: ${str(project, 'name')} (${str(project, 'status')})${projectArchiveNote(project)} [rev ${displayValue(res.rev)}]`,
  );
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleProjectDelete(client, { pos, opts, stdout, outJson }) {
  const ref = pos[2];
  if (ref === undefined || ref === '') {
    throw new Error('Usage: gr8r project delete <ref> --yes');
  }
  if (opts.yes !== true) {
    throw new Error('Deleting a project deletes all its tasks. Pass --yes to confirm.');
  }
  const raw = await client.request('DELETE', `/projects/${encodeURIComponent(ref)}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Deleted project ${str(res, 'key')} (${displayValue(res.deleted)}) [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleProject(client, ctx) {
  const sub = ctx.pos[1];
  if (sub === 'view') {
    return await handleProjectView(client, ctx);
  }
  if (sub === 'create') {
    return await handleProjectCreate(client, ctx);
  }
  if (sub === 'update') {
    return await handleProjectUpdate(client, ctx);
  }
  if (sub === 'delete') {
    return await handleProjectDelete(client, ctx);
  }
  throw new Error(`Unknown project subcommand: ${sub ?? ''}`);
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleLabels(client, { opts, stdout, outJson }) {
  const raw = await client.request('GET', '/labels');
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(
    formatTable(recs(res, 'labels'), [
      ['ID', l => str(l, 'id')],
      ['NAME', l => str(l, 'name')],
      ['COLOR', l => str(l, 'c')],
    ]),
  );
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleLabelCreate(client, { pos, opts, stdout, outJson }) {
  const name = opts.name ?? pos[2];
  if (name === undefined || name === '') {
    throw new Error('Usage: gr8r label create <name> [--id ID] [--color COLOR]');
  }
  /** @type {JsonRecord} */
  const body = { name };
  setNonEmptyField(body, 'id', opts.id);
  setNonEmptyField(body, 'color', opts.color);
  const raw = await client.request('POST', '/labels', body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const label = rec(res, 'label');
  stdout(`Created label ${str(label, 'id')} (${str(label, 'name')}, ${str(label, 'c')}) [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleLabelUpdate(client, { pos, opts, stdout, outJson }) {
  const ref = pos[2];
  if (ref === undefined || ref === '') {
    throw new Error('Usage: gr8r label update <id-or-name> [--name NAME] [--color COLOR]');
  }
  /** @type {JsonRecord} */
  const body = {};
  if (opts.name !== undefined) {
    body.name = opts.name;
  }
  if (opts.color !== undefined) {
    body.color = opts.color;
  }
  const raw = await client.request('PATCH', `/labels/${encodeURIComponent(ref)}`, body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const label = rec(res, 'label');
  stdout(`Updated label ${str(label, 'id')} (${str(label, 'name')}, ${str(label, 'c')}) [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleLabelDelete(client, { pos, opts, stdout, outJson }) {
  const ref = pos[2];
  if (ref === undefined || ref === '') {
    throw new Error('Usage: gr8r label delete <id-or-name> --yes');
  }
  if (opts.yes !== true) {
    throw new Error('Pass --yes to delete a workspace label and remove it from tasks.');
  }
  const raw = await client.request('DELETE', `/labels/${encodeURIComponent(ref)}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Deleted label ${displayValue(res.deleted)} [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleLabel(client, ctx) {
  const sub = ctx.pos[1];
  if (sub === 'create') {
    return await handleLabelCreate(client, ctx);
  }
  if (sub === 'update') {
    return await handleLabelUpdate(client, ctx);
  }
  if (sub === 'delete') {
    return await handleLabelDelete(client, ctx);
  }
  throw new Error(`Unknown label subcommand: ${sub ?? ''}`);
}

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
    stdout(`Marked ${num(res, 'marked')} notification(s) read (${num(res, 'unreadCount')} unread remaining) [rev ${displayValue(res.rev)}]`);
    return 0;
  }
  const nid = pos[2];
  if (nid === undefined || nid === '') {
    throw new Error('Usage: gr8r inbox read <notif-id | --all>');
  }
  const raw = await client.request('PATCH', `/inbox/${encodeURIComponent(nid)}`, { read: true });
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Marked ${str(rec(res, 'notification'), 'id')} read (${num(res, 'unreadCount')} unread remaining) [rev ${displayValue(res.rev)}]`);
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
    const raw = asRecord(await client.request('GET', `/inbox${params.size > 0 ? `?${params.toString()}` : ''}`));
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
async function handleInbox(client, ctx) {
  const { pos, opts, stdout, outJson } = ctx;
  const sub = pos[1];
  if (sub === 'read') {
    return await handleInboxRead(client, ctx);
  }
  if (sub === 'unread') {
    const nid = pos[2];
    if (nid === undefined || nid === '') {
      throw new Error('Usage: gr8r inbox unread <notif-id>');
    }
    const raw = await client.request('PATCH', `/inbox/${encodeURIComponent(nid)}`, { read: false });
    if (opts.json === true) {
      return outJson(raw);
    }
    const res = asRecord(raw);
    stdout(`Marked ${str(rec(res, 'notification'), 'id')} unread (${num(res, 'unreadCount')} unread remaining) [rev ${displayValue(res.rev)}]`);
    return 0;
  }
  return await handleInboxList(client, ctx);
}

/**
 * @param {Gr8rClient} client
 * @param {string} projectRef
 * @param {string} targetRef
 * @returns {Promise<void>}
 */
async function verifyProjectAndTarget(client, projectRef, targetRef) {
  const pRes = asRecord(await client.request('GET', `/projects/${encodeURIComponent(projectRef)}`));
  const project = rec(pRes, 'project');
  if (/^[A-Z][A-Z0-9]*-\d+$/i.test(targetRef)) {
    const tRes = asRecord(await client.request('GET', `/tasks/${encodeURIComponent(targetRef)}`));
    const task = rec(tRes, 'task');
    if (task.project !== project.id) {
      throw new Error(`Task ${str(task, 'key')} belongs to a different project than ${str(project, 'key')}`);
    }
    return;
  }
  /** @type {JsonRecord | null} */
  let tpRes = null;
  try {
    tpRes = asRecord(await client.request('GET', `/projects/${encodeURIComponent(targetRef)}`));
  } catch {
    /* fall back to task lookup */
  }
  if (tpRes) {
    if (rec(tpRes, 'project').id !== project.id) {
      throw new Error(`Project target "${targetRef}" conflicts with -p ${str(project, 'key')}`);
    }
    return;
  }
  const tRes = asRecord(await client.request('GET', `/tasks/${encodeURIComponent(targetRef)}`));
  const task = rec(tRes, 'task');
  if (task.project !== project.id) {
    throw new Error(`Task ${str(task, 'key')} belongs to a different project than ${str(project, 'key')}`);
  }
}

/**
 * @param {Gr8rClient} client
 * @param {CliOpts} opts
 * @param {string | null} targetRef
 * @returns {Promise<JsonRecord>}
 */
async function resolveAttachBody(client, opts, targetRef) {
  if (opts.task !== undefined && opts.task !== '') {
    const tRes = asRecord(await client.request('GET', `/tasks/${encodeURIComponent(opts.task)}`));
    const task = rec(tRes, 'task');
    if (opts.project !== undefined && opts.project !== '') {
      const pRes = asRecord(await client.request('GET', `/projects/${encodeURIComponent(opts.project)}`));
      const project = rec(pRes, 'project');
      if (task.project !== project.id) {
        throw new Error(`Task ${str(task, 'key')} belongs to a different project than ${str(project, 'key')}`);
      }
      return { task: opts.task, project: opts.project };
    }
    return { task: opts.task };
  }
  if (opts.project !== undefined && opts.project !== '' && targetRef !== null) {
    await verifyProjectAndTarget(client, opts.project, targetRef);
    return { project: opts.project, target: targetRef };
  }
  if (opts.project !== undefined && opts.project !== '') {
    await client.request('GET', `/projects/${encodeURIComponent(opts.project)}`);
    return { project: opts.project };
  }
  if (targetRef === null) {
    throw new Error('Usage: gr8r attach <task-or-project-ref> <file-path> [--name NAME]  (or gr8r attach <file-path> -t TASK|-p PROJECT)');
  }
  if (/^[A-Z][A-Z0-9]*-\d+$/i.test(targetRef)) {
    await client.request('GET', `/tasks/${encodeURIComponent(targetRef)}`);
    return { target: targetRef };
  }
  try {
    await client.request('GET', `/projects/${encodeURIComponent(targetRef)}`);
  } catch {
    try {
      await client.request('GET', `/tasks/${encodeURIComponent(targetRef)}`);
    } catch (err) {
      throw new Error(`Task or project not found: ${targetRef}`, { cause: err });
    }
  }
  return { target: targetRef };
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleAttach(client, { pos, opts, stdout, outJson }) {
  /** @type {string | null} */
  let targetRef = null;
  /** @type {string | undefined} */
  let filePath;
  if (pos.length >= 3) {
    targetRef = pos[1] ?? null;
    filePath = pos[2];
  } else if (pos.length === 2 && ((opts.task !== undefined && opts.task !== '') || (opts.project !== undefined && opts.project !== ''))) {
    filePath = pos[1];
  }
  if (filePath === undefined || filePath === '') {
    throw new Error('Usage: gr8r attach <task-or-project-ref> <file-path> [--name NAME]  (or gr8r attach <file-path> -t TASK|-p PROJECT)');
  }
  const buf = fs.readFileSync(filePath);
  const fileName = opts.name !== undefined && opts.name !== '' ? opts.name : path.basename(filePath);
  const attachBody = await resolveAttachBody(client, opts, targetRef);
  const uploaded = asRecord(await client.uploadBlob(buf, fileName));
  const raw = await client.request('POST', '/files', {
    ...attachBody,
    name: fileName,
    blobId: uploaded.blobId,
    sizeBytes: uploaded.sizeBytes,
    mime: uploaded.mime,
  });
  const res = asRecord(raw);
  if (opts.json === true) {
    return outJson({ ...res, blob: uploaded });
  }
  const file = rec(res, 'file');
  const taskKey = nonEmptyStr(file, 'taskKey');
  const projectKey = str(file, 'projectKey');
  const where = taskKey !== '' ? `${taskKey} (${projectKey})` : projectKey;
  stdout(`Attached ${str(file, 'name')} (${str(file, 'size')}, blob ${str(uploaded, 'blobId').slice(0, 12)}) to ${where} [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleFiles(client, { opts, stdout, outJson }) {
  const params = new URLSearchParams();
  setNonEmptyParam(params, 'project', opts.project);
  setNonEmptyParam(params, 'task', opts.task);
  setNonEmptyParam(params, 'type', opts.type);
  const qs = params.toString();
  const raw = await client.request('GET', `/files${qs !== '' ? `?${qs}` : ''}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(
    formatTable(recs(res, 'files'), [
      ['ID', f => str(f, 'id')],
      ['PROJECT', f => firstNonEmptyField(f, ['projectKey', 'project'])],
      ['TASK', f => firstNonEmptyField(f, ['taskKey'], '-')],
      ['SIZE', f => str(f, 'size')],
      ['BLOB', f => (nonEmptyStr(f, 'blobId') !== '' ? nonEmptyStr(f, 'blobId').slice(0, 12) : '-')],
      ['NAME', f => str(f, 'name')],
    ]),
  );
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {string} fid
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleFileDownload(client, fid, { opts, stdout, outJson }) {
  const list = asRecord(await client.request('GET', '/files'));
  const entry = recs(list, 'files').find(f => f.id === fid);
  if (!entry) {
    throw new Error(`File not found: ${fid}`);
  }
  const blobId = nonEmptyStr(entry, 'blobId');
  const name = str(entry, 'name');
  if (blobId === '') {
    throw new Error(`File ${fid} (${name}) has no persisted server blob`);
  }
  const explicitOutput = opts.output !== undefined && opts.output !== '' ? opts.output : undefined;
  const outPath = explicitOutput ?? downloadName(name);
  const buf = await client.downloadBlob(blobId);
  if (explicitOutput === '-') {
    process.stdout.write(buf);
    return 0;
  }
  try {
    const existing = explicitOutput !== undefined ? fs.lstatSync(outPath, { throwIfNoEntry: false }) : undefined;
    const permissions =
      existing?.isFile() === true ? { finalMode: existing.mode & 0o777, preserveGid: existing.gid } : { finalMode: defaultDownloadMode(path.dirname(outPath)) };
    writeFileAtomic(outPath, buf, { mode: 0o600, ...permissions, replace: explicitOutput !== undefined });
  } catch (err) {
    if (errorCode(err) === 'EEXIST') {
      throw new Error(`File already exists: ${outPath}. Use --output PATH to choose a destination or replace it.`, { cause: err });
    }
    throw err;
  }
  if (opts.json === true) {
    return outJson({ saved: outPath, sizeBytes: buf.length, file: entry });
  }
  stdout(`Downloaded ${name} (${buf.length} B) -> ${outPath}`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleFile(client, ctx) {
  const { pos, opts, stdout, outJson } = ctx;
  const sub = pos[1];
  const fid = pos[2];
  if (fid === undefined || fid === '') {
    throw new Error('Usage: gr8r file <download|delete> <file-id>');
  }
  if (sub === 'download') {
    return await handleFileDownload(client, fid, ctx);
  }
  if (sub === 'delete') {
    if (opts.yes !== true) {
      throw new Error('Pass --yes to delete a file.');
    }
    const raw = await client.request('DELETE', `/files/${encodeURIComponent(fid)}`);
    if (opts.json === true) {
      return outJson(raw);
    }
    const res = asRecord(raw);
    stdout(`Deleted file ${displayValue(res.deleted)} [rev ${displayValue(res.rev)}]`);
    return 0;
  }
  throw new Error(`Unknown file subcommand: ${sub ?? ''}`);
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleDocs(client, { opts, stdout, outJson }) {
  const qs = opts.project !== undefined && opts.project !== '' ? `?project=${encodeURIComponent(opts.project)}` : '';
  const raw = await client.request('GET', `/docs${qs}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(
    formatTable(recs(res, 'docs'), [
      ['ID', d => str(d, 'id')],
      ['PROJECT', d => firstNonEmptyField(d, ['projectKey', 'project'])],
      ['SLUG', d => str(d, 'slug')],
      ['PIN', d => (bool(d, 'pinned') ? 'yes' : '-')],
      ['UPDATED', d => new Date(num(d, 'updated')).toISOString().slice(0, 10)],
      ['TITLE', d => str(d, 'title')],
    ]),
  );
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {string} projectQs
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleDocView(client, projectQs, { pos, opts, stdout, outJson }) {
  const ref = pos[2];
  if (ref === undefined || ref === '') {
    throw new Error('Usage: gr8r doc view <id-or-slug> [-p PROJECT]');
  }
  const raw = await client.request('GET', `/docs/${encodeURIComponent(ref)}${projectQs}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const d = rec(res, 'doc');
  const projectLabel = firstNonEmptyField(d, ['projectKey', 'project']);
  stdout(`# ${str(d, 'title')}`);
  stdout(`Slug: ${str(d, 'slug')} | Project: ${projectLabel} | Updated: ${new Date(num(d, 'updated')).toISOString()} [rev ${displayValue(res.rev)}]`);
  const bodyMarkdown = nonEmptyStr(d, 'bodyMarkdown');
  if (bodyMarkdown !== '') {
    stdout(`\n${bodyMarkdown}`);
  }
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleDocCreate(client, { pos, opts, stdout, outJson, readStdin }) {
  const title = opts.title ?? pos[2];
  if (title === undefined || title === '') {
    throw new Error('Usage: gr8r doc create <title> -p <project> [--body -]');
  }
  /** @type {JsonRecord} */
  const body = { title };
  setNonEmptyField(body, 'project', opts.project);
  setNonEmptyField(body, 'slug', opts.slug);
  if (opts.pinned === true) {
    body.pinned = true;
  }
  const md = await resolveTextArg(opts.body ?? opts.desc, opts['body-file'] ?? opts['desc-file'], readStdin);
  if (md !== undefined) {
    body.bodyMarkdown = md;
  }
  const raw = await client.request('POST', '/docs', body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const doc = rec(res, 'doc');
  stdout(`Created doc ${str(doc, 'slug')} (${str(doc, 'id')}) in ${str(doc, 'projectKey')}: ${str(doc, 'title')} [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleDocUpdate(client, { pos, opts, stdout, outJson, readStdin }) {
  const ref = pos[2];
  if (ref === undefined || ref === '') {
    throw new Error('Usage: gr8r doc update <id-or-slug> [-p PROJECT] [flags]');
  }
  /** @type {JsonRecord} */
  const body = {};
  setNonEmptyField(body, 'project', opts.project);
  if (opts.title !== undefined) {
    body.title = opts.title;
  }
  if (opts.slug !== undefined) {
    body.slug = opts.slug;
  }
  if (opts.pinned === true) {
    body.pinned = true;
  }
  if (opts.unpinned === true) {
    body.pinned = false;
  }
  const md = await resolveTextArg(opts.body ?? opts.desc, opts['body-file'] ?? opts['desc-file'], readStdin);
  if (md !== undefined) {
    body.bodyMarkdown = md;
  }
  const appendMd = opts.append ?? opts['append-desc'];
  if (appendMd !== undefined) {
    body.appendBody = appendMd === '-' ? await readStdin() : appendMd;
  }
  const raw = await client.request('PATCH', `/docs/${encodeURIComponent(ref)}`, body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const doc = rec(res, 'doc');
  stdout(`Updated doc ${str(doc, 'slug')} (${str(doc, 'id')}): ${str(doc, 'title')} [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {string} projectQs
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleDocDelete(client, projectQs, { pos, opts, stdout, outJson }) {
  const ref = pos[2];
  if (ref === undefined || ref === '') {
    throw new Error('Usage: gr8r doc delete <id-or-slug> [-p PROJECT] --yes');
  }
  if (opts.yes !== true) {
    throw new Error('Pass --yes to delete a project doc.');
  }
  const raw = await client.request('DELETE', `/docs/${encodeURIComponent(ref)}${projectQs}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Deleted doc ${str(res, 'slug')} (${displayValue(res.deleted)}) [rev ${displayValue(res.rev)}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleDoc(client, ctx) {
  const { pos, opts } = ctx;
  const sub = pos[1];
  const projectQs = opts.project !== undefined && opts.project !== '' ? `?project=${encodeURIComponent(opts.project)}` : '';
  if (sub === 'view') {
    return await handleDocView(client, projectQs, ctx);
  }
  if (sub === 'create') {
    return await handleDocCreate(client, ctx);
  }
  if (sub === 'update') {
    return await handleDocUpdate(client, ctx);
  }
  if (sub === 'delete') {
    return await handleDocDelete(client, projectQs, ctx);
  }
  throw new Error(`Unknown doc subcommand: ${sub ?? ''}`);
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
async function handleSearch(client, { pos, opts, stdout, outJson }) {
  const q = opts.query ?? pos.slice(1).join(' ');
  if (q === '') {
    throw new Error('Usage: gr8r search <query>');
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
async function handleActivity(client, { opts, stdout, outJson }) {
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

/**
 * @param {string} cmd
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number | undefined>}
 */
export async function dispatchWorkspaceCommand(cmd, client, ctx) {
  switch (cmd) {
    case 'status':
      return await handleStatus(client, ctx);
    case 'projects':
      return await handleProjects(client, ctx);
    case 'project':
      return await handleProject(client, ctx);
    case 'labels':
      return await handleLabels(client, ctx);
    case 'label':
      return await handleLabel(client, ctx);
    case 'inbox':
      return await handleInbox(client, ctx);
    case 'attach':
      return await handleAttach(client, ctx);
    case 'files':
      return await handleFiles(client, ctx);
    case 'file':
      return await handleFile(client, ctx);
    case 'docs':
      return await handleDocs(client, ctx);
    case 'doc':
      return await handleDoc(client, ctx);
    case 'search':
      return await handleSearch(client, ctx);
    case 'activity':
      return await handleActivity(client, ctx);
    default:
      return;
  }
}
