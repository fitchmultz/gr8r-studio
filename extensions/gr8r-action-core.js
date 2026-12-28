import { annotateError, normalizeTaskStatus, taskReceiptOptions } from '../cli/client-helpers.js';
import {
  asRecord,
  bool,
  displayValue,
  errorCode,
  errorMessage,
  errorStatus,
  firstNonEmptyField,
  isOutcomeUnknown,
  isRecord,
  nonEmptyStr,
  num,
  optNum,
  optRec,
  optStr,
  rec,
  recs,
  str,
  strList,
} from '../cli/json.js';
import { formatTaskDetail, projectArchiveNote, taskArchiveNote } from '../cli/task-format.js';
import { searchMatcher } from '../src/core/domain.js';
import { actionFields, DEFAULT_LINE_LIMIT, PAGE_SIZE } from './gr8r-schema.js';
import { clip, PREVIEW_LENGTH, short, singleLine, TASK_BODY_FIELDS, uncheckedPreview } from './gr8r-shared.js';

/**
 * @import { MarkSubtasksDoneOptions, RequestWriteOptions } from '../cli/client-helpers.js'
 * @import { JsonRecord } from '../cli/json.js'
 * @import { WorkspaceTask } from '../types/fork-domain.js'
 * @import { PreviewTask } from './gr8r-shared.js'
 */

/**
 * @typedef {{
 *   idempotencyKey?: string | undefined;
 *   replayOnly?: boolean | undefined;
 * }} ExecuteGr8rActionOptions
 * @typedef {{
 *   apiBase: string;
 *   agent: string | null;
 *   sessionId?: string | undefined;
 *   request: (method: string, apiPath: string, body?: unknown, signal?: AbortSignal, options?: RequestWriteOptions) => Promise<unknown>;
 *   taskViews: (refs: string[]) => Promise<unknown[]>;
 *   patchTasks: (refs: string[], patch: JsonRecord, options?: RequestWriteOptions) => AsyncGenerator<JsonRecord, void, undefined>;
 *   markSubtasksDone: (ref: string, targets: string[] | undefined, options?: MarkSubtasksDoneOptions) => Promise<{ rev: unknown; task: JsonRecord; results: JsonRecord[] }>;
 * }} Gr8rActionClient
 * @typedef {{
 *   action: string;
 *   keys?: string[] | undefined;
 *   agent?: string | undefined;
 *   project?: string | undefined;
 *   title?: string | undefined;
 *   description?: string | undefined;
 *   appendDescription?: string | undefined;
 *   status?: string | undefined;
 *   priority?: string | undefined;
 *   assignee?: string | undefined;
 *   parent?: string | undefined;
 *   due?: string | undefined;
 *   labels?: string[] | undefined;
 *   deps?: string[] | undefined;
 *   discoveredFrom?: string | undefined;
 *   subtasks?: string[] | undefined;
 *   commit?: string | undefined;
 *   pr?: string | undefined;
 *   verified?: string | undefined;
 *   comment?: string | undefined;
 *   needsOwner?: boolean | undefined;
 *   ttlMs?: number | undefined;
 *   force?: boolean | undefined;
 *   text?: string | undefined;
 *   commentId?: string | undefined;
 *   targets?: string[] | undefined;
 *   all?: boolean | undefined;
 *   note?: string | undefined;
 *   doc?: string | undefined;
 *   slug?: string | undefined;
 *   body?: string | undefined;
 *   pinned?: boolean | undefined;
 *   query?: string | undefined;
 *   archived?: boolean | undefined;
 *   unread?: boolean | undefined;
 *   type?: string | undefined;
 *   ready?: boolean | undefined;
 *   offset?: number | undefined;
 *   limit?: number | undefined;
 * }} Gr8rActionArgs
 * @typedef {{ text: string; key?: string | undefined }} ActionRow
 * @typedef {{
 *   rev?: number | undefined;
 *   heading: string;
 *   rows?: ActionRow[] | undefined;
 *   paged?: boolean | undefined;
 *   linePage?: boolean | undefined;
 *   total?: number | undefined;
 *   rowsOffset?: number | undefined;
 *   fullText?: string | undefined;
 *   keys?: string[] | undefined;
 *   count?: number | undefined;
 * }} ActionResult
 * @typedef {(rev: number, key: string, task?: JsonRecord) => void} RecordMutation
 * @typedef {{ value: string; from: number; to: number; field?: string | undefined; ref?: string | undefined }} SearchHit
 * @typedef {{ id: string; key: string; status: string; title: string; claimedBy: string }} ActiveTaskSummary
 * @typedef {{
 *   action: string;
 *   rev?: number | undefined;
 *   keys: string[];
 *   count: number;
 *   apiBase?: string | undefined;
 * }} Gr8rToolDetails
 * @typedef {{
 *   action: string;
 *   rev?: number | undefined;
 *   keys: string[];
 *   count: number;
 *   text: string;
 *   nextOffset?: number | undefined;
 * }} Gr8rStructuredResult
 * @typedef {{
 *   isError?: boolean | undefined;
 *   content: Array<{ type: 'text'; text: string }>;
 *   details: Gr8rToolDetails;
 *   structuredContent?: Gr8rStructuredResult | undefined;
 * }} Gr8rToolResult
 */

