import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringEnum } from '@earendil-works/pi-ai';
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead, truncateToVisualLines } from '@earendil-works/pi-coding-agent';
import { replaceControlCharacters, stripTerminalSequences, Text, TruncatedText } from '@earendil-works/pi-tui';
import { Gr8rTransports } from '../cli/transports.js';
import { branchEntries, registerRecovery } from './gr8r-recovery.js';
import { keyPattern, short, TASK_BODY_FIELDS } from './gr8r-shared.js';

/**
 * @typedef {import('@earendil-works/pi-coding-agent').ExtensionContext} ExtensionContext
 * @typedef {import('@earendil-works/pi-coding-agent').Theme} Theme
 * @typedef {import('@earendil-works/pi-coding-agent').ToolExposure} PiToolExposure
 * @typedef {import('@earendil-works/pi-coding-agent').ToolRenderResultOptions} ToolRenderResultOptions
 * @typedef {import('@earendil-works/pi-tui').Component} Component
 * @typedef {import('./gr8r-actions.js').ActionResult} ActionResult
 * @typedef {import('./gr8r-actions.js').Gr8rActionArgs} Gr8rActionArgs
 * @typedef {import('./gr8r-actions.js').SessionManagerLike} SessionManagerLike
 * @typedef {import('./gr8r-recovery.js').RecoverySessionManager} RecoverySessionManager
 * @typedef {import('./gr8r-view.js').TaskViewContext} TaskViewContext
 * @typedef {Record<string, unknown>} JsonRecord
 * @typedef {{
 *   action: string;
 *   rev?: number | undefined;
 *   keys: string[];
 *   count: number;
 * }} Gr8rToolDetails
 * @typedef {Gr8rToolDetails & {
 *   text: string;
 *   nextOffset?: number | undefined;
 * }} Gr8rStructuredResult
 * @typedef {{
 *   isError?: boolean | undefined;
 *   content: Array<{ type: 'text'; text: string }>;
 *   details: Gr8rToolDetails;
 *   structuredContent?: Gr8rStructuredResult | undefined;
 * }} Gr8rToolResult
 * @typedef {{
 *   isError?: boolean | undefined;
 *   args?: JsonRecord | undefined;
 *   keyHint: (keybinding: 'app.tools.expand', description: string) => string;
 * }} Gr8rRenderContext
 * @typedef {{
 *   name: string;
 *   exposure?: string | undefined;
 *   reachesTools?: unknown;
 *   deactivated?: boolean | undefined;
 * }} ExtensionToolInfo
 * @typedef {{
 *   name: string;
 *   label: string;
 *   exposure: PiToolExposure;
 *   description: string;
 *   promptSnippet: string;
 *   promptGuidelines: string[];
 *   parameters: JsonRecord;
 *   outputSchema: JsonRecord;
 *   renderCall: (args: unknown, theme: Theme) => Component;
 *   renderResult: (result: unknown, options: ToolRenderResultOptions, theme: Theme, context: Gr8rRenderContext) => Component;
 *   execute: (toolCallId: string, args: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => Promise<Gr8rToolResult>;
 * }} Gr8rRegisteredTool
 * @typedef {{
 *   description: string;
 *   handler: (args: string, ctx: unknown) => Promise<void>;
 * }} Gr8rRegisteredCommand
 * @typedef {{
 *   on: (event: string, handler: (event: unknown, ctx: { sessionManager: RecoverySessionManager; ui?: { notify: (message: string, type?: 'info' | 'warning' | 'error') => void } | undefined }) => Promise<void> | void) => unknown;
 *   appendEntry: (customType: string, data?: unknown) => void;
 *   events: {
 *     on: (channel: string, handler: (data: unknown) => void) => () => void;
 *   };
 *   registerCommand: (name: string, command: Gr8rRegisteredCommand) => void;
 *   registerTool: (tool: Gr8rRegisteredTool) => void;
 *   getAllTools: () => ExtensionToolInfo[];
 *   getActiveTools: () => string[];
 *   setActiveTools: (toolNames: string[]) => void;
 * }} Gr8rExtensionAPI
 */

