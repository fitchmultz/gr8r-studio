import { formatNumber } from '@earendil-works/pi-roam/v1';
import { gr8rPlugin } from './plugin.ts';

function action(title: string, past: string, present: string, base: string, fallback = '', preposition = '') {
  return { title, past, present, attempted: `Attempted to ${base}`, fallback, preposition };
}

const actions = {
  status: action('Workspace status', 'Checked workspace status', 'Checking workspace status', 'check workspace status'),
  projects: action('Projects', 'Listed projects', 'Listing projects', 'list projects'),
  tasks: action('Tasks', 'Listed tasks', 'Listing tasks', 'list tasks', '', 'in '),
  task_view: action('Task details', 'Viewed', 'Viewing', 'view', 'task details'),
  task_create: action('Create task', 'Created', 'Creating', 'create', 'a task'),
  task_update: action('Update task', 'Updated', 'Updating', 'update', 'a task'),
  task_claim: action('Claim task', 'Claimed', 'Claiming', 'claim', 'a task'),
  task_release: action('Release task', 'Released', 'Releasing', 'release', 'a task'),
  task_done: action('Complete task', 'Completed', 'Completing', 'complete', 'a task'),
  task_cancel: action('Cancel task', 'Canceled', 'Canceling', 'cancel', 'a task'),
  subtask_done: action('Complete subtask', 'Completed subtasks', 'Completing subtasks', 'complete subtasks', '', 'on '),
  comment_add: action('Add comment', 'Commented', 'Commenting', 'comment', 'on a task', 'on '),
  comment_update: action('Edit comment', 'Edited a comment', 'Editing a comment', 'edit a comment', '', 'on '),
  doc_view: action('View document', 'Viewed', 'Viewing', 'view', 'a document'),
  doc_upsert: action('Save document', 'Saved', 'Saving', 'save', 'a document'),
  inbox: action('Inbox', 'Checked the inbox', 'Checking the inbox', 'check the inbox', '', 'for '),
  search: action('Search', 'Searched', 'Searching', 'search', 'Gr8r Studio', 'for '),
  unknown: action('Gr8r Studio', 'Used Gr8r Studio', 'Using Gr8r Studio', 'use Gr8r Studio'),
};

export type Action = keyof typeof actions;

export function isAction(value: string): value is Action {
  return Object.hasOwn(actions, value);
}

function line(tense: 'past' | 'present' | 'attempted', target: string, key: Action, count: number): string {
  const words = actions[key];
  if (count > 1) {
    const verb =
      key === 'comment_update' ? { past: 'Edited comments', present: 'Editing comments', attempted: 'Attempted to edit comments' }[tense] : words[tense];
    return `${verb} ${words.preposition}${formatNumber(count)} tasks`;
  }
  const object = target === '' ? words.fallback : words.preposition + target;
  return object === '' ? words[tense] : `${words[tense]} ${object}`;
}

export const messages = gr8rPlugin.messages({
  en: {
    describe: (target: string, key: Action, count: number) => line('past', target, key, count),
    running: (target: string, key: Action, count: number) => line('present', target, key, count),
    attempted: (target: string, key: Action, count: number) => line('attempted', target, key, count),
    actionTitle: (key: Action) => actions[key].title,
    summary: (count: number, place: 'first' | 'later') =>
      `${place === 'first' ? 'Ran' : 'ran'} ${formatNumber(count)} Gr8r ${count === 1 ? 'action' : 'actions'}`,
    filterSummary: (status: string, priority: string, assignee: string, readyUnread: string, type: string, archived: boolean, query: string) =>
      [
        status,
        priority === '' ? '' : `${priority} priority`,
        assignee === '' ? '' : `Assigned to ${assignee}`,
        readyUnread === 'ready' ? 'Ready' : '',
        readyUnread === 'unread' ? 'Unread' : '',
        type === '' ? '' : `Type: ${type}`,
        archived ? 'Archived' : '',
        query,
      ]
        .filter(part => part !== '')
        .join(' · '),
    lines: (start: number, end: number, total: number) => `Lines ${formatNumber(start)}-${formatNumber(end)} of ${formatNumber(total)}`,
    items: (start: number, end: number, total: number) => `${formatNumber(start)}-${formatNumber(end)} of ${formatNumber(total)}`,
    moreLines: 'More lines available',
    moreItems: 'More results available',
    uncertainWrite: 'Uncertain write',
    conflict: 'Conflict',
    notFound: 'Not found',
    auth: 'Authentication required',
    invalid: 'Invalid request',
    failed: 'Request failed',
    comment: 'Comment',
    description: 'Description',
    appendDescription: 'Appended description',
    body: 'Document body',
    note: 'Subtask note',
    subtasks: 'Initial subtasks',
    previewSection: (name: string) => `${name} (preview)`,
    output: 'Output',
    outputNotKept: "Output isn't kept",
    error: 'Error',
    runningStatus: 'Running…',
    originalWorkspace: (url: string) => `Original workspace: ${url}`,
    verify: 'The change may have gone through. Check the original workspace before retrying.',
    copy: (name: string) => `Copy ${name}`,
    showMore: (name: string) => `Show more ${name}`,
    showLess: (name: string) => `Show less ${name}`,
    uncertain: 'Uncertain',
  },
});
