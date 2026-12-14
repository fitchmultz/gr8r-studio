import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringEnum } from '@earendil-works/pi-ai';
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from '@earendil-works/pi-coding-agent';
import {
  formatTaskDetail,
  Gr8rClient,
  normalizeTaskStatus,
  projectArchiveNote,
  resolveSessionAgent,
  taskArchiveNote,
  taskReceiptOptions,
} from '../cli/gr8r.js';
import { stripHtml } from '../src/core/markdown.js';

const PAGE_SIZE = 25;
const taskFields = ['title', 'project', 'description', 'status', 'priority', 'assignee', 'parent', 'due', 'labels', 'deps', 'discoveredFrom', 'needsOwner'];
const receiptFields = ['commit', 'pr', 'verified'];
const paging = ['offset', 'limit'];
const actionFields = {
  status: [],
  inbox: ['project', 'unread', 'type', ...paging],
  projects: ['archived', ...paging],
  tasks: ['project', 'status', 'priority', 'assignee', 'parent', 'labels', 'ready', 'query', 'archived', ...paging],
  task_view: ['keys', ...paging],
  task_create: [...taskFields, 'subtasks', ...receiptFields],
  task_update: ['keys', ...taskFields, 'appendDescription', 'comment', ...receiptFields],
  task_done: ['keys', 'comment', 'needsOwner', ...receiptFields],
  task_cancel: ['keys', 'comment', 'needsOwner'],
  task_claim: ['keys', 'ttlMs', 'status', 'assignee', 'force'],
  task_release: ['keys', 'status'],
  comment_add: ['keys', 'text', 'needsOwner'],
  comment_update: ['keys', 'commentId', 'text', 'needsOwner'],
  subtask_done: ['keys', 'targets', 'all', 'note'],
  doc_view: ['doc', 'project', ...paging],
  doc_upsert: ['doc', 'project', 'title', 'slug', 'body', 'pinned'],
  search: ['query', ...paging],
};

const string = description => ({ type: 'string', description });
const flag = description => ({ type: 'boolean', description });
const strings = description => ({ type: 'array', items: { type: 'string' }, description });
const integer = (minimum, description) => ({ type: 'integer', minimum, description });
const parameters = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: StringEnum(Object.keys(actionFields)),
    keys: strings('Task keys or IDs. View, update, done, and cancel accept multiple; other task operations take one.'),
    agent: string('Override the agent name; defaults to the current Pi session.'),
    project: string('Project key or ID; tasks also accepts comma-separated project keys.'),
    title: string('Task or document title.'),
    description: string('Task description in Markdown.'),
    appendDescription: string('Markdown to append to a task description.'),
    status: string('Task status; use open or comma-separated statuses to filter tasks.'),
    priority: string('Task priority.'),
    assignee: string('Workspace member or me; use none to clear.'),
    parent: string('Parent task key; use none to clear.'),
    due: string('Due date (YYYY-MM-DD); use none to clear.'),
    labels: strings('Workspace label names or IDs. Replaces labels on task_update.'),
    deps: strings('Dependency task keys. Replaces dependencies on task_update.'),
    discoveredFrom: string('Task key where this follow-up was discovered.'),
    subtasks: strings('Initial subtask titles for task_create.'),
    commit: string('Commit SHA for the verification receipt.'),
    pr: string('Pull request URL or reference for the verification receipt.'),
    verified: string('What was verified, for the verification receipt.'),
    comment: string('Comment to post with a task change.'),
    needsOwner: flag('Flag this update for the owner; false clears the flag on an edited comment.'),
    ttlMs: integer(1, 'Claim duration in milliseconds (default 4 hours).'),
    force: flag('Claim even if blocked or already claimed.'),
    text: string('Comment text.'),
    commentId: string('ID from task_view.'),
    targets: strings('Subtask IDs, 1-based indices, or exact titles.'),
    all: flag('Complete every incomplete subtask.'),
    note: string('Note to record on each completed subtask.'),
    doc: string('Document ID, slug, or exact title.'),
    slug: string('Document slug.'),
    body: string('Document body in Markdown.'),
    pinned: flag('Pin or unpin the document.'),
    query: string('Text to search for.'),
    archived: flag('Include archived projects or tasks.'),
    unread: flag('Show only unread Inbox notifications.'),
    type: string('Inbox notification type.'),
    ready: flag('Show only ready tasks.'),
    offset: integer(0, 'Zero-based item offset, or line offset for task_view and doc_view (default 0).'),
    limit: integer(1, `Items per page (default ${PAGE_SIZE}), or lines for task_view and doc_view (default ${DEFAULT_MAX_LINES - 2}).`),
  },
};