const PAGE_SIZE = 25;
const taskFields = [...TASK_BODY_FIELDS, 'description'];
const receiptFields = ['commit', 'pr', 'verified'];
/** @type {Record<string, string>} */
const mutationLabels = {
  text: 'Comment',
  comment: 'Comment',
  body: 'Document body',
  description: 'Description',
  appendDescription: 'Appended description',
};
const paging = ['offset', 'limit'];
/** @type {Record<string, string[]>} */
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

/** @param {string} description */
const stringSchema = description => ({ type: 'string', description });
/** @param {string} description */
const flagSchema = description => ({ type: 'boolean', description });
/** @param {string} description */
const stringsSchema = description => ({ type: 'array', items: { type: 'string' }, description });
/** @param {number} minimum @param {string} description */
const integerSchema = (minimum, description) => ({ type: 'integer', minimum, description });

/** @type {unknown} */
const actionEnum = StringEnum(Object.keys(actionFields));

/** @type {JsonRecord} */
const parameters = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: actionEnum,
    keys: stringsSchema('Task keys or IDs. View, update, done, and cancel accept multiple; other task operations take one.'),
    agent: stringSchema('Override the agent name; defaults to the current Pi session.'),
    project: stringSchema('Project key or ID; tasks also accepts comma-separated project keys.'),
    title: stringSchema('Task or document title.'),
    description: stringSchema('Task description in Markdown.'),
    appendDescription: stringSchema('Markdown to append to a task description.'),
    status: stringSchema('Task status; use open or comma-separated statuses to filter tasks.'),
    priority: stringSchema('Task priority.'),
    assignee: stringSchema('Workspace member or me; use none to clear.'),
    parent: stringSchema('Parent task key; use none to clear.'),
    due: stringSchema('Due date (YYYY-MM-DD); use none to clear.'),
    labels: stringsSchema('Workspace label names or IDs. Replaces labels on task_update.'),
    deps: stringsSchema('Dependency task keys. Replaces dependencies on task_update.'),
    discoveredFrom: stringSchema('Task key where this follow-up was discovered.'),
    subtasks: stringsSchema('Initial subtask titles for task_create.'),
    commit: stringSchema('Commit SHA for the verification receipt.'),
    pr: stringSchema('Pull request URL or reference for the verification receipt.'),
    verified: stringSchema('What was verified, for the verification receipt.'),
    comment: stringSchema('Comment to post with a task change.'),
    needsOwner: flagSchema('Flag this update for the owner; false clears the flag on an edited comment.'),
    ttlMs: integerSchema(1, 'Claim duration in milliseconds (default 4 hours).'),
    force: flagSchema('Claim even if blocked or already claimed.'),
    text: stringSchema('Comment text.'),
    commentId: stringSchema('ID from task_view.'),
    targets: stringsSchema('Subtask IDs, 1-based indices, or exact titles.'),
    all: flagSchema('Complete every incomplete subtask.'),
    note: stringSchema('Note to record on each completed subtask.'),
    doc: stringSchema('Document ID, slug, or exact title.'),
    slug: stringSchema('Document slug.'),
    body: stringSchema('Document body in Markdown.'),
    pinned: flagSchema('Pin or unpin the document.'),
    query: stringSchema('Text to search for.'),
    archived: flagSchema('Include archived projects or tasks.'),
    unread: flagSchema('Show only unread Inbox notifications.'),
    type: stringSchema('Inbox notification type.'),
    ready: flagSchema('Show only ready tasks.'),
    offset: integerSchema(0, 'Zero-based item offset, or line offset for task_view and doc_view (default 0).'),
    limit: integerSchema(1, `Items per page (default ${PAGE_SIZE}), or lines for task_view and doc_view (default ${DEFAULT_MAX_LINES - 2}).`),
  },
};

