import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringEnum } from '@earendil-works/pi-ai';
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead, truncateToVisualLines } from '@earendil-works/pi-coding-agent';
import { replaceControlCharacters, stripTerminalSequences, Text, TruncatedText } from '@earendil-works/pi-tui';
import { Gr8rTransports } from '../cli/transports.js';
import { branchEntries, registerRecovery } from './gr8r-recovery.js';
import { keyPattern, short, TASK_BODY_FIELDS } from './gr8r-shared.js';

const PAGE_SIZE = 25;
const taskFields = [...TASK_BODY_FIELDS, 'description'];
const receiptFields = ['commit', 'pr', 'verified'];
const mutationLabels = { text: 'Comment', comment: 'Comment', body: 'Document body', description: 'Description', appendDescription: 'Appended description' };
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

const cleanLine = text => replaceControlCharacters(stripTerminalSequences(text));
const cleanText = text => text.split('\n').map(cleanLine).join('\n');
const list = values => (Array.isArray(values) ? values.join(', ') : values);

function renderCall(args, theme) {
  const label = args.title || args.query;
  const target = [
    args.action,
    list(args.keys),
    args.project && `[${args.project}]`,
    args.doc,
    args.commentId,
    args.all ? 'all' : list(args.targets),
    label && `"${short(label)}"`,
    args.status,
    args.priority,
    args.assignee,
    args.force && 'force',
    args.ready && 'ready',
    args.unread && 'unread',
    args.offset && `offset ${args.offset}`,
  ];
  const title = theme.fg('toolTitle', theme.bold('gr8r'));
  return new TruncatedText(`${title} ${theme.fg('accent', short(cleanLine(target.filter(Boolean).join(' '))))}`);
}

function resultSummary(output, { action, count }, args) {
  const [heading, first] = output.split('\n', 2);
  if (action === 'task_view' && count > 1) return `${count} tasks`;
  if (count === 1 && first && !args.offset && ['task_view', 'task_update', 'task_done', 'task_cancel'].includes(action)) return short(first);
  return heading;
}

function renderResult(result, { expanded, isPartial }, theme, context) {
  const { isError } = context;
  if (!isError && isPartial) return new Text(theme.fg('warning', 'Running Gr8r…'), 0, 0);
  const output = cleanText(
    result.content
      .filter(part => part.type === 'text')
      .map(part => part.text)
      .join('\n'),
  );
  const color = isError ? 'error' : 'toolOutput';
  const payload = Object.entries(mutationLabels).filter(([field]) => typeof context.args?.[field] === 'string');
  if (expanded) {
    const sections = payload.map(([field, label]) => `${theme.fg('muted', `${label}:`)}\n${cleanText(context.args[field]) || '(empty)'}`);
    return new Text([theme.fg(color, output), ...sections].join('\n\n'), 0, 0);
  }

  const success = !isError && Object.hasOwn(actionFields, result.details?.action);
  const summary = success ? resultSummary(output, result.details, context.args) : output;
  const text = (success ? theme.fg('success', '✓ ') : '') + theme.fg(color, summary);
  const hint = new TruncatedText(theme.fg('muted', `(${context.keyHint('app.tools.expand', 'to expand')})`));
  let cached;
  return {
    invalidate() {
      cached = undefined;
    },
    render(width) {
      if (cached?.width === width) return cached.lines;
      const { visualLines, skippedCount } = truncateToVisualLines(text, success ? 2 : 10, width, 0, 'start');
      const lines = skippedCount || summary !== output || payload.length ? [...visualLines, ...hint.render(width)] : visualLines;
      cached = { width, lines };
      return lines;
    },
  };
}

async function quickView(args, ctx, transports) {
  const report = (text, type = 'info') => {
    if (ctx.hasUI) ctx.ui.notify(text, type);
    else if (type === 'info') console.log(text);
    else console.error(text);
  };
  const reportError = err => report(cleanLine(short(err.message ?? err)), 'error');
  const ref = args.trim();
  if (/\s/.test(ref)) return report('Usage: /gr8r [project|key]', 'warning');
  try {
    const { activeTasks, taskDetails } = await import('./gr8r-actions.js');
    const { chooseTask, showTask } = await import('./gr8r-view.js');
    const key = ref.toUpperCase();
    const read = async id => cleanText(await taskDetails(id, ctx.sessionManager, transports));
    if (keyPattern.test(key)) {
      const text = await read(key);
      if (ctx.hasUI) await showTask(ctx, text, false);
      else report(text);
      return;
    }
    const tasks = await activeTasks(ref || undefined, ctx.sessionManager, transports);
    const scope = ref ? `${cleanLine(key)} · ` : '';
    if (!tasks.length) return report(`${scope}No claimed or in-progress tasks`);
    const title = `${scope}Claimed or in progress (${tasks.length})`;
    const options = tasks.map(t => cleanLine(`${t.key} [${t.status}${t.claimedBy ? ` · ${short(t.claimedBy, 24)}` : ''}] ${short(t.title)}`));
    if (!ctx.hasUI) return report([title, ...options].join('\n'));
    let selected;
    while (true) {
      selected = await chooseTask(ctx, title, options, selected);
      if (!selected) return;
      const text = await read(tasks[options.indexOf(selected)].id).catch(reportError);
      if (text) await showTask(ctx, text, true);
    }
  } catch (err) {
    reportError(err);
  }
}

