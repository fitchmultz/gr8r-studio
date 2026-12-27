import {
  formatTaskDetail,
  Gr8rClient,
  normalizeTaskStatus,
  projectArchiveNote,
  resolveSessionAgent,
  taskArchiveNote,
  taskReceiptOptions,
} from '../cli/gr8r.js';
import { searchMatcher } from '../src/core/domain.js';
import { clip, PREVIEW_LENGTH, short, singleLine, TASK_BODY_FIELDS, uncheckedPreview } from './gr8r-shared.js';

const pick = (args, fields) => Object.fromEntries(fields.filter(field => args[field] !== undefined).map(field => [field, args[field]]));
const isBlank = value => typeof value !== 'string' || !value.trim();
const taskPath = key => `/tasks/${encodeURIComponent(key)}`;

function searchExcerpt({ value, from, to }) {
  const text = singleLine(value);
  if (text.length <= PREVIEW_LENGTH) return text;
  const match = text.length - singleLine(value.slice(from)).length;
  const width = singleLine(value.slice(from, to)).length;
  // Leave early matches in place and center late ones between the two ellipses.
  const context = Math.max(0, Math.floor((PREVIEW_LENGTH - 2 - width) / 2));
  const start = match + width < PREVIEW_LENGTH ? 0 : Math.min(match - context, text.length - PREVIEW_LENGTH + 1);
  const prefix = start ? '…' : '';
  return prefix + clip(text.slice(start), PREVIEW_LENGTH - prefix.length);
}

function requireText(field, value) {
  if (isBlank(value)) throw new Error(`${field} was ${JSON.stringify(value) ?? 'omitted'}; send a non-empty ${field}.`);
  return value.trim();
}

function queryPath(path, params) {
  const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined));
  return query.size ? `${path}?${query}` : path;
}

function taskInput(p, sessionId) {
  const body = pick(p, TASK_BODY_FIELDS);
  if (body.status !== undefined) body.status = normalizeTaskStatus(body.status);
  for (const field of ['assignee', 'parent', 'due', 'discoveredFrom']) {
    if (body[field]?.trim().toLowerCase() === 'none') body[field] = null;
  }
  if (p.description !== undefined && p.appendDescription !== undefined) {
    throw new Error('appendDescription was provided with description; send only one of them.');
  }
  return {
    ...body,
    descMarkdown: p.description,
    appendDesc: p.appendDescription,
    comment: p.comment === undefined ? undefined : requireText('comment', p.comment),
    ...taskReceiptOptions(p, sessionId, body.status),
  };
}

function taskLine(t, title = short(t.title)) {
  return `${t.key} [${t.status}] ${title}${taskArchiveNote(t)}${t.blocked ? ` (blocked by ${short(t.openDepKeys.join(', '))})` : ''}`;
}

function progress(task, rev) {
  const revision = rev === undefined ? '' : ` · rev ${rev}`;
  return task.subtaskDoneCount < task.subtaskCount ? ` · subtasks ${task.subtaskDoneCount}/${task.subtaskCount}${revision}${uncheckedPreview(task)}` : '';
}

function taskSearchLine(t, hit) {
  if (!hit || hit.field === 'key') return taskLine(t);
  const excerpt = searchExcerpt(hit);
  if (hit.field === 'title') return taskLine(t, excerpt);
  return `${taskLine(t)} — ${hit.ref ? `${short(hit.ref)}: ` : ''}${excerpt}`;
}

const row = (text, key) => ({ text, key });
// Break up long lines so every page can advance, even for a single-line document.
const lines = text => text.split(/\r?\n/).flatMap(line => (line.match(/.{1,8000}/gsu) || ['']).map(text => row(text)));