const utf8Encoder = new TextEncoder();

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @returns {boolean | undefined}
 */
function optBool(record, key) {
  const value = record[key];
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @returns {string[] | undefined}
 */
function optStrArray(record, key) {
  const value = record[key];
  if (!Array.isArray(value)) {
    return;
  }
  return value.filter(item => typeof item === 'string');
}

/**
 * @param {unknown} rawArgs
 * @returns {Gr8rActionArgs}
 */
export function parseToolArgs(rawArgs) {
  const args = isRecord(rawArgs) ? rawArgs : {};
  const action = optStr(args, 'action') ?? '';
  if (Object.hasOwn(actionFields, action)) {
    const allowed = new Set(['action', 'agent', ...(actionFields[action] ?? [])]);
    const unexpected = Object.keys(args).find(field => !allowed.has(field));
    if (unexpected !== undefined) {
      throw new Error(`${unexpected} does not apply to ${action}; omit it or choose another action.`);
    }
  }
  return {
    action,
    keys: optStrArray(args, 'keys'),
    agent: optStr(args, 'agent'),
    project: optStr(args, 'project'),
    title: optStr(args, 'title'),
    description: optStr(args, 'description'),
    appendDescription: optStr(args, 'appendDescription'),
    status: optStr(args, 'status'),
    priority: optStr(args, 'priority'),
    assignee: optStr(args, 'assignee'),
    parent: optStr(args, 'parent'),
    due: optStr(args, 'due'),
    labels: optStrArray(args, 'labels'),
    deps: optStrArray(args, 'deps'),
    discoveredFrom: optStr(args, 'discoveredFrom'),
    subtasks: optStrArray(args, 'subtasks'),
    commit: optStr(args, 'commit'),
    pr: optStr(args, 'pr'),
    verified: optStr(args, 'verified'),
    comment: optStr(args, 'comment'),
    needsOwner: optBool(args, 'needsOwner'),
    ttlMs: optNum(args, 'ttlMs'),
    force: optBool(args, 'force'),
    text: optStr(args, 'text'),
    commentId: optStr(args, 'commentId'),
    targets: optStrArray(args, 'targets'),
    all: optBool(args, 'all'),
    note: optStr(args, 'note'),
    doc: optStr(args, 'doc'),
    slug: optStr(args, 'slug'),
    body: optStr(args, 'body'),
    pinned: optBool(args, 'pinned'),
    query: optStr(args, 'query'),
    archived: optBool(args, 'archived'),
    unread: optBool(args, 'unread'),
    type: optStr(args, 'type'),
    ready: optBool(args, 'ready'),
    offset: optNum(args, 'offset'),
    limit: optNum(args, 'limit'),
  };
}

/**
 * @param {Gr8rActionArgs} args
 * @param {readonly (keyof Gr8rActionArgs)[]} fields
 * @returns {JsonRecord}
 */
function pick(args, fields) {
  /** @type {JsonRecord} */
  const out = {};
  for (const field of fields) {
    const value = args[field];
    if (value !== undefined) {
      out[field] = value;
    }
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
const isBlank = value => typeof value !== 'string' || value.trim() === '';

/**
 * @param {string} key
 * @returns {string}
 */
const taskPath = key => `/tasks/${encodeURIComponent(key)}`;

/**
 * @param {SearchHit} hit
 * @returns {string}
 */
function searchExcerpt({ value, from, to }) {
  const text = singleLine(value);
  if (text.length <= PREVIEW_LENGTH) {
    return text;
  }
  const match = text.length - singleLine(value.slice(from)).length;
  const width = singleLine(value.slice(from, to)).length;
  // Leave early matches in place and center late ones between the two ellipses.
  const context = Math.max(0, Math.floor((PREVIEW_LENGTH - 2 - width) / 2));
  const start = match + width < PREVIEW_LENGTH ? 0 : Math.min(match - context, text.length - PREVIEW_LENGTH + 1);
  const prefix = start > 0 ? '…' : '';
  return prefix + clip(text.slice(start), PREVIEW_LENGTH - prefix.length);
}

/**
 * @param {string} field
 * @param {string | undefined} value
 * @returns {string}
 */
function requireText(field, value) {
  if (isBlank(value) || value === undefined) {
    throw new Error(`${field} was ${value === undefined ? 'omitted' : JSON.stringify(value)}; send a non-empty ${field}.`);
  }
  return value.trim();
}

/**
 * @param {string} basePath
 * @param {Record<string, string | number | boolean | undefined>} params
 * @returns {string}
 */
function queryPath(basePath, params) {
  /** @type {Array<[string, string]>} */
  const entries = [];
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      entries.push([key, String(value)]);
    }
  }
  const query = new URLSearchParams(entries);
  return query.size > 0 ? `${basePath}?${query.toString()}` : basePath;
}

/**
 * @param {Gr8rActionArgs} p
 * @param {string | undefined} sessionId
 * @returns {JsonRecord}
 */
function taskInput(p, sessionId) {
  const body = pick(p, TASK_BODY_FIELDS);
  const rawStatus = optStr(body, 'status');
  if (rawStatus !== undefined) {
    body.status = normalizeTaskStatus(rawStatus);
  }
  for (const field of ['assignee', 'parent', 'due', 'discoveredFrom']) {
    const val = optStr(body, field);
    if (val !== undefined && val.trim().toLowerCase() === 'none') {
      body[field] = null;
    }
  }
  if (p.description !== undefined && p.appendDescription !== undefined) {
    throw new Error('appendDescription was provided with description; send only one of them.');
  }
  return {
    ...body,
    descMarkdown: p.description,
    appendDesc: p.appendDescription,
    comment: p.comment === undefined ? undefined : requireText('comment', p.comment),
    ...taskReceiptOptions(p, sessionId, optStr(body, 'status')),
  };
}

/**
 * @param {JsonRecord} t
 * @returns {PreviewTask}
 */
function toPreviewTask(t) {
  const rawSubtasks = recs(t, 'subtasks');
  return {
    subtasks: rawSubtasks.map(s => ({ title: str(s, 'title'), done: bool(s, 'done') })),
  };
}

/**
 * @param {JsonRecord} t
 * @param {string} [title]
 * @returns {string}
 */
function taskLine(t, title = short(str(t, 'title'))) {
  const openDepKeys = strList(t, 'openDepKeys');
  const blockedSuffix = bool(t, 'blocked') ? ` (blocked by ${short(openDepKeys.join(', '))})` : '';
  return `${str(t, 'key')} [${str(t, 'status')}] ${title}${taskArchiveNote(t)}${blockedSuffix}`;
}

/**
 * @param {JsonRecord} task
 * @param {number} [rev]
 * @returns {string}
 */
function progress(task, rev) {
  const revision = rev === undefined ? '' : ` · rev ${rev}`;
  const doneCount = num(task, 'subtaskDoneCount');
  const totalCount = num(task, 'subtaskCount');
  return doneCount < totalCount ? ` · subtasks ${doneCount}/${totalCount}${revision}${uncheckedPreview(toPreviewTask(task))}` : '';
}

/**
 * @param {JsonRecord} t
 * @param {SearchHit | null} hit
 * @returns {string}
 */
function taskSearchLine(t, hit) {
  if (!hit || hit.field === 'key') {
    return taskLine(t);
  }
  const excerpt = searchExcerpt(hit);
  if (hit.field === 'title') {
    return taskLine(t, excerpt);
  }
  const refPrefix = hit.ref !== undefined && hit.ref !== '' ? `${short(hit.ref)}: ` : '';
  return `${taskLine(t)} — ${refPrefix}${excerpt}`;
}

/**
 * @param {JsonRecord} t
 * @returns {WorkspaceTask}
 */
function toSearchTask(t) {
  const prs = recs(t, 'prs').map(pr => ({
    repo: str(pr, 'repo'),
    number: num(pr, 'number'),
    url: str(pr, 'url'),
    title: str(pr, 'title'),
    headRef: str(pr, 'headRef'),
  }));
  return {
    id: str(t, 'id'),
    key: str(t, 'key'),
    project: str(t, 'project'),
    title: str(t, 'title'),
    status: str(t, 'status'),
    desc: str(t, 'desc'),
    labels: strList(t, 'labels'),
    subtasks: [],
    attachments: [],
    deps: [],
    prs,
  };
}

/**
 * @param {string} text
 * @param {string} [key]
 * @returns {ActionRow}
 */
const row = (text, key) => ({ text, key });

/**
 * Break up long lines so every page can advance, even for a single-line document.
 * @param {string} text
 * @returns {ActionRow[]}
 */
const lines = text => (text === '' ? [] : text.split(/\r?\n/).flatMap(line => (line.match(/.{1,8000}/gsu) ?? ['']).map(chunk => row(chunk))));

/**
 * @param {Gr8rActionArgs} p
 * @returns {string[]}
 */
function requireKeys(p) {
  if (!p.keys || p.keys.length === 0) {
    throw new Error('keys was omitted or empty; send at least one task key.');
  }
  return [...new Set(p.keys.map(item => requireText('task key', item)))];
}

/**
 * @param {Gr8rActionArgs} p
 * @returns {string}
 */
function requireSingleKey(p) {
  const refs = requireKeys(p);
  const single = refs[0];
  if (refs.length !== 1 || single === undefined) {
    throw new Error(`keys received ${refs.length} task keys; send exactly one.`);
  }
  return single;
}

/**
 * @param {number} rev
 * @param {string} heading
 * @param {ActionRow[]} rows
 * @returns {ActionResult}
 */
const pagedList = (rev, heading, rows) => ({ rev, heading, rows, paged: true });

/**
 * @param {ExecuteGr8rActionOptions | undefined} options
 * @returns {RequestWriteOptions | undefined}
 */
function toWriteOptions(options) {
  const key = options?.idempotencyKey;
  if (key === undefined || key.trim() === '') {
    if (options?.replayOnly === true) {
      throw new TypeError('replayOnly requires a non-empty idempotencyKey');
    }
    return;
  }
  return { idempotencyKey: key, ...(options?.replayOnly === true ? { replayOnly: true } : {}) };
}

/**
 * @param {Gr8rActionClient} client
 * @param {string} method
 * @param {string} apiPath
 * @param {unknown} body
 * @param {RequestWriteOptions | undefined} writeOptions
 * @returns {Promise<unknown>}
 */
function sendWrite(client, method, apiPath, body, writeOptions) {
  return writeOptions ? client.request(method, apiPath, body, undefined, writeOptions) : client.request(method, apiPath, body);
}

/**
 * @param {unknown} rawRev
 * @param {string} action
 * @returns {number}
 */
function requireConfirmedRev(rawRev, action) {
  if (typeof rawRev !== 'number' || !Number.isInteger(rawRev) || rawRev < 0) {
    throw annotateError(new Error(`Malformed confirmation from ${action}: missing integer rev.`), { outcomeUnknown: true });
  }
  return rawRev;
}

/**
 * @param {JsonRecord | undefined} record
 * @param {string} key
 * @returns {string}
 */
function trimmedField(record, key) {
  return record ? nonEmptyStr(record, key).trim() : '';
}

/**
 * @param {unknown} raw
 * @param {string} action
 * @returns {{ rev: number; task: JsonRecord; key: string }}
 */
function requireConfirmedTask(raw, action) {
  const res = asRecord(raw);
  const rev = requireConfirmedRev(res.rev, action);
  const task = optRec(res, 'task');
  const key = trimmedField(task, 'key');
  if (!task || key === '') {
    throw annotateError(new Error(`Malformed confirmation from ${action}: missing task.key.`), { outcomeUnknown: true });
  }
  return { rev, task, key };
}

/**
 * @param {unknown} raw
 * @param {string} action
 * @returns {{ rev: number; comment: JsonRecord; id: string; taskKey: string; task: JsonRecord | undefined }}
 */
function requireConfirmedComment(raw, action) {
  const res = asRecord(raw);
  const rev = requireConfirmedRev(res.rev, action);
  const comment = optRec(res, 'comment');
  const id = trimmedField(comment, 'id');
  const taskKey = trimmedField(comment, 'taskKey');
  if (!comment || id === '' || taskKey === '') {
    throw annotateError(new Error(`Malformed confirmation from ${action}: missing comment.id or comment.taskKey.`), { outcomeUnknown: true });
  }
  return { rev, comment, id, taskKey, task: optRec(res, 'task') };
}

/**
 * @param {unknown} raw
 * @param {string} action
 * @returns {{ res: JsonRecord; rev: number; doc: JsonRecord; id: string }}
 */
function requireConfirmedDoc(raw, action) {
  const res = asRecord(raw);
  const rev = requireConfirmedRev(res.rev, action);
  const doc = optRec(res, 'doc');
  const id = trimmedField(doc, 'id');
  if (!doc || id === '') {
    throw annotateError(new Error(`Malformed confirmation from ${action}: missing doc.id.`), { outcomeUnknown: true });
  }
  return { res, rev, doc, id };
}

/**
 * @param {Gr8rActionArgs} p
 * @param {Gr8rActionClient} client
 * @returns {Promise<ActionResult>}
 */
async function handleSearchAction(p, client) {
  const query = requireText('query', p.query);
  const search = searchMatcher(query);
  const res = asRecord(await client.request('GET', queryPath('/search', { q: query })));
  const rev = num(res, 'rev');
  /** @param {JsonRecord} item @param {string} title @param {string[]} fields */
  function excerpt(item, title, fields) {
    const label = str(item, title);
    const hit = search?.matchFields(fields.map(field => [str(item, field), field]));
    if (!hit || hit.field === undefined || hit.field === 'key' || hit.field === 'slug') {
      return short(label);
    }
    if (hit.field === title) {
      return searchExcerpt(hit);
    }
    const name = hit.field === 'desc' ? 'description' : hit.field;
    return `${short(label)} — ${name}: ${searchExcerpt(hit)}`;
  }
  return pagedList(rev, 'Search results', [
    ...recs(res, 'tasks').map(t => row(`Task ${taskSearchLine(t, search ? search.task(toSearchTask(t)) : null)}`, str(t, 'key'))),
    ...recs(res, 'projects').map(proj => row(`Project ${str(proj, 'key')}: ${excerpt(proj, 'name', ['desc', 'name', 'key'])}`, str(proj, 'key'))),
    ...recs(res, 'docs').map(doc =>
      row(`Doc ${str(doc, 'projectKey')}/${str(doc, 'slug')}: ${excerpt(doc, 'title', ['body', 'title', 'slug'])}`, str(doc, 'id')),
    ),
    ...recs(res, 'people').map(person => row(`Person ${str(person, 'id')}: ${excerpt(person, 'name', ['email', 'title', 'name'])}`, str(person, 'id'))),
    ...recs(res, 'comments').map(c => {
      const commentText = str(c, 'text');
      const hit = search ? search.text(commentText) : null;
      return row(`Comment ${str(c, 'id')} on ${str(c, 'taskKey')}: ${hit ? searchExcerpt(hit) : short(commentText)}`, str(c, 'taskKey'));
    }),
    ...recs(res, 'files').map(f => row(`File ${str(f, 'id')}: ${short(str(f, 'name'))}`, optStr(f, 'taskKey'))),
  ]);
}

/**
 * @param {Gr8rActionArgs} p
 * @param {Gr8rActionClient} client
 * @returns {Promise<ActionResult | undefined>}
 */
async function executeReadAction(p, client) {
  switch (p.action) {
    case 'status': {
      const res = asRecord(await client.request('GET', '/workspace'));
      const rev = num(res, 'rev');
      const wsName = firstNonEmptyField(rec(res, 'ws'), ['name'], 'Gr8r Studio');
      return { rev, heading: `${short(wsName)}: connected, ${recs(res, 'projects').length} projects (rev ${rev}).` };
    }
    case 'projects': {
      const res = asRecord(await client.request('GET', queryPath('/projects', { archived: p.archived })));
      return pagedList(
        num(res, 'rev'),
        'Projects',
        recs(res, 'projects').map(proj =>
          row(
            `${str(proj, 'key')} [${str(proj, 'status')}] ${short(str(proj, 'name'))}${projectArchiveNote(proj)} — ${num(proj, 'openCount')} open`,
            str(proj, 'key'),
          ),
        ),
      );
    }
    case 'tasks': {
      const res = asRecord(
        await client.request(
          'GET',
          queryPath('/tasks', {
            project: p.project,
            priority: p.priority,
            assignee: p.assignee,
            parent: p.parent,
            ready: p.ready,
            archived: p.archived,
            status: normalizeTaskStatus(p.status),
            label: p.labels?.join(','),
            q: p.query,
            view: 'summary',
          }),
        ),
      );
      return pagedList(
        num(res, 'rev'),
        'Tasks',
        recs(res, 'tasks').map(t => row(taskLine(t), str(t, 'key'))),
      );
    }
    case 'inbox': {
      const res = asRecord(
        await client.request(
          'GET',
          queryPath('/inbox', {
            project: p.project,
            unread: p.unread,
            type: p.type,
            offset: p.offset,
            limit: p.limit,
          }),
        ),
      );
      const filtered = p.unread !== undefined || !isBlank(p.project) || !isBlank(p.type);
      const rows = recs(res, 'notifications').map(n => {
        const scope = firstNonEmptyField(n, ['taskKey', 'projectKey'], 'Workspace');
        const snippet = nonEmptyStr(n, 'snippet');
        return row(
          `${str(n, 'id')} [${bool(n, 'read') ? 'read' : 'unread'}] ${scope}: ${short(str(n, 'text'))}${snippet !== '' ? ` — ${short(snippet)}` : ''}`,
          optStr(n, 'taskKey'),
        );
      });
      return {
        ...pagedList(num(res, 'rev'), `Inbox (${num(res, 'unreadCount')} unread${filtered ? ' workspace-wide' : ''})`, rows),
        total: num(res, 'total'),
        rowsOffset: p.offset ?? 0,
      };
    }
    case 'search':
      return await handleSearchAction(p, client);
    case 'task_view': {
      /** @type {Map<string, JsonRecord>} */
      const byId = new Map();
      for (const rawView of await client.taskViews(requireKeys(p))) {
        const view = asRecord(rawView);
        byId.set(str(rec(view, 'task'), 'id'), view);
      }
      const views = [...byId.values()];
      const fullText = views.map(formatTaskDetail).join('\n\n');
      const lastView = views.at(-1);
      return {
        ...pagedList(lastView ? num(lastView, 'rev') : 0, 'Task details', lines(fullText)),
        fullText,
        linePage: true,
        keys: views.map(result => str(rec(result, 'task'), 'key')),
        count: views.length,
      };
    }
    case 'doc_view': {
      const res = asRecord(await client.request('GET', queryPath(`/docs/${encodeURIComponent(requireText('doc', p.doc))}`, { project: p.project })));
      const doc = rec(res, 'doc');
      const fullText = str(doc, 'bodyMarkdown');
      return {
        ...pagedList(num(res, 'rev'), `Doc ${str(doc, 'projectKey')}/${str(doc, 'slug')}: ${short(str(doc, 'title'))}`, lines(fullText)),
        fullText,
        linePage: true,
        keys: [str(doc, 'id')],
        count: 1,
      };
    }
    default:
      return;
  }
}

/**
 * @param {Gr8rActionArgs} p
 * @param {Gr8rActionClient} client
 * @param {RecordMutation} record
 * @param {RequestWriteOptions | undefined} writeOptions
 * @returns {Promise<ActionResult>}
 */
async function handleTaskUpdateAction(p, client, record, writeOptions) {
  let status = p.status;
  if (p.action === 'task_done') {
    status = 'done';
  } else if (p.action === 'task_cancel') {
    status = 'canceled';
  }
  const body = taskInput({ ...p, status }, client.sessionId);
  if (Object.values(body).every(value => value === undefined)) {
    throw new Error('No task changes supplied; send a field to update.');
  }
  const refs = requireKeys(p);
  const stream = writeOptions ? client.patchTasks(refs, body, writeOptions) : client.patchTasks(refs, body);
  /** @type {ActionRow[]} */
  const rows = [];
  let count = 0;
  for await (const res of stream) {
    const { rev, task, key } = requireConfirmedTask(res, p.action);
    record(rev, key, task);
    count += 1;
    rows.push(row(taskLine(task) + progress(task, rev)));
    const spawned = optRec(res, 'spawned');
    if (spawned) {
      rows.push(row(`Spawned next occurrence ${taskLine(spawned)}`));
    }
    for (const t of recs(res, 'unblocked')) {
      rows.push(row(`Unblocked: ${str(t, 'key')} (${short(str(t, 'title'))})`));
    }
  }
  if (count === 0) {
    throw annotateError(new Error(`Malformed confirmation from ${p.action}: no task results returned.`), { outcomeUnknown: true });
  }
  return { heading: `Updated ${count} task${count === 1 ? '' : 's'}.`, rows };
}

/**
 * @param {Gr8rActionArgs} p
 * @param {Gr8rActionClient} client
 * @param {RecordMutation} record
 * @param {RequestWriteOptions | undefined} writeOptions
 * @returns {Promise<ActionResult>}
 */
async function handleClaimOrReleaseAction(p, client, record, writeOptions) {
  const ref = requireSingleKey(p);
  const claim = p.action === 'task_claim';
  const status = normalizeTaskStatus(p.status);
  if (claim && (client.agent === null || client.agent === '')) {
    throw new Error('Agent name was unavailable; send agent or name the Pi session.');
  }
  const body = claim
    ? {
        status,
        ttlMs: p.ttlMs,
        force: p.force,
        sessionId: client.sessionId,
        assignee: p.assignee?.trim().toLowerCase() === 'none' ? null : p.assignee,
      }
    : { status };
  const raw = await sendWrite(client, 'POST', `${taskPath(ref)}/${claim ? 'claim' : 'release'}`, body, writeOptions);
  const { rev, task, key } = requireConfirmedTask(raw, p.action);
  record(rev, key, task);
  const receipt = `${claim ? 'Claimed' : 'Released'} ${taskLine(task)}${claim ? ` for ${short(str(task, 'claimedBy'))}` : ''}`;
  return { heading: `${receipt}${progress(task)} (rev ${rev}).` };
}

/**
 * @param {Gr8rActionArgs} p
 * @param {Gr8rActionClient} client
 * @param {RecordMutation} record
 * @param {RequestWriteOptions | undefined} writeOptions
 * @returns {Promise<ActionResult>}
 */
async function handleCommentAction(p, client, record, writeOptions) {
  const ref = requireSingleKey(p);
  const adding = p.action === 'comment_add';
  const commentPath = `${taskPath(ref)}/comments${adding ? '' : `/${encodeURIComponent(requireText('commentId', p.commentId))}`}`;
  if (!adding && p.text === undefined && p.needsOwner === undefined) {
    throw new Error('No comment change supplied; send text or needsOwner.');
  }
  const text = adding || p.text !== undefined ? requireText('text', p.text) : undefined;
  const raw = await sendWrite(client, adding ? 'POST' : 'PATCH', commentPath, { text, needsOwner: p.needsOwner }, writeOptions);
  const { rev, id, taskKey, task } = requireConfirmedComment(raw, p.action);
  record(rev, taskKey, task);
  return { heading: `${adding ? 'Posted' : 'Updated'} comment ${id} on ${taskKey} (rev ${rev}).` };
}

/**
 * @param {Gr8rActionArgs} p
 * @param {Gr8rActionClient} client
 * @param {RecordMutation} record
 * @param {RequestWriteOptions | undefined} writeOptions
 * @returns {Promise<ActionResult>}
 */
async function handleDocUpsertAction(p, client, record, writeOptions) {
  const docRef = isBlank(p.doc) ? undefined : p.doc?.trim();
  const project = isBlank(p.project) ? undefined : p.project?.trim();
  /** @type {JsonRecord} */
  const body = { ...pick(p, ['title', 'slug', 'pinned']), bodyMarkdown: p.body };
  if (Object.values(body).every(value => value === undefined)) {
    throw new Error('No document changes supplied; send a field to update.');
  }
  if (docRef === undefined) {
    requireText('project', p.project);
    body.title = requireText('title', p.title);
  }
  const raw = await sendWrite(client, 'PUT', '/docs', { ...body, project, doc: docRef }, writeOptions);
  const { res, rev, doc, id } = requireConfirmedDoc(raw, 'doc_upsert');
  record(rev, id);
  return {
    heading: `${bool(res, 'created') ? 'Created' : 'Updated'} doc ${str(doc, 'projectKey')}/${str(doc, 'slug')}: ${short(str(doc, 'title'))} (rev ${rev}).`,
  };
}

/**
 * @param {Gr8rActionArgs} p
 * @param {Gr8rActionClient} client
 * @param {RecordMutation} record
 * @param {RequestWriteOptions | undefined} writeOptions
 * @returns {Promise<ActionResult>}
 */
async function handleSubtaskDoneAction(p, client, record, writeOptions) {
  if (writeOptions?.replayOnly === true) {
    throw new Error('subtask_done does not support replay-only recovery');
  }
  const ref = requireSingleKey(p);
  const { task, rev, results } = await client.markSubtasksDone(ref, p.targets, {
    all: p.all,
    note: p.note,
    onMarked: marked => {
      const confirmed = requireConfirmedTask(marked, 'subtask_done');
      record(confirmed.rev, confirmed.key, confirmed.task);
    },
  });
  const revNum = requireConfirmedRev(rev, 'subtask_done');
  const taskKey = trimmedField(task, 'key');
  if (taskKey === '') {
    throw annotateError(new Error('Malformed confirmation from subtask_done: missing task.key.'), { outcomeUnknown: true });
  }
  const completed = `Completed ${results.length} subtask${results.length === 1 ? '' : 's'} on ${taskKey}`;
  const preview = uncheckedPreview(toPreviewTask(task));
  return {
    rev: revNum,
    heading: `${completed} (${num(task, 'subtaskDoneCount')}/${num(task, 'subtaskCount')} done) · rev ${displayValue(revNum)}${preview !== '' ? preview : '.'}`,
  };
}

/**
 * @param {Gr8rActionArgs} args
 * @param {Gr8rActionClient} client
 * @param {RecordMutation} record
 * @param {ExecuteGr8rActionOptions} [options]
 * @returns {Promise<ActionResult>}
 */
export async function executeGr8rAction(args, client, record, options) {
  const readResult = await executeReadAction(args, client);
  if (readResult) {
    return readResult;
  }
  const writeOptions = toWriteOptions(options);
  switch (args.action) {
    case 'task_create': {
      const body = taskInput(args, client.sessionId);
      const title = requireText('title', args.title);
      const project = requireText('project', args.project);
      const raw = await sendWrite(client, 'POST', '/tasks', { ...body, title, project, subtasks: args.subtasks }, writeOptions);
      const { rev, task, key } = requireConfirmedTask(raw, 'task_create');
      record(rev, key, task);
      return { heading: `Created ${taskLine(task)}${progress(task)} (rev ${rev}).` };
    }
    case 'task_update':
    case 'task_done':
    case 'task_cancel':
      return await handleTaskUpdateAction(args, client, record, writeOptions);
    case 'task_claim':
    case 'task_release':
      return await handleClaimOrReleaseAction(args, client, record, writeOptions);
    case 'comment_add':
    case 'comment_update':
      return await handleCommentAction(args, client, record, writeOptions);
    case 'subtask_done':
      return await handleSubtaskDoneAction(args, client, record, writeOptions);
    case 'doc_upsert':
      return await handleDocUpsertAction(args, client, record, writeOptions);
    default:
      throw new Error(`Unknown action ${JSON.stringify(args.action)}; send an action from the gr8r schema.`);
  }
}

/**
 * @param {string | undefined} project
 * @param {Gr8rActionClient} client
 * @returns {Promise<ActiveTaskSummary[]>}
 */
export async function activeTasksWithClient(project, client) {
  const res = asRecord(await client.request('GET', queryPath('/tasks', { project, status: 'open', view: 'summary', sort: 'updated' })));
  return recs(res, 'tasks')
    .filter(t => nonEmptyStr(t, 'claimedBy') !== '' || str(t, 'status') === 'progress')
    .map(t => ({
      id: str(t, 'id'),
      key: str(t, 'key'),
      status: str(t, 'status'),
      title: str(t, 'title'),
      claimedBy: str(t, 'claimedBy'),
    }))
    .sort((a, b) => (b.claimedBy !== '' ? 1 : 0) - (a.claimedBy !== '' ? 1 : 0));
}

/**
 * @param {string} key
 * @param {Gr8rActionClient} client
 * @returns {Promise<string>}
 */
export async function taskDetailsWithClient(key, client) {
  return formatTaskDetail(await client.request('GET', taskPath(key)));
}

/**
 * @param {ActionResult} result
 * @param {Gr8rActionArgs} parsedArgs
 * @param {number} [defaultLineLimit]
 * @returns {{ offset: number; total: number; paged: boolean; candidate: ActionRow[] }}
 */
export function selectCandidateRows(result, parsedArgs, defaultLineLimit = DEFAULT_LINE_LIMIT) {
  const { rows = [], paged = false, linePage = false, total = rows.length, rowsOffset = 0 } = result;
  const offset = paged ? Math.min(parsedArgs.offset ?? 0, total) : 0;
  const start = Math.max(0, offset - rowsOffset);
  const pageLimit = parsedArgs.limit ?? (linePage ? defaultLineLimit : PAGE_SIZE);
  const candidate = paged ? rows.slice(start, start + pageLimit) : rows;
  return { offset, total, paged, candidate };
}

/**
 * @param {boolean} paged
 * @param {number} offset
 * @param {number} next
 * @param {number} shownCount
 * @param {number} total
 * @returns {string}
 */
export function formatPageBadge(paged, offset, next, shownCount, total) {
  if (!paged) {
    return '';
  }
  if (total === 0) {
    return ' [Empty]';
  }
  return shownCount > 0 ? ` [${offset + 1}-${next} of ${total}]` : ` [End of ${total}]`;
}

/**
 * @param {string} action
 * @param {Gr8rToolDetails} details
 * @param {unknown} err
 * @param {number | undefined} status
 * @param {boolean} outcomeUnknown
 * @returns {string}
 */
function errorHint(action, details, err, status, outcomeUnknown) {
  if (outcomeUnknown || details.count > 0 || (action === 'task_claim' && status === 409)) {
    if (action.startsWith('doc_')) {
      return 'Use gr8r with action "doc_view" to check the document.';
    }
    if (action === 'task_create' && details.keys.length === 0) {
      return 'Use gr8r with action "tasks" or "search" to check whether the task was created.';
    }
    return 'Use gr8r with action "task_view" to check the affected tasks.';
  }
  return requestHint(err, status);
}

/** @param {unknown} err @param {number | undefined} status */
function requestHint(err, status = 0) {
  if (status >= 200 && status < 300) {
    return 'Check that GR8R_URL points to your Gr8r server.';
  }
  if (status === 401 || status === 403) {
    return 'Check Gr8r access and credentials with gr8r config show.';
  }
  if (status === 404) {
    return 'Check the requested item with gr8r search.';
  }
  if (status === 409) {
    return 'Check the current state before retrying.';
  }
  if (status >= 500) {
    return 'The server could not handle the request. Try again later.';
  }
  if (err instanceof Error && err.name === 'TimeoutError') {
    return 'The request timed out. Check connectivity with gr8r status.';
  }
  if (errorCode(err) !== undefined || (err instanceof TypeError && errorCode(err.cause) !== undefined)) {
    return 'Check connectivity with gr8r status.';
  }
  return '';
}

/**
 * @param {string} action
 * @param {Gr8rToolDetails} details
 * @param {unknown} err
 * @param {AbortSignal | undefined} signal
 * @returns {Gr8rToolResult}
 */
export function buildErrorResult(action, details, err, signal) {
  const outcomeUnknown = isOutcomeUnknown(err);
  const status = errorStatus(err);

  let applied = 'No changes made.';
  if (details.count > 0) {
    applied = `${details.count} change(s) applied: ${short(details.keys.join(', '), 400)}.`;
  } else if (outcomeUnknown) {
    applied = 'No changes confirmed.';
  }
  const uncertain = outcomeUnknown ? ' The last write has an unknown outcome; inspect state before retrying.' : '';
  const hint = errorHint(action, details, err, status, outcomeUnknown);

  const problem = signal?.aborted === true ? 'Cancelled' : short(errorMessage(err), 500);
  const text = [`${action} failed: ${problem}`, applied + uncertain, hint].filter(Boolean).join('\n');
  // Codemode rejects failed calls only when there is no structured payload.
  return { isError: true, content: [{ type: 'text', text }], details };
}

/**
 * @param {string} value
 * @returns {number}
 */
function utf8ByteLength(value) {
  return utf8Encoder.encode(value).byteLength;
}

/**
 * @param {string} content
 * @returns {string[]}
 */
function splitLinesForCounting(content) {
  if (content.length === 0) {
    return [];
  }
  const split = content.split('\n');
  if (content.endsWith('\n')) {
    split.pop();
  }
  return split;
}

/**
 * @param {string} text
 * @param {number} maxLines
 * @param {number} maxBytes
 * @returns {{ content: string; truncated: boolean; outputLines: number }}
 */
export function truncateHeadPure(text, maxLines, maxBytes) {
  const totalBytes = utf8ByteLength(text);
  const allLines = splitLinesForCounting(text);
  if (allLines.length <= maxLines && totalBytes <= maxBytes) {
    return { content: text, truncated: false, outputLines: allLines.length };
  }
  const firstLine = allLines[0];
  if (firstLine === undefined || maxLines <= 0 || utf8ByteLength(firstLine) > maxBytes) {
    return { content: '', truncated: true, outputLines: 0 };
  }
  /** @type {string[]} */
  const out = [];
  let bytes = 0;
  for (let i = 0; i < allLines.length && i < maxLines; i++) {
    const line = allLines[i];
    if (line === undefined) {
      break;
    }
    const lineBytes = utf8ByteLength(line) + (i > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      break;
    }
    out.push(line);
    bytes += lineBytes;
  }
  return { content: out.join('\n'), truncated: true, outputLines: out.length };
}
