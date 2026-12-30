import { nullableOpt } from './client-helpers.js';
import { formatTable, formatTaskTable, resolveTextArg } from './format.js';
import { CliUsageError, parseIfRev, setNonEmptyField } from './help.js';
import { asRecord, bool, displayValue, firstNonEmptyField, nonEmptyStr, num, rec, recs, str } from './json.js';
import { projectArchiveNote } from './task-format.js';

/**
 * @import { Gr8rClient } from './client.js'
 * @typedef {import('./gr8r.js').CliContext} CliContext
 * @typedef {import('./help.js').CliOpts} CliOpts
 * @typedef {import('./json.js').JsonRecord} JsonRecord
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
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleProjects(client, { opts, stdout, outJson }) {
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
    throw new CliUsageError('Usage: gr8r project view <key-or-id>');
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
    `${str(p, 'key')}  ${str(p, 'name')} (${str(p, 'status')})${projectArchiveNote(p)} — ${num(p, 'progress')}% (${num(p, 'doneCount')}/${activeTotal} done${cancelSuffix}) | rev ${displayValue(res['rev'])}`,
  );
  const lead = firstNonEmptyField(p, ['leadName', 'lead'], 'Unassigned');
  stdout(
    `Lead: ${lead} | Team: ${firstNonEmptyField(p, ['team'], '-')} | Start: ${firstNonEmptyField(p, ['start'], '-')} | Due: ${firstNonEmptyField(p, ['due'], '-')} | Private: ${bool(p, 'private') ? 'yes' : 'no'} | Favorite: ${bool(p, 'fav') ? 'yes' : 'no'}`,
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
  stdout(formatTaskTable(recs(res, 'tasks')));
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
    body['desc'] = await resolveTextArg(opts.desc, opts['desc-file'], readStdin);
  }
  if (opts.status !== undefined) {
    body['status'] = opts.status;
  }
  if (opts.color !== undefined) {
    body['color'] = opts.color;
  }
  if (opts.icon !== undefined) {
    body['icon'] = opts.icon;
  }
  if (opts.lead !== undefined) {
    body['lead'] = opts.lead;
  }
  if (opts.team !== undefined) {
    body['team'] = opts.team;
  }
  if (opts.start !== undefined) {
    body['start'] = nullableOpt(opts.start);
  }
  if (opts.due !== undefined) {
    body['due'] = nullableOpt(opts.due);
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
    throw new CliUsageError('Usage: gr8r project create <name> [--key KEY] ...');
  }
  /** @type {JsonRecord} */
  const body = { name };
  setNonEmptyField(body, 'key', opts.key);
  await populateProjectCommonFields(opts, readStdin, body);
  if (opts.fav === true) {
    body['fav'] = true;
  }
  if (opts.private === true) {
    body['private'] = true;
  }
  if (opts['add-milestone']) {
    body['milestones'] = opts['add-milestone'].map(parseMilestoneSpec);
  }
  const raw = await client.request('POST', '/projects', body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const project = rec(res, 'project');
  stdout(`Created project ${str(project, 'key')} (${str(project, 'id')}): ${str(project, 'name')} [rev ${displayValue(res['rev'])}]`);
  return 0;
}

/**
 * @param {CliOpts} opts
 * @param {JsonRecord} body
 * @returns {void}
 */
function populateProjectUpdateFlags(opts, body) {
  if (opts.name !== undefined) {
    body['name'] = opts.name;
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
  if (opts['remove-milestone']) {
    body['removeMilestones'] = opts['remove-milestone']
      .map(raw => {
        const s = raw.trim();
        const at = s.lastIndexOf('@');
        return at > 0 && /^\d{4}-\d{2}-\d{2}$/.test(s.slice(at + 1).trim()) ? s.slice(0, at).trim() : s;
      })
      .filter(s => s !== '');
  }
  if (opts['add-milestone']) {
    body['addMilestones'] = opts['add-milestone'].map(parseMilestoneSpec);
  }
  if (opts['if-rev'] !== undefined) {
    body['ifRev'] = parseIfRev(opts['if-rev']);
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
    throw new CliUsageError('Usage: gr8r project update <ref> [flags]');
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
    `Updated project ${str(project, 'key')}: ${str(project, 'name')} (${str(project, 'status')})${projectArchiveNote(project)} [rev ${displayValue(res['rev'])}]`,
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
    throw new CliUsageError('Usage: gr8r project delete <ref> --yes');
  }
  if (opts.yes !== true) {
    throw new Error('Deleting a project deletes all its tasks. Pass --yes to confirm.');
  }
  const raw = await client.request('DELETE', `/projects/${encodeURIComponent(ref)}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Deleted project ${str(res, 'key')} (${displayValue(res['deleted'])}) [rev ${displayValue(res['rev'])}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleProject(client, ctx) {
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
export async function handleLabels(client, { opts, stdout, outJson }) {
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
    throw new CliUsageError('Usage: gr8r label create <name> [--id ID] [--color COLOR]');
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
  stdout(`Created label ${str(label, 'id')} (${str(label, 'name')}, ${str(label, 'c')}) [rev ${displayValue(res['rev'])}]`);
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
    throw new CliUsageError('Usage: gr8r label update <id-or-name> [--name NAME] [--color COLOR]');
  }
  /** @type {JsonRecord} */
  const body = {};
  if (opts.name !== undefined) {
    body['name'] = opts.name;
  }
  if (opts.color !== undefined) {
    body['color'] = opts.color;
  }
  const raw = await client.request('PATCH', `/labels/${encodeURIComponent(ref)}`, body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const label = rec(res, 'label');
  stdout(`Updated label ${str(label, 'id')} (${str(label, 'name')}, ${str(label, 'c')}) [rev ${displayValue(res['rev'])}]`);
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
    throw new CliUsageError('Usage: gr8r label delete <id-or-name> --yes');
  }
  if (opts.yes !== true) {
    throw new CliUsageError('Pass --yes to delete a workspace label and remove it from tasks.');
  }
  const raw = await client.request('DELETE', `/labels/${encodeURIComponent(ref)}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Deleted label ${displayValue(res['deleted'])} [rev ${displayValue(res['rev'])}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleLabel(client, ctx) {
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
