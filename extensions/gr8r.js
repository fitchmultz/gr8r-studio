import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringEnum } from '@earendil-works/pi-ai';
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead, truncateToVisualLines } from '@earendil-works/pi-coding-agent';
import { replaceControlCharacters, stripTerminalSequences, Text, TruncatedText } from '@earendil-works/pi-tui';
import { resolveEffectiveApiBase } from '../cli/client.js';
import { Gr8rTransports } from '../cli/transports.js';
import { errorMessage, isRecord, optNum, optStr } from '../cli/json.js';
import { branchEntries, registerRecovery } from './gr8r-recovery.js';
import {
  actionFields,
  createGr8rOutputSchema,
  createGr8rParameters,
  GR8R_ACTIONS,
  GR8R_PROMPT_GUIDELINES,
  GR8R_PROMPT_SNIPPET,
  GR8R_TOOL_DESCRIPTION,
  PAGE_SIZE,
} from './gr8r-schema.js';
import { keyPattern, short } from './gr8r-shared.js';

/**
 * @typedef {import('@earendil-works/pi-coding-agent').ExtensionContext} ExtensionContext
 * @typedef {import('@earendil-works/pi-coding-agent').Theme} Theme
 * @typedef {import('@earendil-works/pi-coding-agent').ToolExposure} PiToolExposure
 * @typedef {import('@earendil-works/pi-coding-agent').ToolRenderResultOptions} ToolRenderResultOptions
 * @typedef {import('@earendil-works/pi-tui').Component} Component
 * @typedef {import('./gr8r-action-core.js').ActionResult} ActionResult
 * @typedef {import('./gr8r-action-core.js').ActionRow} ActionRow
 * @typedef {import('./gr8r-action-core.js').ActiveTaskSummary} ActiveTaskSummary
 * @typedef {import('./gr8r-action-args.js').Gr8rActionArgs} Gr8rActionArgs
 * @typedef {import('./gr8r-action-core.js').Gr8rStructuredResult} Gr8rStructuredResult
 * @typedef {import('./gr8r-action-core.js').Gr8rToolDetails} Gr8rToolDetails
 * @typedef {import('./gr8r-action-core.js').Gr8rToolResult} Gr8rToolResult
 * @typedef {import('./gr8r-actions.js').SessionManagerLike} SessionManagerLike
 * @typedef {import('./gr8r-recovery.js').RecoverySessionManager} RecoverySessionManager
 * @typedef {import('./gr8r-view.js').TaskViewContext} TaskViewContext
 * @typedef {Record<string, unknown>} JsonRecord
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
 *   on?: ((event: string, handler: (event: unknown, ctx: { sessionManager: RecoverySessionManager; ui?: { notify: (message: string, type?: 'info' | 'warning' | 'error') => void } | undefined }) => Promise<void> | void) => unknown) | undefined;
 *   appendEntry?: ((customType: string, data?: unknown) => void) | undefined;
 *   events?: {
 *     on?: ((channel: string, handler: (data: unknown) => void) => () => void) | undefined;
 *   } | undefined;
 *   registerCommand?: ((name: string, command: Gr8rRegisteredCommand) => void) | undefined;
 *   registerTool: (tool: Gr8rRegisteredTool) => void;
 *   getAllTools?: (() => ExtensionToolInfo[]) | undefined;
 *   getActiveTools?: (() => string[]) | undefined;
 *   setActiveTools?: ((toolNames: string[]) => void) | undefined;
 * }} Gr8rExtensionAPI
 */

/** @type {Record<string, string>} */
const mutationLabels = {
  text: 'Comment',
  comment: 'Comment',
  body: 'Document body',
  description: 'Description',
  appendDescription: 'Appended description',
  due: 'Due',
  labels: 'Labels',
  deps: 'Dependencies',
  parent: 'Parent',
  discoveredFrom: 'Discovered from',
  needsOwner: 'Needs owner',
  commit: 'Commit',
  pr: 'Pull request',
  verified: 'Verified',
};