function discovery(pi) {
  let warned = false;
  const ensureDiscovery = (_event, ctx) => {
    const tools = pi.getAllTools();
    if (tools.find(tool => tool.name === 'gr8r')?.exposure !== 'deferred') return;
    const active = pi.getActiveTools();
    const gateway = name => tools.find(tool => tool.name === name && tool.exposure !== 'hidden' && tool.reachesTools);
    const search = gateway('tool_search');
    if ((search && active.includes('tool_search')) || (active.includes('codemode') && gateway('codemode'))) return;
    // Fitch Pi tracks deselection before the next prompt. Official Pi records it on the branch.
    const keepInactive =
      search?.deactivated ||
      branchEntries(ctx.sessionManager)
        .findLast(
          entry =>
            entry.type === 'message' &&
            entry.message.role === 'system' &&
            [entry.message.toolsRemoved, entry.message.toolsAdded].some(entries => entries?.some(tool => tool.name === 'tool_search')),
        )
        ?.message.toolsRemoved?.some(tool => tool.name === 'tool_search');
    if (search && !keepInactive) {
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
  const transports = new Gr8rTransports();
  pi.on('session_shutdown', async () => {
    let removals;
    try {
      transports.destroy();
      removals = await Promise.allSettled([...tempDirs].map(dir => rm(dir, { recursive: true, force: true })));
    } finally {
      tempDirs.clear();
    }
    const errors = removals.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Failed to remove temporary Gr8r output');
  });
  discovery(pi);
  registerRecovery(pi, transports);
  pi.registerCommand('gr8r', {
    description: 'View claimed or in-progress tasks by project or open a task by key',
    handler: (args, ctx) => quickView(args, ctx, transports),
  });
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
      'Track multiple requested outcomes with gr8r subtasks.',
    ],
    parameters,
    outputSchema,
    renderCall,
    renderResult,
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
        const { runAction } = await import('./gr8r-actions.js');
        const actionArgs = action === 'inbox' ? { ...args, limit: args.limit ?? PAGE_SIZE } : args;
        const result = await runAction(actionArgs, ctx.sessionManager, signal, record, transports);
        const { heading, rows = [], paged, linePage, total = rows.length, rowsOffset = 0 } = result;
        const offset = paged ? Math.min(args.offset ?? 0, total) : 0;
        const start = Math.max(0, offset - rowsOffset);
        const candidate = paged ? rows.slice(start, start + (args.limit ?? (linePage ? DEFAULT_MAX_LINES - 2 : PAGE_SIZE))) : rows;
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
        const page = !paged ? '' : shown.length ? ` [${offset + 1}-${next} of ${total}]` : ` [End of ${total}]`;
        const output = [heading + page, ...(cut.content ? [cut.content] : [])];
        if (next < total) {
          let saved = '';
          if (truncated) {
            signal?.throwIfAborted();
            const dir = await mkdtemp(join(tmpdir(), 'gr8r-'));
            tempDirs.add(dir);
            const file = join(dir, 'result.txt');
            await writeFile(file, `${heading}\n${result.fullText ?? rows.map(item => item.text).join('\n')}`, { mode: 0o600, signal });
            saved = `${total > rows.length ? 'Page' : 'Full output'}: ${file}.`;
          }
          const followup = `gr8r(${JSON.stringify({ ...args, offset: next })})`;
          const continuation = !paged ? '' : Buffer.byteLength(followup) <= 1500 ? `Continue with ${followup}.` : `Repeat this gr8r call with offset ${next}.`;
          output.push(`[${[continuation, saved].filter(Boolean).join(' ')}]`);
        }
        if (result.rev !== undefined) details.rev = result.rev;
        if (paged) {
          details.keys = result.keys ?? [...new Set(shown.map(item => item.key).filter(Boolean))];
          details.count = result.count ?? total;
        }
        const text = output.join('\n');
        const structuredContent = {
          ...details,
          text,
          ...(paged && next < total ? { nextOffset: next } : {}),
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
