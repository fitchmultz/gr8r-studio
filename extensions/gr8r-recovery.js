import { isClosedStatus, ST } from '../src/core/constants.js';
import { keyPattern, short, uncheckedPreview } from './gr8r-shared.js';

const activeActions = new Set(['task_create', 'task_update', 'task_claim', 'subtask_done', 'comment_add']);
const removeActions = new Set(['task_done', 'task_cancel', 'task_release']);
const closed = task => Boolean(isClosedStatus(task.status) || task.archived || task.projectArchived || task.deleted);
const mutationEntry = 'gr8r-recovery:mutation';

export function branchEntries(manager) {
  try {
    return manager.getBranch(undefined, { images: 'defer' });
  } catch {
    return manager.getBranch();
  }
}

// Accept a single literal invocation. Shell pipelines, substitutions and compound
// commands cannot reliably attribute stdout to the gr8r process.
function commandArgs(command) {
  if (typeof command !== 'string' || !command.includes('gr8r')) return;
  const token = /[ \t]*((?:[\w-]+=)?)(?:'([^']*)'|"([^"`$\\]*)"|([^\s'"`$\\;|&<>()#]+))(?=\s|$)/y;
  const words = [];
  command = command.trim();
  while (token.lastIndex < command.length) {
    const match = token.exec(command);
    if (!match) return;
    words.push(match[1] + (match[2] ?? match[3] ?? match[4]));
  }
  const base = url => url?.replace(/\/+$/, '').replace(/\/api$/, '');
  if (words[0] === 'env') words.shift();
  while (/^\w+=/.test(words[0])) {
    const [name, value] = words.shift().split(/=(.*)/s);
    if (name === 'GR8R_URL' && base(value) !== base(process.env.GR8R_URL)) return;
    if (['GR8R_CONFIG', 'HOME', 'XDG_CONFIG_HOME'].includes(name) && value !== process.env[name]) return;
  }
  if (!/(?:^|\/)gr8r$/.test(words.shift())) return;
  const args = [];
  let json = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === '--help' || word === '-h') return;
    if (word === '--json') json = true;
    else if (/^--url(?:=|$)/.test(word)) {
      const url = word === '--url' ? words[++i] : word.slice(6);
      if (!url || base(url) !== base(process.env.GR8R_URL)) return;
    } else if (/^--(?:agent|proxy|token)$/.test(word)) i++;
    else if (!/^--(?:agent|proxy|token)=/.test(word)) args.push(word);
  }
  const [noun, verb, ...argsAfterVerb] = args;
  const action = cliActions[`${noun} ${verb}`];
  if (!action) return;
  const refs = [];
  for (const arg of argsAfterVerb) {
    if (arg.startsWith('-')) break;
    refs.push(arg.toUpperCase());
    if (action !== 'update' && action !== 'close') break;
  }
  const moving = action === 'update' && argsAfterVerb.some(arg => /^(?:-p|--project(?:=|$))/.test(arg));
  const matchKeys = action !== 'create' && !moving && refs.length && refs.every(ref => keyPattern.test(ref));
  return { action, json, expected: matchKeys ? new Set(refs) : undefined };
}

const cliActions = {
  'task create': 'create',
  'task claim': 'claim',
  'task update': 'update',
  'task edit': 'update',
  'task set': 'update',
  'task start': 'update',
  'task reopen': 'update',
  'task done': 'close',
  'task close': 'close',
  'task complete': 'close',
  'task finish': 'close',
  'task cancel': 'close',
  'task release': 'release',
  'task delete': 'delete',
  'task rm': 'delete',
  'task del': 'delete',
  'comment add': 'comment',
  'task comment': 'comment',
  'subtask done': 'subtask',
  'subtask check': 'subtask',
};
const receipts = {
  create: /^Created (\S+): .+ \[rev \d+\]$/,
  claim: /^Claimed (\S+) \[.+\] -> (\w+): .+ \[rev \d+\]$/,
  update: /^Updated (\S+) -> (\w+)((?: \((?:task|project) archived\))*): .+ \[rev \d+\]$/,
  release: /^Released (\S+) -> (\w+): .+ \[rev \d+\]$/,
  delete: /^Deleted (\S+) \(\S+\) \[rev \d+\]$/,
  comment: /^Posted comment \S+ on (\S+) \[rev \d+\]$/,
  subtask: /^(?:Subtask \S+ \[x\]|Completed subtask \S+) on (\S+) \(\d+\/\d+\) \[rev \d+\]$/,
};