/** @type {JsonRecord} */
const outputSchema = {
  description: 'Successful Gr8r result. Failed calls reject in scripts, including batches that partly applied.',
  type: 'object',
  additionalProperties: false,
  required: ['action', 'keys', 'count', 'text'],
  properties: {
    action: actionEnum,
    rev: integerSchema(0, 'Workspace revision when available.'),
    keys: stringsSchema('Affected or displayed task, project, or document identifiers.'),
    count: integerSchema(0, 'Total matches for paged results, or confirmed changes for mutations.'),
    text: stringSchema('The result or error shown to the caller.'),
    nextOffset: integerSchema(0, 'Offset for the next page when more results are available.'),
  },
};

/**
 * @param {unknown} value
 * @returns {value is JsonRecord}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is (...args: unknown[]) => unknown}
 */
function isCallable(value) {
  return typeof value === 'function';
}

/**
 * @param {string | undefined} value
 * @returns {value is string}
 */
function isNonEmptyString(value) {
  return value !== undefined && value !== '';
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @returns {string | undefined}
 */
function optStr(record, key) {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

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
 * @returns {number | undefined}
 */
function optNum(record, key) {
  const value = record[key];
  return typeof value === 'number' ? value : undefined;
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
 * @param {string} text
 * @returns {string}
 */
const cleanLine = text => replaceControlCharacters(stripTerminalSequences(text));

/**
 * @param {string} text
 * @returns {string}
 */
const cleanText = text => text.split('\n').map(cleanLine).join('\n');

/**
 * @param {unknown} values
 * @returns {string}
 */
function formatList(values) {
  if (Array.isArray(values)) {
    return values.filter(item => typeof item === 'string').join(', ');
  }
  return typeof values === 'string' ? values : '';
}

/**
 * @param {JsonRecord} args
 * @returns {string[]}
 */
function buildCallFlagParts(args) {
  const offset = optNum(args, 'offset');
  return [
    optStr(args, 'status') ?? '',
    optStr(args, 'priority') ?? '',
    optStr(args, 'assignee') ?? '',
    args.force === true ? 'force' : '',
    args.ready === true ? 'ready' : '',
    args.unread === true ? 'unread' : '',
    offset !== undefined && offset !== 0 ? `offset ${offset}` : '',
  ];
}

/**
 * @param {JsonRecord} args
 * @returns {string[]}
 */
function buildCallTargetParts(args) {
  const titleVal = optStr(args, 'title');
  const queryVal = optStr(args, 'query');
  const label = isNonEmptyString(titleVal) ? titleVal : queryVal;
  const project = optStr(args, 'project');
  return [
    optStr(args, 'action') ?? '',
    formatList(args.keys),
    isNonEmptyString(project) ? `[${project}]` : '',
    optStr(args, 'doc') ?? '',
    optStr(args, 'commentId') ?? '',
    args.all === true ? 'all' : formatList(args.targets),
    isNonEmptyString(label) ? `"${short(label)}"` : '',
    ...buildCallFlagParts(args),
  ];
}

/**
 * @param {unknown} rawArgs
 * @param {Theme} theme
 * @returns {Component}
 */
function renderCall(rawArgs, theme) {
  const args = isRecord(rawArgs) ? rawArgs : {};
  const target = buildCallTargetParts(args).filter(part => part !== '');
  const title = theme.fg('toolTitle', theme.bold('gr8r'));
  return new TruncatedText(`${title} ${theme.fg('accent', short(cleanLine(target.join(' '))))}`);
}

/**
 * @param {string} output
 * @param {string} action
 * @param {number} count
 * @param {JsonRecord | undefined} args
 * @returns {string}
 */
function resultSummary(output, action, count, args) {
  const [heading = '', first = ''] = output.split('\n', 2);
  if (action === 'task_view' && count > 1) {
    return `${count} tasks`;
  }
  const offset = args ? optNum(args, 'offset') : undefined;
  const hasOffset = offset !== undefined && offset !== 0;
  if (count === 1 && first !== '' && !hasOffset && ['task_view', 'task_update', 'task_done', 'task_cancel'].includes(action)) {
    return short(first);
  }
  return heading;
}

/**
 * @param {JsonRecord} result
 * @returns {string}
 */
function extractResultText(result) {
  const content = Array.isArray(result.content) ? result.content : [];
  return cleanText(
    content
      .filter(part => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
      .map(part => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
      .join('\n'),
  );
}

/**
 * @param {unknown} rawResult
 * @param {ToolRenderResultOptions} options
 * @param {Theme} theme
 * @param {Gr8rRenderContext} context
 * @returns {Component}
 */
function renderResult(rawResult, { expanded, isPartial }, theme, context) {
  const isError = context.isError === true;
  if (!isError && isPartial) {
    return new Text(theme.fg('warning', 'Running Gr8r…'), 0, 0);
  }
  const result = isRecord(rawResult) ? rawResult : {};
  const output = extractResultText(result);
  const color = isError ? 'error' : 'toolOutput';
  const contextArgs = isRecord(context.args) ? context.args : undefined;
  const payload = Object.entries(mutationLabels).filter(([field]) => contextArgs !== undefined && typeof contextArgs[field] === 'string');
  if (expanded) {
    const sections = payload.map(([field, label]) => {
      const cleaned = cleanText(contextArgs ? (optStr(contextArgs, field) ?? '') : '');
      return `${theme.fg('muted', `${label}:`)}\n${cleaned !== '' ? cleaned : '(empty)'}`;
    });
    return new Text([theme.fg(color, output), ...sections].join('\n\n'), 0, 0);
  }

  const details = isRecord(result.details) ? result.details : undefined;
  const detailAction = details ? optStr(details, 'action') : undefined;
  const detailCount = details ? (optNum(details, 'count') ?? 0) : 0;
  const success = !isError && detailAction !== undefined && Object.hasOwn(actionFields, detailAction);
  const summary = success ? resultSummary(output, detailAction, detailCount, contextArgs) : output;
  const text = (success ? theme.fg('success', '✓ ') : '') + theme.fg(color, summary);
  const hint = new TruncatedText(theme.fg('muted', `(${context.keyHint('app.tools.expand', 'to expand')})`));
  /** @type {{ width: number; lines: string[] } | undefined} */
  let cached;
  return {
    invalidate() {
      cached = undefined;
    },
    render(width) {
      if (cached?.width === width) {
        return cached.lines;
      }
      const { visualLines, skippedCount } = truncateToVisualLines(text, success ? 2 : 10, width, 0, 'start');
      const lines = skippedCount > 0 || summary !== output || payload.length > 0 ? [...visualLines, ...hint.render(width)] : [...visualLines];
      cached = { width, lines };
      return lines;
    },
  };
}

/**
 * @param {unknown} rawCtx
 * @returns {SessionManagerLike}
 */
function extractSessionManager(rawCtx) {
  const ctx = isRecord(rawCtx) ? rawCtx : {};
  const manager = isRecord(ctx.sessionManager) ? ctx.sessionManager : {};
  const getSessionId = manager.getSessionId;
  const getSessionName = manager.getSessionName;
  return {
    getSessionId: () => {
      if (isCallable(getSessionId)) {
        const result = getSessionId.call(manager);
        if (typeof result === 'string') {
          return result;
        }
      }
      return '';
    },
    getSessionName: () => {
      if (isCallable(getSessionName)) {
        const result = getSessionName.call(manager);
        if (typeof result === 'string') {
          return result;
        }
      }
      return;
    },
  };
}

/**
 * @param {unknown} rawCtx
 * @returns {TaskViewContext}
 */
function extractViewContext(rawCtx) {
  const ctx = isRecord(rawCtx) ? rawCtx : {};
  const rawMode = optStr(ctx, 'mode');
  /** @type {ExtensionContext['mode']} */
  const mode = rawMode === 'tui' || rawMode === 'rpc' || rawMode === 'json' || rawMode === 'print' ? rawMode : 'print';
  const ui = isRecord(ctx.ui) ? ctx.ui : {};
  const selectFn = ui.select;
  const customFn = ui.custom;
  return {
    mode,
    ui: {
      select: async (title, options) => {
        if (isCallable(selectFn)) {
          const res = await selectFn.call(ui, title, options);
          return typeof res === 'string' ? res : undefined;
        }
        return;
      },
      custom: async (factory, opts) => {
        if (isCallable(customFn)) {
          const res = await customFn.call(ui, factory, opts);
          return typeof res === 'string' ? res : undefined;
        }
        return;
      },
    },
  };
}

/**
 * @param {unknown} rawCtx
 * @param {string} text
 * @param {'info' | 'warning' | 'error'} [type]
 * @returns {void}
 */
function notifyOrLog(rawCtx, text, type = 'info') {
  const ctx = isRecord(rawCtx) ? rawCtx : {};
  const ui = isRecord(ctx.ui) ? ctx.ui : undefined;
  const notify = ui?.notify;
  if (ctx.hasUI === true && isCallable(notify)) {
    notify.call(ui, text, type);
    return;
  }
  if (type === 'info') {
    console.log(text);
  } else {
    console.error(text);
  }
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function errToText(err) {
  if (err instanceof Error) {
    return err.message;
  }
  if (isRecord(err) && typeof err.message === 'string') {
    return err.message;
  }
  return short(err);
}

/**
 * @param {TaskViewContext} viewCtx
 * @param {string} title
 * @param {import('./gr8r-actions.js').ActiveTaskSummary[]} tasks
 * @param {string[]} options
 * @param {(id: string) => Promise<string>} read
 * @param {(err: unknown) => void} reportError
 * @returns {Promise<void>}
 */
async function runTaskPickerLoop(viewCtx, title, tasks, options, read, reportError) {
  const { chooseTask, showTask } = await import('./gr8r-view.js');
  /** @type {string | undefined} */
  let selected;
  for (;;) {
    selected = await chooseTask(viewCtx, title, options, selected);
    if (!isNonEmptyString(selected)) {
      return;
    }
    const chosenTask = tasks[options.indexOf(selected)];
    if (!chosenTask) {
      return;
    }
    const text = await read(chosenTask.id).catch((/** @type {unknown} */ err) => {
      reportError(err);
      return '';
    });
    if (text !== '') {
      await showTask(viewCtx, text, true);
    }
  }
}

/**
 * @param {string} args
 * @param {unknown} rawCtx
 * @param {Gr8rTransports} transports
 * @returns {Promise<void>}
 */
async function quickView(args, rawCtx, transports) {
  const ctx = isRecord(rawCtx) ? rawCtx : {};
  const hasUI = ctx.hasUI === true;
  /** @param {unknown} err */
  const reportError = err => {
    notifyOrLog(rawCtx, cleanLine(short(errToText(err))), 'error');
  };
  const ref = args.trim();
  if (/\s/.test(ref)) {
    notifyOrLog(rawCtx, 'Usage: /gr8r [project|key]', 'warning');
    return;
  }
  try {
    const { activeTasks, taskDetails } = await import('./gr8r-actions.js');
    const { showTask } = await import('./gr8r-view.js');
    const manager = extractSessionManager(rawCtx);
    const viewCtx = extractViewContext(rawCtx);
    const key = ref.toUpperCase();
    /** @param {string} id */
    const read = async id => cleanText(await taskDetails(id, manager, transports));
    if (keyPattern.test(key)) {
      const text = await read(key);
      if (hasUI) {
        await showTask(viewCtx, text, false);
      } else {
        notifyOrLog(rawCtx, text);
      }
      return;
    }
    const tasks = await activeTasks(ref !== '' ? ref : undefined, manager, transports);
    const scope = ref !== '' ? `${cleanLine(key)} · ` : '';
    if (tasks.length === 0) {
      notifyOrLog(rawCtx, `${scope}No claimed or in-progress tasks`);
      return;
    }
    const title = `${scope}Claimed or in progress (${tasks.length})`;
    const options = tasks.map(t => cleanLine(`${t.key} [${t.status}${t.claimedBy !== '' ? ` · ${short(t.claimedBy, 24)}` : ''}] ${short(t.title)}`));
    if (!hasUI) {
      notifyOrLog(rawCtx, [title, ...options].join('\n'));
      return;
    }
    await runTaskPickerLoop(viewCtx, title, tasks, options, read, reportError);
  } catch (err) {
    reportError(err);
  }
}

/**
 * @param {unknown} entries
 * @returns {boolean}
 */
function hasToolSearchInList(entries) {
  return Array.isArray(entries) && entries.some(tool => isRecord(tool) && tool.name === 'tool_search');
}

/**
 * @param {RecoverySessionManager} manager
 * @returns {boolean}
 */
function wasToolSearchRemoved(manager) {
  const lastEntry = branchEntries(manager).findLast(entry => {
    if (!isRecord(entry) || entry.type !== 'message' || !isRecord(entry.message) || entry.message.role !== 'system') {
      return false;
    }
    return hasToolSearchInList(entry.message.toolsRemoved) || hasToolSearchInList(entry.message.toolsAdded);
  });
  return isRecord(lastEntry) && isRecord(lastEntry.message) && hasToolSearchInList(lastEntry.message.toolsRemoved);
}

/**
 * @param {Gr8rExtensionAPI} pi
 * @returns {void}
 */
function discovery(pi) {
  let warned = false;
  /**
   * @param {unknown} _event
   * @param {{ sessionManager: RecoverySessionManager; ui?: { notify: (message: string, type?: 'info' | 'warning' | 'error') => void } | undefined }} ctx
   */
  const ensureDiscovery = (_event, ctx) => {
    const tools = pi.getAllTools();
    if (tools.find(tool => tool.name === 'gr8r')?.exposure !== 'deferred') {
      return;
    }
    const active = pi.getActiveTools();
    /** @param {string} name */
    const gateway = name => tools.find(tool => tool.name === name && tool.exposure !== 'hidden' && Boolean(tool.reachesTools));
    const search = gateway('tool_search');
    if ((search && active.includes('tool_search')) || (active.includes('codemode') && Boolean(gateway('codemode')))) {
      return;
    }
    // Fitch Pi tracks deselection before the next prompt. Official Pi records it on the branch.
    const keepInactive = search?.deactivated === true || wasToolSearchRemoved(ctx.sessionManager);
    if (search && !keepInactive) {
      pi.setActiveTools([...active, 'tool_search']);
    } else if (!warned) {
      warned = true;
      ctx.ui?.notify('The gr8r tool is deferred. Enable tool_search or codemode to use it, or run the gr8r CLI.', 'warning');
    }
  };
  pi.on('session_start', ensureDiscovery);
  pi.on('session_tree', ensureDiscovery);
}

/**
 * @param {unknown} rawArgs
 * @returns {Gr8rActionArgs}
 */
function parseToolArgs(rawArgs) {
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
 * @param {unknown} err
 * @returns {string | undefined}
 */
function readErrorCode(err) {
  if (err instanceof Error && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  if (isRecord(err) && typeof err.code === 'string') {
    return err.code;
  }
  return;
}

/**
 * @param {unknown} err
 * @returns {number | undefined}
 */
function readErrorStatus(err) {
  if (err instanceof Error && 'status' in err && typeof err.status === 'number') {
    return err.status;
  }
  if (isRecord(err)) {
    return optNum(err, 'status');
  }
  return;
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function readOutcomeUnknown(err) {
  if (err instanceof Error && 'outcomeUnknown' in err) {
    return err.outcomeUnknown === true;
  }
  return isRecord(err) && err.outcomeUnknown === true;
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isTransportError(err) {
  const code = readErrorCode(err);
  const message = errToText(err);
  return (code !== undefined && code !== '') || message.startsWith('Failed to obtain token') || message.includes('GR8R_TOKEN');
}

/**
 * @param {string} action
 * @param {Gr8rToolDetails} details
 * @param {unknown} err
 * @param {AbortSignal | undefined} signal
 * @returns {Gr8rToolResult}
 */
function buildErrorResult(action, details, err, signal) {
  const outcomeUnknown = readOutcomeUnknown(err);
  const status = readErrorStatus(err);

  let applied = 'No changes made.';
  if (details.count > 0) {
    applied = `${details.count} change(s) applied: ${short(details.keys.join(', '), 400)}.`;
  } else if (outcomeUnknown) {
    applied = 'No changes confirmed.';
  }
  const uncertain = outcomeUnknown ? ' The last write has an unknown outcome; inspect state before retrying.' : '';

  let hint = 'Correct the inputs and call gr8r again if still needed.';
  if (outcomeUnknown || details.count > 0 || (action === 'task_claim' && status === 409)) {
    hint = action.startsWith('doc_')
      ? 'Use gr8r with action "doc_view" to check the document.'
      : 'Use gr8r with action "task_view" to check the affected tasks.';
  } else if ((status !== undefined && status !== 0) || isTransportError(err)) {
    hint = 'Check task or project keys with gr8r search, or check connectivity with gr8r status.';
  }

  const problem = signal?.aborted === true ? 'Cancelled' : short(errToText(err), 500);
  const text = `${action} failed: ${problem}\n${applied}${uncertain}\n${hint}`;
  // Codemode rejects failed calls only when there is no structured payload.
  return { isError: true, content: [{ type: 'text', text }], details };
}

/**
 * @param {{
 *   result: ActionResult;
 *   rawArgs: JsonRecord;
 *   next: number;
 *   total: number;
 *   paged: boolean;
 *   truncated: boolean;
 *   signal: AbortSignal | undefined;
 *   tempDirs: Set<string>;
 * }} params
 * @returns {Promise<string>}
 */
async function buildContinuationLine({ result, rawArgs, next, total, paged, truncated, signal, tempDirs }) {
  const { heading, rows = [] } = result;
  let saved = '';
  if (truncated) {
    signal?.throwIfAborted();
    const dir = await mkdtemp(join(tmpdir(), 'gr8r-'));
    tempDirs.add(dir);
    const file = join(dir, 'result.txt');
    await writeFile(file, `${heading}\n${result.fullText ?? rows.map(item => item.text).join('\n')}`, { mode: 0o600, ...(signal ? { signal } : {}) });
    saved = `${total > rows.length ? 'Page' : 'Full output'}: ${file}.`;
  }
  const followup = `gr8r(${JSON.stringify({ ...rawArgs, offset: next })})`;
  let continuation = '';
  if (paged) {
    continuation = Buffer.byteLength(followup) <= 1500 ? `Continue with ${followup}.` : `Repeat this gr8r call with offset ${next}.`;
  }
  return `[${[continuation, saved].filter(part => part !== '').join(' ')}]`;
}

/**
 * @param {import('./gr8r-actions.js').ActionRow[]} candidate
 * @param {string} heading
 * @returns {{ content: string; truncated: boolean; shown: import('./gr8r-actions.js').ActionRow[] }}
 */
function truncatePageRows(candidate, heading) {
  if (candidate.length === 0) {
    return { content: '', truncated: false, shown: candidate };
  }
  const cut = truncateHead(candidate.map(item => item.text).join('\n'), {
    maxLines: DEFAULT_MAX_LINES - 2,
    maxBytes: DEFAULT_MAX_BYTES - Buffer.byteLength(heading) - 2048,
  });
  // Pi counts physical lines, excluding an empty string or a final blank row.
  return { content: cut.content, truncated: cut.truncated, shown: cut.truncated ? candidate.slice(0, cut.outputLines) : candidate };
}

/**
 * @param {boolean} paged
 * @param {number} offset
 * @param {number} next
 * @param {number} shownCount
 * @param {number} total
 * @returns {string}
 */
function formatPageBadge(paged, offset, next, shownCount, total) {
  if (!paged) {
    return '';
  }
  return shownCount > 0 ? ` [${offset + 1}-${next} of ${total}]` : ` [End of ${total}]`;
}

/**
 * @param {ActionResult} result
 * @param {Gr8rActionArgs} parsedArgs
 * @returns {{ offset: number; total: number; paged: boolean; candidate: import('./gr8r-actions.js').ActionRow[] }}
 */
function selectCandidateRows(result, parsedArgs) {
  const { rows = [], paged = false, linePage = false, total = rows.length, rowsOffset = 0 } = result;
  const offset = paged ? Math.min(parsedArgs.offset ?? 0, total) : 0;
  const start = Math.max(0, offset - rowsOffset);
  const pageLimit = parsedArgs.limit ?? (linePage ? DEFAULT_MAX_LINES - 2 : PAGE_SIZE);
  const candidate = paged ? rows.slice(start, start + pageLimit) : rows;
  return { offset, total, paged, candidate };
}

/**
 * @param {ActionResult} result
 * @param {Gr8rActionArgs} parsedArgs
 * @param {JsonRecord} rawArgs
 * @param {Gr8rToolDetails} details
 * @param {AbortSignal | undefined} signal
 * @param {Set<string>} tempDirs
 * @returns {Promise<Gr8rToolResult>}
 */
async function buildSuccessResult(result, parsedArgs, rawArgs, details, signal, tempDirs) {
  const { offset, total, paged, candidate } = selectCandidateRows(result, parsedArgs);
  const { content, truncated, shown } = truncatePageRows(candidate, result.heading);
  const next = offset + shown.length;
  const output = [result.heading + formatPageBadge(paged, offset, next, shown.length, total), ...(content !== '' ? [content] : [])];
  if (next < total) {
    output.push(await buildContinuationLine({ result, rawArgs, next, total, paged, truncated, signal, tempDirs }));
  }
  if (result.rev !== undefined) {
    details.rev = result.rev;
  }
  if (paged) {
    details.keys = result.keys ?? [...new Set(shown.map(item => item.key).filter(isNonEmptyString))];
    details.count = result.count ?? total;
  }
  const text = output.join('\n');
  /** @type {Gr8rStructuredResult} */
  const structuredContent = {
    ...details,
    text,
    ...(paged && next < total ? { nextOffset: next } : {}),
  };
  return { content: [{ type: 'text', text }], details, structuredContent };
}

/**
 * @param {PromiseRejectedResult} result
 * @returns {unknown}
 */
function rejectionReason(result) {
  /** @type {unknown} */
  const reason = result.reason;
  return reason;
}

/**
 * @param {Gr8rExtensionAPI} pi
 * @returns {void}
 */
export default function gr8rExtension(pi) {
  /** @type {Set<string>} */
  const tempDirs = new Set();
  const transports = new Gr8rTransports();
  pi.on('session_shutdown', async () => {
    /** @type {PromiseSettledResult<void>[]} */
    let removals;
    try {
      transports.destroy();
      removals = await Promise.allSettled([...tempDirs].map(dir => rm(dir, { recursive: true, force: true })));
    } finally {
      tempDirs.clear();
    }
    const errors = removals.filter(result => result.status === 'rejected').map(rejectionReason);
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Failed to remove temporary Gr8r output');
    }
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
    async execute(_toolCallId, rawArgs, signal, _onUpdate, ctx) {
      const argRecord = isRecord(rawArgs) ? rawArgs : {};
      const action = optStr(argRecord, 'action') ?? '';
      /** @type {Gr8rToolDetails} */
      const details = { action, keys: [], count: 0 };
      /** @param {number} rev @param {string} key */
      const record = (rev, key) => {
        details.rev = rev;
        if (!details.keys.includes(key)) {
          details.keys.push(key);
        }
        details.count += 1;
      };
      try {
        signal?.throwIfAborted();
        const parsedArgs = parseToolArgs(rawArgs);
        const { runAction } = await import('./gr8r-actions.js');
        const actionArgs = parsedArgs.action === 'inbox' ? { ...parsedArgs, limit: parsedArgs.limit ?? PAGE_SIZE } : parsedArgs;
        const result = await runAction(actionArgs, extractSessionManager(ctx), signal, record, transports);
        return await buildSuccessResult(result, parsedArgs, argRecord, details, signal, tempDirs);
      } catch (err) {
        return buildErrorResult(action, details, err, signal);
      }
    },
  });
}
