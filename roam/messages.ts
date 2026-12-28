import { formatNumber } from '@earendil-works/pi-roam/v1';
import { gr8rPlugin } from './plugin.ts';

function action(title: string, past: string, present: string, fallback = '', preposition = '') {
  return { title, past, present, fallback, preposition };
}

const actions = {
  status: action('Workspace status', 'Checked workspace status', 'Checking workspace status'),
  projects: action('Projects', 'Listed projects', 'Listing projects'),
  tasks: action('Tasks', 'Listed tasks', 'Listing tasks', '', 'in '),
  task_view: action('Task details', 'Viewed', 'Viewing', 'task details'),
  task_create: action('Create task', 'Created', 'Creating', 'a task'),
  task_update: action('Update task', 'Updated', 'Updating', 'a task'),
  task_claim: action('Claim task', 'Claimed', 'Claiming', 'a task'),
  task_release: action('Release task', 'Released', 'Releasing', 'a task'),
  task_done: action('Complete task', 'Completed', 'Completing', 'a task'),
  task_cancel: action('Cancel task', 'Canceled', 'Canceling', 'a task'),
  subtask_done: action('Complete subtask', 'Completed subtasks', 'Completing subtasks', '', 'on '),
  comment_add: action('Add comment', 'Commented', 'Commenting', 'on a task', 'on '),
  comment_update: action('Edit comment', 'Edited a comment', 'Editing a comment', '', 'on '),
  doc_view: action('View document', 'Viewed', 'Viewing', 'a document'),
  doc_upsert: action('Save document', 'Saved', 'Saving', 'a document'),
  inbox: action('Inbox', 'Checked the inbox', 'Checking the inbox', '', 'for '),
  search: action('Search', 'Searched', 'Searching', 'Gr8r Studio', 'for '),
  unknown: action('Gr8r Studio', 'Used Gr8r Studio', 'Using Gr8r Studio'),
};

export type Action = keyof typeof actions;

export function isAction(value: string): value is Action {
  return Object.hasOwn(actions, value);
}

function line(tense: 'past' | 'present', target: string, key: Action, count: number): string {
  const words = actions[key];
  if (count > 1) {
    const verb = key === 'comment_update' ? { past: 'Edited comments', present: 'Editing comments' }[tense] : words[tense];
    return `${verb} ${words.preposition}${formatNumber(count)} tasks`;
  }
  const object = target === '' ? words.fallback : words.preposition + target;
  return object === '' ? words[tense] : `${words[tense]} ${object}`;
}

export const messages = gr8rPlugin.messages({
  en: {
    describe: (target: string, key: Action, count: number) => line('past', target, key, count),
    running: (target: string, key: Action, count: number) => line('present', target, key, count),
    actionTitle: (key: Action) => actions[key].title,
    summary: (count: number, place: 'first' | 'later') =>
      `${place === 'first' ? 'Ran' : 'ran'} ${formatNumber(count)} Gr8r ${count === 1 ? 'action' : 'actions'}`,
    filterSummary: (status: string, priority: string, assignee: string, ready: boolean, unread: boolean, query: string) =>
      [
        status,
        priority === '' ? '' : `${priority} priority`,
        assignee === '' ? '' : `Assigned to ${assignee}`,
        ready ? 'Ready' : '',
        unread ? 'Unread' : '',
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
    output: 'Output',
    outputNotKept: "Output isn't kept",
    error: 'Error',
    originalWorkspace: (url: string) => `Original workspace: ${url}`,
    verify: 'The change may have gone through. Check the original workspace before retrying.',
    copy: 'Copy',
    showMore: 'Show more',
    showLess: 'Show less',
    confirmed: 'Confirmed',
    uncertain: 'Uncertain',
  },
});
