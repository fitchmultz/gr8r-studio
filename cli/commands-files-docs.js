import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../server/atomic-file.js';
import { formatTable, resolveTextArg } from './format.js';
import { CliUsageError, setNonEmptyField, setNonEmptyParam } from './help.js';
import { asRecord, bool, displayValue, errorCode, errorStatus, firstNonEmptyField, nonEmptyStr, num, rec, recs, str } from './json.js';

/**
 * @import { Gr8rClient } from './client.js'
 * @typedef {import('./gr8r.js').CliContext} CliContext
 * @typedef {import('./help.js').CliOpts} CliOpts
 * @typedef {import('./json.js').JsonRecord} JsonRecord
 */

/**
 * @param {string} name
 * @returns {string}
 */
function downloadName(name) {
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
function defaultDownloadMode(dir) {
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
 * @param {Gr8rClient} client
 * @param {string} targetRef
 * @param {JsonRecord} [project]
 * @returns {Promise<void>}
 */
async function verifyAttachTarget(client, targetRef, project) {
  const ref = encodeURIComponent(targetRef);
  const taskKey = /^[A-Z][A-Z0-9]*-\d+$/i.test(targetRef);
  if (!taskKey) {
    try {
      const target = asRecord(await client.request('GET', `/projects/${ref}`));
      if (project && rec(target, 'project')['id'] !== project['id']) {
        throw new Error(`Project target "${targetRef}" conflicts with -p ${str(project, 'key')}`);
      }
      return;
    } catch (err) {
      if (errorStatus(err) !== 404) {
        throw err;
      }
    }
  }
  try {
    const target = asRecord(await client.request('GET', `/tasks/${ref}`));
    const task = rec(target, 'task');
    if (project && task['project'] !== project['id']) {
      throw new Error(`Task ${str(task, 'key')} belongs to a different project than ${str(project, 'key')}`);
    }
  } catch (err) {
    if (!taskKey && !project && errorStatus(err) === 404) {
      throw new Error(`Task or project not found: ${targetRef}`, { cause: err });
    }
    throw err;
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
      if (task['project'] !== project['id']) {
        throw new Error(`Task ${str(task, 'key')} belongs to a different project than ${str(project, 'key')}`);
      }
      return { task: opts.task, project: opts.project };
    }
    return { task: opts.task };
  }
  if (opts.project !== undefined && opts.project !== '') {
    const result = asRecord(await client.request('GET', `/projects/${encodeURIComponent(opts.project)}`));
    if (targetRef !== null) {
      await verifyAttachTarget(client, targetRef, rec(result, 'project'));
      return { project: opts.project, target: targetRef };
    }
    return { project: opts.project };
  }
  if (targetRef === null) {
    throw new CliUsageError('Usage: gr8r attach <task-or-project-ref> <file-path> [--name NAME]  (or gr8r attach <file-path> -t TASK|-p PROJECT)');
  }
  await verifyAttachTarget(client, targetRef);
  return { target: targetRef };
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleAttach(client, { pos, opts, stdout, outJson }) {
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
    throw new CliUsageError('Usage: gr8r attach <task-or-project-ref> <file-path> [--name NAME]  (or gr8r attach <file-path> -t TASK|-p PROJECT)');
  }
  const buf = fs.readFileSync(filePath);
  const fileName = opts.name !== undefined && opts.name !== '' ? opts.name : path.basename(filePath);
  const attachBody = await resolveAttachBody(client, opts, targetRef);
  const uploaded = asRecord(await client.uploadBlob(buf, fileName));
  const raw = await client.request('POST', '/files', {
    ...attachBody,
    name: fileName,
    blobId: uploaded['blobId'],
    sizeBytes: uploaded['sizeBytes'],
    mime: uploaded['mime'],
  });
  const res = asRecord(raw);
  if (opts.json === true) {
    return outJson({ ...res, blob: uploaded });
  }
  const file = rec(res, 'file');
  const taskKey = nonEmptyStr(file, 'taskKey');
  const projectKey = str(file, 'projectKey');
  const where = taskKey !== '' ? `${taskKey} (${projectKey})` : projectKey;
  stdout(`Attached ${str(file, 'name')} (${str(file, 'size')}, blob ${str(uploaded, 'blobId').slice(0, 12)}) to ${where} [rev ${displayValue(res['rev'])}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleFiles(client, { opts, stdout, outJson }) {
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
  const explicitOutput = opts.output !== undefined && opts.output !== '' ? opts.output : undefined;
  if (explicitOutput === '-' && opts.json === true) {
    throw new CliUsageError('Cannot use --json with --output -: the download writes raw bytes to stdout.');
  }
  const list = asRecord(await client.request('GET', '/files'));
  const entry = recs(list, 'files').find(f => f['id'] === fid);
  if (!entry) {
    throw new Error(`File not found: ${fid}`);
  }
  const blobId = nonEmptyStr(entry, 'blobId');
  const name = str(entry, 'name');
  if (blobId === '') {
    throw new Error(`File ${fid} (${name}) has no persisted server blob`);
  }
  const outPath = explicitOutput ?? downloadName(name);
  const buf = await client.downloadBlob(blobId);
  if (explicitOutput === '-') {
    stdout(buf);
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
export async function handleFile(client, ctx) {
  const { pos, opts, stdout, outJson } = ctx;
  const sub = pos[1];
  const fid = pos[2];
  if (fid === undefined || fid === '') {
    throw new CliUsageError('Usage: gr8r file <download|delete> <file-id>');
  }
  if (sub === 'download') {
    return await handleFileDownload(client, fid, ctx);
  }
  if (sub === 'delete') {
    if (opts.yes !== true) {
      throw new CliUsageError('Pass --yes to delete a file.');
    }
    const raw = await client.request('DELETE', `/files/${encodeURIComponent(fid)}`);
    if (opts.json === true) {
      return outJson(raw);
    }
    const res = asRecord(raw);
    stdout(`Deleted file ${displayValue(res['deleted'])} [rev ${displayValue(res['rev'])}]`);
    return 0;
  }
  throw new Error(`Unknown file subcommand: ${sub ?? ''}`);
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleDocs(client, { opts, stdout, outJson }) {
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
    throw new CliUsageError('Usage: gr8r doc view <id-or-slug> [-p PROJECT]');
  }
  const raw = await client.request('GET', `/docs/${encodeURIComponent(ref)}${projectQs}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const d = rec(res, 'doc');
  const projectLabel = firstNonEmptyField(d, ['projectKey', 'project']);
  stdout(`# ${str(d, 'title')}`);
  stdout(`Slug: ${str(d, 'slug')} | Project: ${projectLabel} | Updated: ${new Date(num(d, 'updated')).toISOString()} [rev ${displayValue(res['rev'])}]`);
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
    throw new CliUsageError('Usage: gr8r doc create <title> [-p <project>] [--body -]');
  }
  /** @type {JsonRecord} */
  const body = { title };
  setNonEmptyField(body, 'project', opts.project);
  setNonEmptyField(body, 'slug', opts.slug);
  if (opts.pinned === true) {
    body['pinned'] = true;
  }
  const md = await resolveTextArg(opts.body ?? opts.desc, opts['body-file'] ?? opts['desc-file'], readStdin);
  if (md !== undefined) {
    body['bodyMarkdown'] = md;
  }
  const raw = await client.request('POST', '/docs', body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const doc = rec(res, 'doc');
  stdout(`Created doc ${str(doc, 'slug')} (${str(doc, 'id')}) in ${str(doc, 'projectKey')}: ${str(doc, 'title')} [rev ${displayValue(res['rev'])}]`);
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
    throw new CliUsageError('Usage: gr8r doc update <id-or-slug> [-p PROJECT] [flags]');
  }
  /** @type {JsonRecord} */
  const body = {};
  setNonEmptyField(body, 'project', opts.project);
  if (opts.title !== undefined) {
    body['title'] = opts.title;
  }
  if (opts.slug !== undefined) {
    body['slug'] = opts.slug;
  }
  if (opts.pinned === true) {
    body['pinned'] = true;
  }
  if (opts.unpinned === true) {
    body['pinned'] = false;
  }
  const md = await resolveTextArg(opts.body ?? opts.desc, opts['body-file'] ?? opts['desc-file'], readStdin);
  if (md !== undefined) {
    body['bodyMarkdown'] = md;
  }
  const appendMd = opts.append ?? opts['append-desc'];
  if (appendMd !== undefined) {
    body['appendBody'] = appendMd === '-' ? await readStdin() : appendMd;
  }
  const raw = await client.request('PATCH', `/docs/${encodeURIComponent(ref)}`, body);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  const doc = rec(res, 'doc');
  stdout(`Updated doc ${str(doc, 'slug')} (${str(doc, 'id')}): ${str(doc, 'title')} [rev ${displayValue(res['rev'])}]`);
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
    throw new CliUsageError('Usage: gr8r doc delete <id-or-slug> [-p PROJECT] --yes');
  }
  if (opts.yes !== true) {
    throw new CliUsageError('Pass --yes to delete a project doc.');
  }
  const raw = await client.request('DELETE', `/docs/${encodeURIComponent(ref)}${projectQs}`);
  if (opts.json === true) {
    return outJson(raw);
  }
  const res = asRecord(raw);
  stdout(`Deleted doc ${str(res, 'slug')} (${displayValue(res['deleted'])}) [rev ${displayValue(res['rev'])}]`);
  return 0;
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleDoc(client, ctx) {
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
