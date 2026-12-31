import type { MessageData } from '@earendil-works/pi-roam/v1';
import type { CardCall, Label, NestedCall, ToolCall } from '@earendil-works/pi-roam/v1/web/transcript';
import { asRecord, bool, type JsonRecord, optNum, rec, str, strList } from '../cli/json.js';
import { actionFields, isMutatingAction } from '../extensions/gr8r-schema.js';
import { keysOf } from '../extensions/gr8r-shared.js';
import { type Action, isAction, messages } from './messages.ts';

function argumentsOf(call: CardCall): JsonRecord {
  // Settled scripts keep the raw request, but the subject reflects the arguments Durable validated.
  return call.args.kind === 'object' ? { ...call.args.value, ...call.subject } : asRecord(call.subject);
}

function actionOf(args: JsonRecord, details?: JsonRecord): Action {
  const key = str(args, 'action');
  const recorded = details === undefined ? '' : str(details, 'action');
  if (isAction(recorded)) {
    return recorded;
  }
  return isAction(key) ? key : 'unknown';
}

function targetOf(action: Action, args: JsonRecord, keys: readonly string[]): string {
  switch (action) {
    case 'doc_view':
    case 'doc_upsert':
      return ['slug', 'doc', 'title'].map(field => str(args, field).trim()).find(value => value !== '') ?? '';
    case 'task_create':
      return str(args, 'title').trim();
    case 'tasks':
    case 'inbox':
      return str(args, 'project').trim();
    case 'search':
      return str(args, 'query').trim();
    case 'projects':
    case 'status':
    case 'unknown':
      return '';
    case 'task_view':
    case 'task_update':
    case 'task_claim':
    case 'task_release':
    case 'task_done':
    case 'task_cancel':
    case 'subtask_done':
    case 'comment_add':
    case 'comment_update':
      return keys.length === 1 ? (keys[0] ?? '') : '';
  }
}

function kindOf(action: Action): Label['kind'] {
  if (action === 'search') {
    return 'search';
  }
  if (action === 'unknown') {
    return 'tool';
  }
  return isMutatingAction(action) ? 'edit' : 'read';
}

export function label(call: CardCall, tense: 'describe' | 'running'): Label {
  const args = argumentsOf(call);
  const action = actionOf(args);
  const keys = keysOf(args);
  const target = targetOf(action, args, keys);
  const count = target === '' && actionFields[action]?.includes('keys') === true ? (optNum(args, 'keyCount') ?? keys.length) : 0;
  const failedStatus = call.status === 'error' || call.status === 'interrupted' || call.status === 'cancelled';
  const verb = messages.message(failedStatus && tense === 'describe' ? 'attempted' : tense, target, action, count);
  return { kind: kindOf(action), verb, ...(target === '' ? {} : { object: target }) };
}

function filters(args: JsonRecord, action: Action): MessageData | undefined {
  if (action !== 'tasks' && action !== 'inbox' && action !== 'projects') {
    return undefined;
  }
  const status = str(args, 'status');
  const priority = str(args, 'priority');
  const assignee = str(args, 'assignee');
  const flag = ['ready', 'unread'].find(key => bool(args, key)) ?? '';
  const type = str(args, 'type');
  const archived = bool(args, 'archived');
  const query = str(args, 'query');
  if (!archived && [status, priority, assignee, flag, type, query].every(value => value === '')) {
    return undefined;
  }
  return messages.message('filterSummary', status, priority, assignee, flag, type, archived, query);
}

function pageRange(details: JsonRecord): { start: number; end: number; total: number } | undefined {
  const page = rec(details, 'page');
  const offset = optNum(page, 'offset') ?? optNum(details, 'offset') ?? 0;
  const shown = optNum(page, 'shownLines') ?? optNum(details, 'shownLines');
  const total = optNum(page, 'totalLines') ?? optNum(details, 'totalLines');
  if (shown !== undefined && shown > 0 && total !== undefined && offset >= 0 && offset + shown <= total && shown < total) {
    return { start: offset + 1, end: offset + shown, total };
  }
  return undefined;
}

function pagination(details: JsonRecord, action: Action): MessageData | undefined {
  const range = pageRange(details);
  const lines = action === 'task_view' || action === 'doc_view';
  if (range !== undefined) {
    return messages.message(lines ? 'lines' : 'items', range.start, range.end, range.total);
  }
  if (bool(details, 'truncated') || optNum(details, 'nextOffset') !== undefined) {
    return messages.message(lines ? 'moreLines' : 'moreItems');
  }
  return undefined;
}

// Settled script calls retain only their error. Roam passes that as output to the step's failure badge.
function uncertain(call: ToolCall | NestedCall, details: JsonRecord, output: string): boolean {
  return (
    details['status'] === 'uncertain' ||
    bool(details, 'outcomeUnknown') ||
    (call.details === undefined && failed(call) && /\b(?:interrupted after dispatch|outcome is (?:uncertain|unknown)|unknown outcome)\b/iu.test(output))
  );
}

