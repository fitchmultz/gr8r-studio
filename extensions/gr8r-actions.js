import {
  formatTaskDetail,
  Gr8rClient,
  normalizeTaskStatus,
  projectArchiveNote,
  resolveSessionAgent,
  taskArchiveNote,
  taskReceiptOptions,
} from '../cli/gr8r.js';
import { asRecord, bool, displayValue, firstNonEmptyField, nonEmptyStr, num, optNum, optRec, optStr, rec, recs, str, strList } from '../cli/json.js';
import { searchMatcher } from '../src/core/domain.js';
import { clip, PREVIEW_LENGTH, short, singleLine, TASK_BODY_FIELDS, uncheckedPreview } from './gr8r-shared.js';

/**
 * @typedef {import('../cli/json.js').JsonRecord} JsonRecord
 * @typedef {import('../cli/transports.js').Gr8rTransports} Gr8rTransports
 * @typedef {import('../types/fork-domain.js').WorkspaceTask} WorkspaceTask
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
 * @typedef {{
 *   getSessionId: () => string;
 *   getSessionName: () => string | undefined;
 * }} SessionManagerLike
 * @typedef {(rev: number, key: string) => void} RecordMutation
 * @typedef {{ value: string; from: number; to: number; field?: string | undefined; ref?: string | undefined }} SearchHit
 * @typedef {{ id: string; key: string; status: string; title: string; claimedBy: string }} ActiveTaskSummary
 */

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
 * @returns {import('./gr8r-shared.js').PreviewTask}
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
const lines = text => text.split(/\r?\n/).flatMap(line => (line.match(/.{1,8000}/gsu) ?? ['']).map(chunk => row(chunk)));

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
 * @param {Gr8rActionArgs} p
 * @param {Gr8rClient} client
 * @returns {Promise<ActionResult>}
 */