async function executeAction(p, client, record) {
  const { action } = p;
  const get = url => client.request('GET', url);
  const write = (method, url, body) => client.request(method, url, body);
  const keys = () => {
    if (!p.keys?.length) throw new Error('keys was omitted or empty; send at least one task key.');
    return [...new Set(p.keys.map(key => requireText('task key', key)))];
  };
  const key = () => {
    const refs = keys();
    if (refs.length !== 1) throw new Error(`keys received ${refs.length} task keys; send exactly one.`);
    return refs[0];
  };
  const list = (rev, heading, rows) => ({ rev, heading, rows, paged: true });

  switch (action) {
    case 'status': {
      const { rev, ws, projects } = await get('/workspace');
      return { rev, heading: `${short(ws?.name || 'Gr8r Studio')}: connected, ${projects.length} projects (rev ${rev}).` };
    }
    case 'projects': {
      const { rev, projects } = await get(queryPath('/projects', { archived: p.archived }));
      return list(
        rev,
        'Projects',
        projects.map(proj => row(`${proj.key} [${proj.status}] ${short(proj.name)}${projectArchiveNote(proj)} — ${proj.openCount} open`, proj.key)),
      );
    }
    case 'tasks': {
      const { rev, tasks } = await get(
        queryPath('/tasks', {
          ...pick(p, ['project', 'priority', 'assignee', 'parent', 'ready', 'archived']),
          status: normalizeTaskStatus(p.status),
          label: p.labels?.join(','),
          q: p.query,
          view: 'summary',
        }),
      );
      return list(
        rev,
        'Tasks',
        tasks.map(t => row(taskLine(t), t.key)),
      );
    }
    case 'inbox': {
      const { rev, unreadCount, notifications, total } = await get(queryPath('/inbox', pick(p, ['project', 'unread', 'type', 'offset', 'limit'])));
      const rows = notifications.map(n =>
        row(
          `${n.id} [${n.read ? 'read' : 'unread'}] ${n.taskKey || n.projectKey || 'Workspace'}: ${short(n.text)}${n.snippet ? ` — ${short(n.snippet)}` : ''}`,
          n.taskKey,
        ),
      );
      return { ...list(rev, `Inbox (${unreadCount} unread)`, rows), total, rowsOffset: p.offset ?? 0 };
    }
    case 'search': {
      const query = requireText('query', p.query);
      const search = searchMatcher(query);
      const { rev, tasks, projects, docs, people, comments, files } = await get(queryPath('/search', { q: query }));
      return list(rev, 'Search results', [
        ...tasks.map(t => row(`Task ${taskSearchLine(t, search.task(t))}`, t.key)),
        ...projects.map(proj => row(`Project ${proj.key}: ${short(proj.name)}`, proj.key)),
        ...docs.map(doc => row(`Doc ${doc.projectKey}/${doc.slug}: ${short(doc.title)}`, doc.id)),
        ...people.map(person => row(`Person ${person.id}: ${short(person.name)}`, person.id)),
        ...comments.map(c => {
          const hit = search.text(c.text);
          return row(`Comment ${c.id} on ${c.taskKey}: ${hit ? searchExcerpt(hit) : short(c.text)}`, c.taskKey);
        }),
        ...files.map(f => row(`File ${f.id}: ${short(f.name)}`, f.taskKey)),
      ]);
    }
    case 'task_view': {
      const byId = new Map();
      for (const view of await client.taskViews(keys())) {
        byId.set(view.task.id, view);
      }
      const views = [...byId.values()];
      const fullText = views.map(formatTaskDetail).join('\n\n');
      return {
        ...list(views.at(-1).rev, 'Task details', lines(fullText)),
        fullText,
        linePage: true,
        keys: views.map(result => result.task.key),
        count: views.length,
      };
    }
    case 'task_create': {
      const body = taskInput(p, client.sessionId);
      const title = requireText('title', p.title);
      const project = requireText('project', p.project);
      const { rev, task } = await write('POST', '/tasks', { ...body, title, project, subtasks: p.subtasks });
      record(rev, task.key);
      return { heading: `Created ${taskLine(task)}${progress(task)} (rev ${rev}).` };
    }
    case 'task_update':
    case 'task_done':
    case 'task_cancel': {
      const status = action === 'task_done' ? 'done' : action === 'task_cancel' ? 'canceled' : p.status;
      const body = taskInput({ ...p, status }, client.sessionId);
      if (Object.values(body).every(value => value === undefined)) throw new Error('No task changes supplied; send a field to update.');
      const rows = [];
      let count = 0;
      for await (const { rev, task, spawned, unblocked } of client.patchTasks(keys(), body)) {
        record(rev, task.key);
        count++;
        rows.push(row(taskLine(task) + progress(task, rev)));
        if (spawned) rows.push(row(`Spawned next occurrence ${taskLine(spawned)}`));
        for (const t of unblocked || []) rows.push(row(`Unblocked: ${t.key} (${short(t.title)})`));
      }
      return { heading: `Updated ${count} task${count === 1 ? '' : 's'}.`, rows };
    }
    case 'task_claim':
    case 'task_release': {
      const ref = key();
      const claim = action === 'task_claim';
      const status = normalizeTaskStatus(p.status);
      if (claim && !client.agent) throw new Error('Agent name was unavailable; send agent or name the Pi session.');
      const body = claim
        ? {
            status,
            ttlMs: p.ttlMs,
            force: p.force,
            sessionId: client.sessionId,
            assignee: p.assignee?.trim().toLowerCase() === 'none' ? null : p.assignee,
          }
        : { status };
      const { rev, task } = await write('POST', `${taskPath(ref)}/${claim ? 'claim' : 'release'}`, body);
      record(rev, task.key);
      const receipt = `${claim ? 'Claimed' : 'Released'} ${taskLine(task)}${claim ? ` for ${short(task.claimedBy)}` : ''}`;
      return { heading: `${receipt}${progress(task)} (rev ${rev}).` };
    }
    case 'comment_add':
    case 'comment_update': {
      const ref = key();
      const adding = action === 'comment_add';
      const path = `${taskPath(ref)}/comments${adding ? '' : `/${encodeURIComponent(requireText('commentId', p.commentId))}`}`;
      if (!adding && p.text === undefined && p.needsOwner === undefined) {
        throw new Error('No comment change supplied; send text or needsOwner.');
      }
      const text = adding || p.text !== undefined ? requireText('text', p.text) : undefined;
      const { rev, comment } = await write(adding ? 'POST' : 'PATCH', path, { text, needsOwner: p.needsOwner });
      record(rev, comment.taskKey);
      return { heading: `${adding ? 'Posted' : 'Updated'} comment ${comment.id} on ${comment.taskKey} (rev ${rev}).` };
    }
    case 'subtask_done': {
      const ref = key();
      const { task, rev, results } = await client.markSubtasksDone(ref, p.targets, {
        all: p.all,
        note: p.note,
        onMarked: ({ rev, task }) => record(rev, task.key),
      });
      const completed = `Completed ${results.length} subtask${results.length === 1 ? '' : 's'} on ${task.key}`;
      return {
        rev,
        heading: `${completed} (${task.subtaskDoneCount}/${task.subtaskCount} done) · rev ${rev}${uncheckedPreview(task) || '.'}`,
      };
    }
    case 'doc_view': {
      const { rev, doc } = await get(queryPath(`/docs/${encodeURIComponent(requireText('doc', p.doc))}`, { project: p.project }));
      const fullText = doc.bodyMarkdown || '';
      return {
        ...list(rev, `Doc ${doc.projectKey}/${doc.slug}: ${short(doc.title)}`, lines(fullText)),
        fullText,
        linePage: true,
        keys: [doc.id],
        count: 1,
      };
    }
    case 'doc_upsert': {
      if (!p.doc) requireText('project', p.project);
      const body = { ...pick(p, ['title', 'slug', 'pinned']), bodyMarkdown: p.body };
      if (Object.values(body).every(value => value === undefined)) {
        throw new Error('No document changes supplied; send a field to update.');
      }
      if (!p.doc) body.title = requireText('title', p.title);
      const { rev, doc, created } = await write('PUT', '/docs', { ...body, project: p.project, doc: p.doc });
      record(rev, doc.id);
      return { heading: `${created ? 'Created' : 'Updated'} doc ${doc.projectKey}/${doc.slug}: ${short(doc.title)} (rev ${rev}).` };
    }
    default:
      throw new Error(`Unknown action ${JSON.stringify(action)}; send an action from the gr8r schema.`);
  }
}

function sessionClient(manager, transports, signal, override) {
  const sessionId = manager.getSessionId().trim() || undefined;
  const agent = override ?? resolveSessionAgent({ name: manager.getSessionName(), id: sessionId }) ?? null;
  return new Gr8rClient({ agent, sessionId, signal, transports });
}

export async function activeTasks(project, manager, transports) {
  const client = sessionClient(manager, transports);
  const { tasks } = await client.request('GET', queryPath('/tasks', { project, status: 'open', view: 'summary', sort: 'updated' }));
  return tasks.filter(t => t.claimedBy || t.status === 'progress').sort((a, b) => Boolean(b.claimedBy) - Boolean(a.claimedBy));
}

export async function taskDetails(key, manager, transports) {
  return formatTaskDetail(await sessionClient(manager, transports).request('GET', taskPath(key)));
}

export async function runAction(args, manager, signal, record, transports) {
  return executeAction(args, sessionClient(manager, transports, signal, args.agent), record);
}