const outputSchema = {
  description: 'Successful Gr8r result. Failed calls reject in scripts, including batches that partly applied.',
  type: 'object',
  additionalProperties: false,
  required: ['action', 'keys', 'count', 'text'],
  properties: {
    action: parameters.properties.action,
    rev: integer(0, 'Workspace revision when available.'),
    keys: strings('Affected or displayed task, project, or document identifiers.'),
    count: integer(0, 'Total matches for paged results, or confirmed changes for mutations.'),
    text: string('The result or error shown to the caller.'),
    nextOffset: integer(0, 'Offset for the next page when more results are available.'),
  },
};

const pick = (args, fields) => Object.fromEntries(fields.filter(field => args[field] !== undefined).map(field => [field, args[field]]));
const isBlank = value => typeof value !== 'string' || !value.trim();
const taskPath = key => `/tasks/${encodeURIComponent(key)}`;
const PREVIEW_LENGTH = 160;
const singleLine = value =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
// In Unicode mode this removes only unpaired halves at a cut, not intact pairs.
const clip = (text, length) => (text.length > length ? `${text.slice(0, length - 1)}…` : text).replace(/\p{Surrogate}/gu, '');
const short = (value, length = PREVIEW_LENGTH) => clip(singleLine(value), length);

// Lowercasing can expand a character (İ → i plus combining dot). Recover both original boundaries.
function originalRange(text, index, length) {
  let from = 0;
  let to = 0;
  let folded = 0;
  for (const char of text) {
    folded += char.toLowerCase().length;
    to += char.length;
    if (folded <= index) from = to;
    if (folded >= index + length) break;
  }
  return [from, to];
}