function cliChanges(event, input) {
  const data = event.structuredContent;
  if (event.isError || data?.exit_code || data?.truncated || (!data?.output && event.details?.truncation?.truncated)) return [];
  const command = commandArgs(input?.command);
  if (!command) return [];
  const { action, json, expected } = command;
  const output = data?.output ?? (event.content?.length === 1 && event.content[0].text);
  if (typeof output !== 'string') return [];
  const changes = [];
  if (json) {
    let body;
    try {
      body = JSON.parse(output);
    } catch {
      return [];
    }
    if (!Number.isInteger(body?.rev)) return [];
    const results = body.results ?? [body];
    if (!Array.isArray(results)) return [];
    for (const result of results) {
      if (!Number.isInteger(result?.rev)) return [];
      if (action === 'delete') {
        if (!result.deleted) return [];
        changes.push({ key: result.key, remove: true });
      } else {
        const task = result.task;
        if (!task || !Object.hasOwn(ST, task.status)) return [];
        if (action === 'comment' && result.comment?.taskKey !== task.key) return [];
        if (action === 'subtask' && !result.subtask?.done) return [];
        changes.push({ key: task.key, remove: closed(task) });
      }
    }
  } else {
    const pattern = receipts[action === 'close' ? 'update' : action];
    for (const line of output.trimEnd().split(/\r?\n/)) {
      if ((action === 'update' || action === 'close') && changes.length && /^(?:Spawned next occurrence \S+ \(due .+\)|Unblocked: \S+ \(.+\))$/.test(line))
        continue;
      const match = pattern.exec(line);
      if (!match) return [];
      const [, key, status, archived] = match;
      if (status && !Object.hasOwn(ST, status)) return [];
      changes.push({ key, remove: isClosedStatus(status) || Boolean(archived) });
    }
  }
  if (changes.some(({ key }) => !keyPattern.test(key) || (expected && !expected.has(key)))) return [];
  if (action !== 'update' && action !== 'close' && changes.some(change => change.key !== changes[0].key)) return [];
  if (['close', 'release', 'delete'].includes(action)) for (const change of changes) change.remove = true;
  return action === 'subtask' ? changes.slice(-1) : changes;
}

function mutations(event, input = event.input) {
  if (event.toolName === 'bash') return cliChanges(event, input);
  if (event.toolName !== 'gr8r') return [];
  // Failed batches still carry the confirmed prefix in details, never in input.keys.
  const { action, count, keys, rev } = event.details ?? {};
  if (!count || !Number.isInteger(rev) || !Array.isArray(keys) || (input?.action && input.action !== action)) return [];
  if (!activeActions.has(action) && !removeActions.has(action)) return [];
  const remove = removeActions.has(action) || isClosedStatus(input?.status);
  return keys.filter(key => keyPattern.test(key)).map(key => ({ key, remove }));
}

function taskLine(task, rev) {
  const parts = [`${task.key} [${task.status}] ${short(task.title)}`];
  if (task.subtaskCount) parts.push(`subtasks ${task.subtaskDoneCount}/${task.subtaskCount}`);
  if (task.openDepKeys?.length) parts.push(`blocked by ${short(task.openDepKeys.join(', '), 80)}`);
  return [...parts, `rev ${rev}`].join(' · ');
}