function originalApiBase(output: string): string {
  const url = /\b(?:Inspect|Restore or use|changed from)\s+(https?:\/\/\S+)/iu.exec(output)?.[1];
  return url?.replace(/[.,;:!?)\]}'"]+$/u, '') ?? '';
}

function failureKey(call: ToolCall): 'uncertainWrite' | 'conflict' | 'notFound' | 'auth' | 'invalid' | 'failed' {
  const details = asRecord(call.details);
  const output = outputOf(call);
  if (uncertain(call, details, output)) {
    return 'uncertainWrite';
  }
  const status = optNum(details, 'httpStatus')?.toString() ?? /\bHTTP\s+(40[01349])\b/iu.exec(output)?.[1];
  const reason = status === undefined ? output : '';
  if (status === '409' || /\b(?:already claimed|conflict)\b/iu.test(reason)) {
    return 'conflict';
  }
  if (status === '404' || /\bnot found\b/iu.test(reason)) {
    return 'notFound';
  }
  if (status === '401' || status === '403' || /\b(?:authentication required|unauthorized|forbidden)\b/iu.test(reason)) {
    return 'auth';
  }
  return status === '400' || /\b(?:bad request|invalid)\b/iu.test(reason) ? 'invalid' : 'failed';
}

export function failure(call: ToolCall): MessageData {
  return messages.message(failureKey(call));
}

function failed(call: ToolCall | NestedCall): boolean {
  return call.status === 'error' || call.status === 'interrupted' || ('error' in call && typeof call.error === 'string');
}

export function description(call: ToolCall): MessageData | string | undefined {
  if (failed(call)) {
    return undefined;
  }
  const args = argumentsOf(call);
  const details = asRecord(call.details);
  if (uncertain(call, details, call.output)) {
    return failure(call);
  }
  const action = actionOf(args, details);
  const firstLine = call.output.split('\n', 1)[0]?.trim();
  if (firstLine !== undefined && firstLine !== '') {
    return firstLine;
  }
  return filters(args, action) ?? pagination(details, action);
}

type Section = {
  readonly key: 'comment' | 'description' | 'appendDescription' | 'body' | 'note' | 'subtasks';
  readonly text: string;
  readonly preview: boolean;
};

function payload(args: JsonRecord, action: Action, output: string, preview: boolean): Section[] {
  const sections: Section[] = [];
  function add(key: Section['key'], text: string) {
    if (text.trim() !== '' && !`\n${output}\n`.includes(`\n${text}\n`)) {
      sections.push({ key, text, preview });
    }
  }
  const posted = action === 'comment_add' || action === 'comment_update';
  add('comment', posted ? str(args, 'text', str(args, 'comment')) : str(args, 'comment'));
  for (const key of ['description', 'appendDescription', 'body'] as const) {
    add(key, str(args, key));
  }
  if (action === 'subtask_done') {
    add('note', str(args, 'note'));
  }
  if (action === 'task_create') {
    add(
      'subtasks',
      strList(args, 'subtasks')
        .map(title => `- ${title}`)
        .join('\n'),
    );
  }
  return sections;
}

function outputOf(call: ToolCall | NestedCall): string {
  if ('error' in call && typeof call.error === 'string') {
    return call.error;
  }
  if (call.output === '' && 'diagnostics' in call && failed(call)) {
    return call.diagnostics
      .filter(item => item.severity === 'error')
      .map(item => item.message)
      .join('\n');
  }
  return call.output ?? '';
}

type CardData = {
  readonly action: Action;
  readonly targets: readonly string[];
  readonly page: MessageData | undefined;
  readonly filters: MessageData | undefined;
  readonly uncertain: boolean;
  readonly error: boolean;
  readonly apiBase: string;
  readonly outputNotKept: boolean;
  readonly sections: readonly Section[];
  readonly output: string;
};

function targetsOf(action: Action, args: JsonRecord, details: JsonRecord): string[] {
  const keys = keysOf(args);
  if (keys.length === 0 && (action.startsWith('task_') || action === 'subtask_done' || action.startsWith('comment_'))) {
    keys.push(...keysOf(details));
  }
  const targets = new Set([str(args, 'project').trim(), ...keys]);
  if (action === 'doc_view' || action === 'doc_upsert' || action === 'search') {
    targets.add(targetOf(action, args, keys));
  }
  targets.delete('');
  return [...targets];
}

export function cardData(call: ToolCall | NestedCall): CardData {
  const args = argumentsOf(call);
  const details = asRecord(call.details);
  const action = actionOf(args, details);
  const output = outputOf(call);
  const sections = call.args.kind === 'object' ? payload(call.args.value, action, output, false) : payload(args, action, output, true);
  const isUncertain = uncertain(call, details, output);
  return {
    action,
    targets: targetsOf(action, args, details),
    page: pagination(details, action),
    filters: filters(args, action),
    uncertain: isUncertain,
    error: failed(call),
    apiBase: isUncertain && call.details === undefined ? originalApiBase(output) : str(details, 'apiBase'),
    outputNotKept: 'depth' in call && call.status === 'done' && output === '' && sections.length === 0,
    sections,
    output,
  };
}