async function handleSearchAction(p, client) {
  const query = requireText('query', p.query);
  const search = searchMatcher(query);
  const res = asRecord(await client.request('GET', queryPath('/search', { q: query })));
  const rev = num(res, 'rev');
  return pagedList(rev, 'Search results', [
    ...recs(res, 'tasks').map(t => row(`Task ${taskSearchLine(t, search ? search.task(toSearchTask(t)) : null)}`, str(t, 'key'))),
    ...recs(res, 'projects').map(proj => row(`Project ${str(proj, 'key')}: ${short(str(proj, 'name'))}`, str(proj, 'key'))),
    ...recs(res, 'docs').map(doc => row(`Doc ${str(doc, 'projectKey')}/${str(doc, 'slug')}: ${short(str(doc, 'title'))}`, str(doc, 'id'))),
    ...recs(res, 'people').map(person => row(`Person ${str(person, 'id')}: ${short(str(person, 'name'))}`, str(person, 'id'))),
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
 * @param {Gr8rClient} client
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
      const rows = recs(res, 'notifications').map(n => {
        const scope = firstNonEmptyField(n, ['taskKey', 'projectKey'], 'Workspace');
        const snippet = nonEmptyStr(n, 'snippet');
        return row(
          `${str(n, 'id')} [${bool(n, 'read') ? 'read' : 'unread'}] ${scope}: ${short(str(n, 'text'))}${snippet !== '' ? ` — ${short(snippet)}` : ''}`,
          optStr(n, 'taskKey'),
        );
      });
      return {
        ...pagedList(num(res, 'rev'), `Inbox (${num(res, 'unreadCount')} unread)`, rows),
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
 * @param {Gr8rClient} client
 * @param {RecordMutation} record
 * @returns {Promise<ActionResult>}
 */
async function handleTaskUpdateAction(p, client, record) {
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
  /** @type {ActionRow[]} */
  const rows = [];
  let count = 0;
  for await (const res of client.patchTasks(requireKeys(p), body)) {
    const rev = num(res, 'rev');
    const task = rec(res, 'task');
    record(rev, str(task, 'key'));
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
  return { heading: `Updated ${count} task${count === 1 ? '' : 's'}.`, rows };
}

/**
 * @param {Gr8rActionArgs} p
 * @param {Gr8rClient} client
 * @param {RecordMutation} record
 * @returns {Promise<ActionResult>}
 */
async function handleClaimOrReleaseAction(p, client, record) {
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
  const res = asRecord(await client.request('POST', `${taskPath(ref)}/${claim ? 'claim' : 'release'}`, body));
  const rev = num(res, 'rev');
  const task = rec(res, 'task');
  record(rev, str(task, 'key'));
  const receipt = `${claim ? 'Claimed' : 'Released'} ${taskLine(task)}${claim ? ` for ${short(str(task, 'claimedBy'))}` : ''}`;
  return { heading: `${receipt}${progress(task)} (rev ${rev}).` };
}

/**
 * @param {Gr8rActionArgs} p
 * @param {Gr8rClient} client
 * @param {RecordMutation} record
 * @returns {Promise<ActionResult>}
 */
async function handleCommentAction(p, client, record) {
  const ref = requireSingleKey(p);
  const adding = p.action === 'comment_add';
  const commentPath = `${taskPath(ref)}/comments${adding ? '' : `/${encodeURIComponent(requireText('commentId', p.commentId))}`}`;
  if (!adding && p.text === undefined && p.needsOwner === undefined) {
    throw new Error('No comment change supplied; send text or needsOwner.');
  }
  const text = adding || p.text !== undefined ? requireText('text', p.text) : undefined;
  const res = asRecord(await client.request(adding ? 'POST' : 'PATCH', commentPath, { text, needsOwner: p.needsOwner }));
  const rev = num(res, 'rev');
  const comment = rec(res, 'comment');
  const taskKey = str(comment, 'taskKey');
  record(rev, taskKey);
  return { heading: `${adding ? 'Posted' : 'Updated'} comment ${str(comment, 'id')} on ${taskKey} (rev ${rev}).` };
}

/**
 * @param {Gr8rActionArgs} p
 * @param {Gr8rClient} client
 * @param {RecordMutation} record
 * @returns {Promise<ActionResult>}
 */
async function executeAction(p, client, record) {
  const readResult = await executeReadAction(p, client);
  if (readResult) {
    return readResult;
  }
  switch (p.action) {
    case 'task_create': {
      const body = taskInput(p, client.sessionId);
      const title = requireText('title', p.title);
      const project = requireText('project', p.project);
      const res = asRecord(await client.request('POST', '/tasks', { ...body, title, project, subtasks: p.subtasks }));
      const rev = num(res, 'rev');
      const task = rec(res, 'task');
      record(rev, str(task, 'key'));
      return { heading: `Created ${taskLine(task)}${progress(task)} (rev ${rev}).` };
    }
    case 'task_update':
    case 'task_done':
    case 'task_cancel':
      return await handleTaskUpdateAction(p, client, record);
    case 'task_claim':
    case 'task_release':
      return await handleClaimOrReleaseAction(p, client, record);
    case 'comment_add':
    case 'comment_update':
      return await handleCommentAction(p, client, record);
    case 'subtask_done': {
      const ref = requireSingleKey(p);
      const { task, rev, results } = await client.markSubtasksDone(ref, p.targets, {
        all: p.all,
        note: p.note,
        onMarked: marked => {
          record(num(marked, 'rev'), str(rec(marked, 'task'), 'key'));
        },
      });
      const revNum = typeof rev === 'number' ? rev : (optNum(task, 'rev') ?? 0);
      const completed = `Completed ${results.length} subtask${results.length === 1 ? '' : 's'} on ${str(task, 'key')}`;
      const preview = uncheckedPreview(toPreviewTask(task));
      return {
        rev: revNum,
        heading: `${completed} (${num(task, 'subtaskDoneCount')}/${num(task, 'subtaskCount')} done) · rev ${displayValue(rev)}${preview !== '' ? preview : '.'}`,
      };
    }
    case 'doc_upsert': {
      if (p.doc === undefined || p.doc === '') {
        requireText('project', p.project);
      }
      /** @type {JsonRecord} */
      const body = { ...pick(p, ['title', 'slug', 'pinned']), bodyMarkdown: p.body };
      if (Object.values(body).every(value => value === undefined)) {
        throw new Error('No document changes supplied; send a field to update.');
      }
      if (p.doc === undefined || p.doc === '') {
        body.title = requireText('title', p.title);
      }
      const res = asRecord(await client.request('PUT', '/docs', { ...body, project: p.project, doc: p.doc }));
      const rev = num(res, 'rev');
      const doc = rec(res, 'doc');
      record(rev, str(doc, 'id'));
      return {
        heading: `${bool(res, 'created') ? 'Created' : 'Updated'} doc ${str(doc, 'projectKey')}/${str(doc, 'slug')}: ${short(str(doc, 'title'))} (rev ${rev}).`,
      };
    }
    default:
      throw new Error(`Unknown action ${JSON.stringify(p.action)}; send an action from the gr8r schema.`);
  }
}

/**
 * @param {SessionManagerLike} manager
 * @param {Gr8rTransports} transports
 * @param {AbortSignal} [signal]
 * @param {string} [override]
 * @returns {Gr8rClient}
 */
function sessionClient(manager, transports, signal, override) {
  const rawId = manager.getSessionId().trim();
  const sessionId = rawId !== '' ? rawId : undefined;
  const agent = override ?? resolveSessionAgent({ name: manager.getSessionName(), id: sessionId }) ?? null;
  return new Gr8rClient({ agent, sessionId, signal, transports });
}

/**
 * @param {string | undefined} project
 * @param {SessionManagerLike} manager
 * @param {Gr8rTransports} transports
 * @returns {Promise<ActiveTaskSummary[]>}
 */
export async function activeTasks(project, manager, transports) {
  const client = sessionClient(manager, transports);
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
 * @param {SessionManagerLike} manager
 * @param {Gr8rTransports} transports
 * @returns {Promise<string>}
 */
export async function taskDetails(key, manager, transports) {
  return formatTaskDetail(await sessionClient(manager, transports).request('GET', taskPath(key)));
}

/**
 * @param {Gr8rActionArgs} args
 * @param {SessionManagerLike} manager
 * @param {AbortSignal | undefined} signal
 * @param {RecordMutation} record
 * @param {Gr8rTransports} transports
 * @returns {Promise<ActionResult>}
 */
export async function runAction(args, manager, signal, record, transports) {
  return executeAction(args, sessionClient(manager, transports, signal, args.agent), record);
}