/** @type {unknown} */
const actionEnum = StringEnum([...GR8R_ACTIONS]);
const parameters = createGr8rParameters(actionEnum);
const outputSchema = createGr8rOutputSchema(actionEnum);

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
    args['force'] === true ? 'force' : '',
    args['ready'] === true ? 'ready' : '',
    args['unread'] === true ? 'unread' : '',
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
    formatList(args['keys']),
    isNonEmptyString(project) ? `[${project}]` : '',
    optStr(args, 'doc') ?? '',
    optStr(args, 'commentId') ?? '',
    args['all'] === true ? 'all' : formatList(args['targets']),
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
  const content = Array.isArray(result['content']) ? result['content'] : [];
  return cleanText(
    content
      .filter(part => isRecord(part) && part['type'] === 'text' && typeof part['text'] === 'string')
      .map(part => (isRecord(part) && typeof part['text'] === 'string' ? part['text'] : ''))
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
  const payload = Object.entries(mutationLabels).filter(([field]) => contextArgs?.[field] !== undefined);
  if (expanded) {
    const sections = payload.map(([field, label]) => {
      const value = contextArgs?.[field];
      const text = typeof value === 'boolean' ? String(value) : cleanText(formatList(value));
      const empty = value === null || Array.isArray(value) || field === 'due' || field === 'parent' ? '(cleared)' : '(empty)';
      return `${theme.fg('muted', `${label}:`)}\n${text === '' ? empty : text}`;
    });
    return new Text([theme.fg(color, output), ...sections].join('\n\n'), 0, 0);
  }

  const details = isRecord(result['details']) ? result['details'] : undefined;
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
  const manager = isRecord(ctx['sessionManager']) ? ctx['sessionManager'] : {};
  const getSessionId = manager['getSessionId'];
  const getSessionName = manager['getSessionName'];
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
  const ui = isRecord(ctx['ui']) ? ctx['ui'] : {};
  const selectFn = ui['select'];
  const customFn = ui['custom'];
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
  const ui = isRecord(ctx['ui']) ? ctx['ui'] : undefined;
  const notify = ui?.['notify'];
  if (ctx['hasUI'] === true && isCallable(notify)) {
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
 * @param {TaskViewContext} viewCtx
 * @param {string} title
 * @param {ActiveTaskSummary[]} tasks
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
  const hasUI = ctx['hasUI'] === true;
  /** @param {unknown} err */
  const reportError = err => {
    notifyOrLog(rawCtx, cleanLine(short(errorMessage(err))), 'error');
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
      const nextStep =
        ref !== ''
          ? `Use /gr8r ${cleanLine(key)}-<number> to open a task or /gr8r <project> to check another project.`
          : 'Use /gr8r <project> to check a project or /gr8r <key> to open a task.';
      notifyOrLog(rawCtx, `${scope}No claimed or in-progress tasks. ${nextStep}`);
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
  return Array.isArray(entries) && entries.some(tool => isRecord(tool) && tool['name'] === 'tool_search');
}

/**
 * @param {RecoverySessionManager} manager
 * @returns {boolean}
 */
function wasToolSearchRemoved(manager) {
  const lastEntry = branchEntries(manager).findLast(entry => {
    if (!isRecord(entry) || entry['type'] !== 'message' || !isRecord(entry['message']) || entry['message']['role'] !== 'system') {
      return false;
    }
    return hasToolSearchInList(entry['message']['toolsRemoved']) || hasToolSearchInList(entry['message']['toolsAdded']);
  });
  return isRecord(lastEntry) && isRecord(lastEntry['message']) && hasToolSearchInList(lastEntry['message']['toolsRemoved']);
}

/**
 * @param {Gr8rExtensionAPI} pi
 * @returns {void}
 */
function discovery(pi) {
  if (
    typeof pi.on !== 'function' ||
    typeof pi.getAllTools !== 'function' ||
    typeof pi.getActiveTools !== 'function' ||
    typeof pi.setActiveTools !== 'function'
  ) {
    return;
  }
  const getAllTools = () => pi.getAllTools?.() ?? [];
  const getActiveTools = () => pi.getActiveTools?.() ?? [];
  /** @param {string[]} names */
  const setActiveTools = names => {
    pi.setActiveTools?.(names);
  };
  let warned = false;
  /**
   * @param {unknown} _event
   * @param {{ sessionManager: RecoverySessionManager; ui?: { notify: (message: string, type?: 'info' | 'warning' | 'error') => void } | undefined }} ctx
   */
  const ensureDiscovery = (_event, ctx) => {
    const tools = getAllTools();
    if (tools.find(tool => tool.name === 'gr8r')?.exposure !== 'deferred') {
      return;
    }
    const active = getActiveTools();
    /** @param {string} name */
    const gateway = name => tools.find(tool => tool.name === name && tool.exposure !== 'hidden' && Boolean(tool.reachesTools));
    const search = gateway('tool_search');
    if ((search && active.includes('tool_search')) || (active.includes('codemode') && Boolean(gateway('codemode')))) {
      return;
    }
    // Fitch Pi tracks deselection before the next prompt. Official Pi records it on the branch.
    const keepInactive = search?.deactivated === true || wasToolSearchRemoved(ctx.sessionManager);
    if (search && !keepInactive) {
      setActiveTools([...active, 'tool_search']);
    } else if (!warned) {
      warned = true;
      const route = search ?? gateway('codemode');
      const suggestion = route ? `Enable ${route.name} with "--tools +${route.name}" or run the gr8r CLI.` : 'Run the gr8r CLI.';
      ctx.ui?.notify(`The gr8r tool is deferred. ${suggestion}`, 'warning');
    }
  };
  pi.on('session_start', ensureDiscovery);
  pi.on('session_tree', ensureDiscovery);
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
 * @param {ActionRow[]} candidate
 * @param {string} heading
 * @returns {{ content: string; truncated: boolean; shown: ActionRow[] }}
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
 * @param {{
 *   result: ActionResult & { apiBase: string };
 *   parsedArgs: Gr8rActionArgs;
 *   rawArgs: JsonRecord;
 *   details: Gr8rToolDetails;
 *   signal: AbortSignal | undefined;
 *   tempDirs: Set<string>;
 *   selectCandidateRows: typeof import('./gr8r-action-format.js').selectCandidateRows;
 *   formatPageBadge: typeof import('./gr8r-action-format.js').formatPageBadge;
 * }} params
 * @returns {Promise<Gr8rToolResult>}
 */
async function buildSuccessResult({ result, parsedArgs, rawArgs, details, signal, tempDirs, selectCandidateRows, formatPageBadge }) {
  const { offset, total, paged, candidate } = selectCandidateRows(result, parsedArgs, DEFAULT_MAX_LINES - 2);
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
  details.apiBase = result.apiBase;
  const text = output.join('\n');
  /** @type {Gr8rStructuredResult} */
  const structuredContent = {
    action: details.action,
    ...(details.rev !== undefined ? { rev: details.rev } : {}),
    keys: details.keys,
    count: details.count,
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
  discovery(pi);
  // Pi awaits shutdown handlers in registration order. Drain recovery before releasing its transports.
  registerRecovery(pi, transports);
  if (typeof pi.on === 'function') {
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
  }
  if (typeof pi.registerCommand === 'function') {
    pi.registerCommand('gr8r', {
      description: 'View claimed or in-progress tasks by project or open a task by key',
      handler: (args, ctx) => quickView(args, ctx, transports),
    });
  }
  pi.registerTool({
    name: 'gr8r',
    label: 'Gr8r',
    exposure: 'deferred',
    description: GR8R_TOOL_DESCRIPTION,
    promptSnippet: GR8R_PROMPT_SNIPPET,
    promptGuidelines: [...GR8R_PROMPT_GUIDELINES],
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
      const { parseToolArgs } = await import('./gr8r-action-args.js');
      const { buildErrorResult, formatPageBadge, selectCandidateRows } = await import('./gr8r-action-format.js');
      /** @type {string | undefined} */
      let effectiveApiBase;
      try {
        signal?.throwIfAborted();
        const parsedArgs = parseToolArgs(rawArgs);
        const { runAction } = await import('./gr8r-actions.js');
        effectiveApiBase = resolveEffectiveApiBase();
        const actionArgs = parsedArgs.action === 'inbox' ? { ...parsedArgs, limit: parsedArgs.limit ?? PAGE_SIZE } : parsedArgs;
        const result = await runAction(actionArgs, extractSessionManager(ctx), signal, record, transports);
        return await buildSuccessResult({
          result,
          parsedArgs,
          rawArgs: argRecord,
          details,
          signal,
          tempDirs,
          selectCandidateRows,
          formatPageBadge,
        });
      } catch (err) {
        if (details.count > 0 && effectiveApiBase !== undefined && details.apiBase === undefined) {
          details.apiBase = effectiveApiBase;
        }
        return buildErrorResult(action, details, err, signal);
      }
    },
  });
}