export function registerRecovery(pi, transports) {
  let sessionId;
  let sessionManager;
  let controller;
  let indexedLeaf;
  let positions = new Map();
  // Keep all open anchors in mutation order, but cache live data only for the
  // newest three. An earlier task can re-enter the window without a new write.
  const active = new Map();
  let candidates = new Map();
  const inflightRefreshes = new Set();
  let unsubscribeRecovery;

  function launchRefresh(key, item, signal) {
    const task = refresh(key, item, signal).finally(() => {
      inflightRefreshes.delete(task);
    });
    inflightRefreshes.add(task);
  }

  async function refresh(key, item, signal) {
    item.loading = true;
    item.changed = false;
    try {
      const { Gr8rClient } = await import('../cli/gr8r.js');
      if (signal.aborted || candidates.get(key) !== item) return;
      item.changed = false;
      const client = new Gr8rClient({ signal, sessionId, agent: null, transports });
      const { task, rev } = await client.request('GET', `/tasks/${encodeURIComponent(key)}`);
      if (signal.aborted || candidates.get(key) !== item || item.changed) return;
      if (closed(task) || task.key !== key) discard(key);
      else {
        item.line = taskLine(task, rev);
        item.preview = uncheckedPreview(task);
        item.checked = new Date().toISOString();
      }
    } catch (err) {
      // Keep the last successful check on transient failures.
      if (err.status === 404 && !item.changed && candidates.get(key) === item) discard(key);
    } finally {
      item.loading = false;
      // Coalesce mutations received during a read into one follow-up check.
      if (item.changed && !signal.aborted && candidates.get(key) === item) launchRefresh(key, item, signal);
    }
  }

  function discard(key) {
    active.delete(key);
    schedule(true);
  }

  function schedule(promotionsOnly = false) {
    const previous = candidates;
    candidates = new Map();
    for (const key of [...active.keys()].slice(-3)) {
      const item = previous.get(key) ?? {};
      candidates.set(key, item);
      if (!item.loading && (!promotionsOnly || !previous.has(key))) launchRefresh(key, item, controller.signal);
    }
  }

  function apply(changes, entryId, callId) {
    for (const { key, remove } of changes) {
      active.delete(key);
      if (remove) continue;
      active.set(key, { entryId, callId });
      const item = candidates.get(key);
      if (item) {
        // A confirmed write may have just checked off the cached item.
        item.preview = '';
        if (item.loading) item.changed = true;
      }
    }
  }

  function index(manager) {
    sessionManager = manager;
    const branch = branchEntries(manager);
    indexedLeaf = branch.at(-1)?.id;
    positions = new Map(branch.map(({ id }, i) => [id, i]));
    // tool_result fires before Pi appends the result. Replace the provisional
    // assistant anchor once the top-level result has its own branch entry.
    for (const item of active.values()) {
      if (!item.callId) continue;
      const result = branch.findLast(({ message }) => message?.role === 'toolResult' && message.toolCallId === item.callId);
      if (result) {
        item.entryId = result.id;
        delete item.callId;
      }
    }
    return branch;
  }

  function reset(_, ctx) {
    controller?.abort();
    controller = new AbortController();
    active.clear();
    candidates.clear();
    positions.clear();
    sessionManager = ctx.sessionManager;
    sessionId = sessionManager.getSessionId?.();
    if (!sessionId) return;
    const calls = new Map();
    for (const { id, message, type, customType, data } of index(sessionManager)) {
      if (message?.role === 'assistant') {
        for (const part of message.content) if (part.type === 'toolCall' && ['gr8r', 'bash'].includes(part.name)) calls.set(part.id, part.arguments);
      } else if (message?.role === 'toolResult') {
        apply(mutations(message, calls.get(message.toolCallId)), id);
      } else if (type === 'custom' && customType === mutationEntry && positions.has(data?.entryId) && Array.isArray(data.changes)) {
        apply(
          data.changes.filter(change => keyPattern.test(change?.key)),
          data.entryId,
        );
      }
    }
    schedule();
  }
  for (const event of ['session_start', 'session_switch', 'session_tree']) pi.on(event, reset);
  pi.on('session_shutdown', () => {
    controller?.abort();
    unsubscribeRecovery?.();
    unsubscribeRecovery = undefined;
    sessionId = undefined;
    sessionManager = undefined;
    active.clear();
    candidates.clear();
  });
  pi.on('tool_result', (event, ctx) => {
    if (!sessionId || sessionId !== ctx.sessionManager.getSessionId()) return;
    const changes = mutations(event);
    if (!changes.length) return;
    const branch = index(ctx.sessionManager);
    const callId = event.parentToolCallId ?? event.toolCallId;
    const anchor = branch.findLast(({ message }) =>
      message?.role === 'toolResult'
        ? message.toolCallId === event.toolCallId
        : message?.role === 'assistant' && message.content.some(part => part.type === 'toolCall' && part.id === callId),
    );
    if (!anchor) return;
    // Nested results never enter the transcript. Persist only their confirmed
    // keys and disposition, not the script, its output or the task contents.
    if (event.parentToolCallId) pi.appendEntry(mutationEntry, { entryId: anchor.id, changes });
    apply(changes, anchor.id, event.parentToolCallId ? undefined : callId);
    schedule();
  });
  pi.on('turn_end', (_, ctx) => {
    if (!active.size || sessionId !== ctx.sessionManager.getSessionId()) return;
    sessionManager = ctx.sessionManager;
    if (sessionManager.getLeafId?.() !== indexedLeaf || active.values().some(item => item.callId)) index(sessionManager);
  });
  pi.on('agent_settled', (_, ctx) => {
    if (!sessionId || sessionId !== ctx.sessionManager.getSessionId()) return;
    sessionManager = ctx.sessionManager;
    schedule();
  });
  unsubscribeRecovery = pi.events.on('pi-posthorse:recovery-evidence', request => {
    if (request?.version !== 1 || !sessionId || request.sessionId !== sessionId || !active.size) return;
    // Posthorse can run first at turn_end. Catch up from Pi's in-memory branch
    // without starting or awaiting a workspace refresh on the event bus.
    if (!positions.has(request.branchLeafId) || (request.chainStartId !== null && !positions.has(request.chainStartId))) index(sessionManager);
    const start = request.chainStartId === null ? 0 : positions.get(request.chainStartId);
    const leaf = positions.get(request.branchLeafId);
    if (start === undefined || leaf === undefined || start > leaf) return;
    const budget = Math.min(request.maxChars, 800);
    let checked;
    const heading = date => `Gr8r Studio (last checked ${date}; verify before acting):`;
    const selected = [];
    let size = 0;
    for (const [key, item] of [...candidates].reverse()) {
      const pos = positions.get(active.get(key).entryId);
      if (!item.line || pos === undefined || pos < start || pos > leaf) continue;
      const next = size + 1 + item.line.length;
      if (heading(item.checked).length + next > budget) continue;
      if (!checked || item.checked < checked) checked = item.checked;
      selected.push(item);
      size = next;
    }
    if (!selected.length) return;
    // Reserve every fitting task line, including blockers and revision, before adding previews.
    const lines = [heading(checked)];
    let spare = budget - size - lines[0].length;
    for (const { line, preview } of selected) {
      const extra = preview.length <= spare ? preview : '';
      lines.push(line + extra);
      spare -= extra.length;
    }
    request.addSection(lines.join('\n'));
  });
}
