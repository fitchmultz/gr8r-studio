import { TASK_BODY_FIELDS } from './gr8r-shared.js';

/**
 * @typedef {Record<string, unknown>} JsonRecord
 */

export const PAGE_SIZE = 25;
export const DEFAULT_LINE_LIMIT = 1998;

const taskFields = [...TASK_BODY_FIELDS, 'description'];
const receiptFields = ['commit', 'pr', 'verified'];
const paging = ['offset', 'limit'];

/** @type {Readonly<Record<string, readonly string[]>>} */
export const actionFields = Object.freeze({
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
});

/** @type {readonly string[]} */
export const GR8R_ACTIONS = Object.freeze(Object.keys(actionFields));

/** @type {ReadonlySet<string>} */
const MUTATING_ACTIONS = new Set([
  'task_create',
  'task_update',
  'task_done',
  'task_cancel',
  'task_claim',
  'task_release',
  'comment_add',
  'comment_update',
  'subtask_done',
  'doc_upsert',
]);

/** @type {ReadonlySet<string>} */
export const ACTIVE_RECOVERY_ACTIONS = new Set(['task_create', 'task_update', 'task_claim', 'subtask_done', 'comment_add']);

/** @type {ReadonlySet<string>} */
export const REMOVE_RECOVERY_ACTIONS = new Set(['task_done', 'task_cancel', 'task_release']);

export const GR8R_TOOL_DESCRIPTION =
  'Read Gr8r Studio or apply targeted task, claim, comment, subtask, and document changes. Batch task changes run in order and stop on the first failure.';

export const GR8R_PROMPT_SNIPPET = 'Track personal projects, tasks, claims, comments, and docs in Gr8r Studio';

/** @type {readonly string[]} */
export const GR8R_PROMPT_GUIDELINES = Object.freeze([
  'Use gr8r for personal project work; use the WorkOS tracker for WorkOS work.',
  'Use gr8r task_view to find task keys, subtasks, and comment IDs before editing them.',
  'Track multiple requested outcomes with gr8r subtasks.',
]);

/** @param {string} description */
const stringSchema = description => ({ type: 'string', description });
/** @param {string} description */
const flagSchema = description => ({ type: 'boolean', description });
/** @param {string} description */
const stringsSchema = description => ({ type: 'array', items: { type: 'string' }, description });
/** @param {number} minimum @param {string} description */
const integerSchema = (minimum, description) => ({ type: 'integer', minimum, description });

/**
 * @param {unknown} [actionEnumSchema]
 * @returns {JsonRecord}
 */
export function createGr8rParameters(actionEnumSchema = { type: 'string', enum: [...GR8R_ACTIONS] }) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: actionEnumSchema,
      keys: stringsSchema('Task keys or IDs. View, update, done, and cancel accept multiple; other task operations take one.'),
      agent: stringSchema('Override the agent name; defaults to the current Pi session.'),
      project: stringSchema('Project key or ID; tasks also accepts comma-separated project keys.'),
      title: stringSchema('Task or document title.'),
      description: stringSchema('Task description in Markdown.'),
      appendDescription: stringSchema('Markdown to append to a task description.'),
      status: stringSchema('Task status; use open or comma-separated statuses to filter tasks.'),
      priority: stringSchema('Task priority: urgent, high, medium, low, or none. For tasks, separate multiple priorities with commas.'),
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
      doc: stringSchema('Document ID, slug, or exact title. Required for doc_view; optional for doc_upsert. Use project to disambiguate.'),
      slug: stringSchema('Document slug.'),
      body: stringSchema('Document body in Markdown.'),
      pinned: flagSchema('Pin or unpin the document.'),
      query: stringSchema('Text to search for.'),
      archived: flagSchema('Include archived projects or tasks.'),
      unread: flagSchema('Show only unread Inbox notifications.'),
      type: stringSchema('Inbox notification type, comma-separated types, or all.'),
      ready: flagSchema('Show only ready tasks.'),
      offset: integerSchema(0, 'Zero-based item offset, or line offset for task_view and doc_view (default 0).'),
      limit: integerSchema(1, `Items per page (default ${PAGE_SIZE}), or lines for task_view and doc_view (default ${DEFAULT_LINE_LIMIT}).`),
    },
  };
}

/**
 * @param {unknown} [actionEnumSchema]
 * @returns {JsonRecord}
 */
export function createGr8rOutputSchema(actionEnumSchema = { type: 'string', enum: [...GR8R_ACTIONS] }) {
  return {
    description: 'Successful Gr8r result. Failed calls reject in scripts, including batches that partly applied.',
    type: 'object',
    additionalProperties: false,
    required: ['action', 'keys', 'count', 'text'],
    properties: {
      action: actionEnumSchema,
      rev: integerSchema(0, 'Workspace revision when available.'),
      keys: stringsSchema('Affected or displayed task, project, or document identifiers.'),
      count: integerSchema(0, 'Total matches for paged results, or confirmed changes for mutations.'),
      text: stringSchema('The result or error shown to the caller.'),
      nextOffset: integerSchema(0, 'Offset for the next page when more results are available.'),
    },
  };
}

/**
 * @param {string} action
 * @returns {boolean}
 */
export function isMutatingAction(action) {
  return MUTATING_ACTIONS.has(action);
}