function searchExcerpt(value, needle) {
  if (!value) return '';
  // Match the same field as searchWorkspace before folding whitespace for the one-line preview.
  const lower = value.toLowerCase();
  const index = lower.indexOf(needle);
  if (index < 0) return '';
  const text = singleLine(value);
  if (text.length <= PREVIEW_LENGTH) return text;
  const [from, to] = lower.length === value.length ? [index, index + needle.length] : originalRange(value, index, needle.length);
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
  const body = pick(
    p,
    taskFields.filter(field => field !== 'description'),
  );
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

function taskSearchLine(t, needle) {
  if (t.key.toLowerCase().includes(needle)) return taskLine(t);
  const title = searchExcerpt(t.title, needle);
  if (title) return taskLine(t, title);
  const line = taskLine(t);
  const description = searchExcerpt(stripHtml(t.desc), needle);
  if (description) return `${line} — ${description}`;
  for (const pr of t.prs || []) {
    const ref = `${pr.repo}#${pr.number}`;
    const reference = searchExcerpt(ref, needle);
    if (reference) return `${line} — ${reference}`;
    const excerpt = searchExcerpt(pr.title, needle) || searchExcerpt(pr.headRef, needle);
    if (excerpt) return `${line} — ${short(ref)}: ${excerpt}`;
  }
  return line;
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
      const { rev, unreadCount, notifications } = await get(queryPath('/inbox', pick(p, ['project', 'unread', 'type'])));
      return list(
        rev,
        `Inbox (${unreadCount} unread)`,
        notifications.map(n =>
          row(
            `${n.id} [${n.read ? 'read' : 'unread'}] ${n.taskKey || n.projectKey || 'Workspace'}: ${short(n.text)}${n.snippet ? ` — ${short(n.snippet)}` : ''}`,
            n.taskKey,
          ),
        ),
      );
    }
    case 'search': {
      const query = requireText('query', p.query);
      const needle = query.toLowerCase();
      const { rev, tasks, projects, docs, people, comments, files } = await get(queryPath('/search', { q: query }));
      return list(rev, 'Search results', [
        ...tasks.map(t => row(`Task ${taskSearchLine(t, needle)}`, t.key)),
        ...projects.map(proj => row(`Project ${proj.key}: ${short(proj.name)}`, proj.key)),
        ...docs.map(doc => row(`Doc ${doc.projectKey}/${doc.slug}: ${short(doc.title)}`, doc.id)),
        ...people.map(person => row(`Person ${person.id}: ${short(person.name)}`, person.id)),
        ...comments.map(c => row(`Comment ${c.id} on ${c.taskKey}: ${searchExcerpt(c.text, needle) || short(c.text)}`, c.taskKey)),
        ...files.map(f => row(`File ${f.id}: ${short(f.name)}`, f.taskKey)),
      ]);
    }
    case 'task_view': {
      const byId = new Map();
      for (const ref of keys()) {
        const view = await get(taskPath(ref));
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
      return { heading: `Created ${taskLine(task)} (rev ${rev}).` };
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
        rows.push(row(taskLine(task)));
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
      return { heading: `${claim ? 'Claimed' : 'Released'} ${taskLine(task)}${claim ? ` for ${short(task.claimedBy)}` : ''} (rev ${rev}).` };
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
      return {
        rev,
        heading: `Completed ${results.length} subtask${results.length === 1 ? '' : 's'} on ${task.key} (${task.subtaskDoneCount}/${task.subtaskCount} done).`,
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

function discovery(pi) {
  let warned = false;
  const ensureDiscovery = (_event, ctx) => {
    const tools = pi.getAllTools();
    if (tools.find(tool => tool.name === 'gr8r')?.exposure !== 'deferred') return;
    const active = pi.getActiveTools();
    const canReach = name => tools.some(tool => tool.name === name && tool.exposure !== 'hidden' && tool.reachesTools);
    if (['tool_search', 'codemode'].some(name => active.includes(name) && canReach(name))) return;
    const removed = ctx.sessionManager
      .getBranch()
      .findLast(
        entry =>
          entry.type === 'message' &&
          entry.message.role === 'system' &&
          [entry.message.toolsRemoved, entry.message.toolsAdded].some(entries => entries?.some(tool => tool.name === 'tool_search')),
      )
      ?.message.toolsRemoved?.some(tool => tool.name === 'tool_search');
    if (!removed && canReach('tool_search')) {
      pi.setActiveTools([...active, 'tool_search']);
    } else if (!warned) {
      warned = true;
      ctx.ui.notify('The gr8r tool is deferred. Enable tool_search or codemode to use it, or run the gr8r CLI.', 'warning');
    }
  };
  pi.on('session_start', ensureDiscovery);
  pi.on('session_tree', ensureDiscovery);
}

export default function gr8rExtension(pi) {
  const tempDirs = new Set();
  pi.on('session_shutdown', async () => {
    await Promise.all([...tempDirs].map(dir => rm(dir, { recursive: true, force: true })));
    tempDirs.clear();
  });
  discovery(pi);
  pi.registerTool({
    name: 'gr8r',
    label: 'Gr8r',
    exposure: 'deferred',
    description:
      'Read Gr8r Studio or apply targeted task, claim, comment, subtask, and document changes. Batch task changes run in order and stop on the first failure.',
    promptSnippet: 'Track personal projects, tasks, claims, comments, and docs in Gr8r Studio',
    promptGuidelines: [
      'Use gr8r for personal project work; use the WorkOS tracker for WorkOS work.',
      'Use gr8r task_view to find task keys, subtasks, and comment IDs before editing them.',
    ],
    parameters,
    outputSchema,
    async execute(_toolCallId, args, signal, _onUpdate, ctx) {
      const { action } = args;
      const details = { action, keys: [], count: 0 };
      const record = (rev, key) => {
        details.rev = rev;
        if (!details.keys.includes(key)) details.keys.push(key);
        details.count += 1;
      };
      try {
        signal?.throwIfAborted();
        if (Object.hasOwn(actionFields, action)) {
          const unexpected = Object.keys(args).find(field => !['action', 'agent', ...actionFields[action]].includes(field));
          if (unexpected) throw new Error(`${unexpected} does not apply to ${action}; omit it or choose another action.`);
        }
        const manager = ctx.sessionManager;
        const sessionId = manager.getSessionId().trim() || undefined;
        const agent = args.agent ?? resolveSessionAgent({ name: manager.getSessionName(), file: manager.getSessionFile(), id: sessionId });
        const client = new Gr8rClient({ agent, sessionId, signal });
        const result = await executeAction(args, client, record);
        const { heading, rows = [], paged, linePage } = result;
        const offset = paged ? Math.min(args.offset ?? 0, rows.length) : 0;
        const end = paged ? Math.min(offset + (args.limit ?? (linePage ? DEFAULT_MAX_LINES - 2 : PAGE_SIZE)), rows.length) : rows.length;
        const candidate = rows.slice(offset, end);
        const cut = candidate.length
          ? truncateHead(candidate.map(item => item.text).join('\n'), {
              maxLines: DEFAULT_MAX_LINES - 2,
              maxBytes: DEFAULT_MAX_BYTES - Buffer.byteLength(heading) - 2048,
            })
          : { content: '', truncated: false, outputLines: 0 };
        // Pi counts physical lines, excluding an empty string or a final blank row.
        const shown = cut.truncated ? candidate.slice(0, cut.outputLines) : candidate;
        const next = offset + shown.length;
        const truncated = cut.truncated;
        const page = !paged ? '' : shown.length ? ` [${offset + 1}-${next} of ${rows.length}]` : ` [End of ${rows.length}]`;
        const output = [heading + page, ...(cut.content ? [cut.content] : [])];
        if (next < rows.length) {
          let saved = '';
          if (truncated) {
            signal?.throwIfAborted();
            const dir = await mkdtemp(join(tmpdir(), 'gr8r-'));
            tempDirs.add(dir);
            const file = join(dir, 'result.txt');
            await writeFile(file, `${heading}\n${result.fullText ?? rows.map(item => item.text).join('\n')}`, { mode: 0o600, signal });
            saved = `Full output: ${file}.`;
          }
          const followup = `gr8r(${JSON.stringify({ ...args, offset: next })})`;
          const continuation = !paged ? '' : Buffer.byteLength(followup) <= 1500 ? `Continue with ${followup}.` : `Repeat this gr8r call with offset ${next}.`;
          output.push(`[${[continuation, saved].filter(Boolean).join(' ')}]`);
        }
        if (result.rev !== undefined) details.rev = result.rev;
        if (paged) {
          details.keys = result.keys ?? [...new Set(shown.map(item => item.key).filter(Boolean))];
          details.count = result.count ?? rows.length;
        }
        const text = output.join('\n');
        const structuredContent = {
          ...details,
          text,
          ...(paged && next < rows.length ? { nextOffset: next } : {}),
        };
        return { content: [{ type: 'text', text }], details, structuredContent };
      } catch (err) {
        const applied = details.count
          ? `${details.count} change(s) applied: ${short(details.keys.join(', '), 400)}.`
          : err?.outcomeUnknown
            ? 'No changes confirmed.'
            : 'No changes made.';
        const uncertain = err?.outcomeUnknown ? ' The last write has an unknown outcome; inspect state before retrying.' : '';
        const hint =
          err?.outcomeUnknown || details.count || (action === 'task_claim' && err?.status === 409)
            ? action.startsWith('doc_')
              ? 'Use gr8r with action "doc_view" to check the document.'
              : 'Use gr8r with action "task_view" to check the affected tasks.'
            : err?.status || isTransportError(err)
              ? 'Check task or project keys with gr8r search, or check connectivity with gr8r status.'
              : 'Correct the inputs and call gr8r again if still needed.';
        const problem = signal?.aborted ? 'Cancelled' : short(err?.message ?? err, 500);
        const text = `${action} failed: ${problem}\n${applied}${uncertain}\n${hint}`;
        // Codemode rejects failed calls only when there is no structured payload.
        return { isError: true, content: [{ type: 'text', text }], details };
      }
    },
  });
}

function isTransportError(err) {
  return err?.code || err?.message?.startsWith('Failed to obtain token') || err?.message?.includes('GR8R_TOKEN');
}
