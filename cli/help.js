import { parseArgs } from 'node:util';
import { isClosedStatus, PRIOS, PSTAT, STATUSES, VIEW_SORT_OPTIONS } from '../src/core/constants.js';
import { normalizeTaskStatus } from './client-helpers.js';
import { errorCode, errorMessage } from './json.js';

/**
 * @typedef {import('./json.js').JsonRecord} JsonRecord
 * @typedef {{
 *   stdout: (line: string) => void;
 *   stderr: (line: string) => void;
 * }} HelpStreams
 */

export const HELP = `gr8r — CLI for Gr8r Studio

Usage:
  gr8r [--url URL] [--token TOKEN] [--proxy URL] [--json] <command> ...

Use --flag=-foo for values starting with a dash. Use - to read text from stdin.
Use file download --output - to write raw bytes to stdout without --json.

Exit codes:
  0  Success
  1  Runtime, API, or command failure
  2  Usage or argument error

Commands:
  status                                    Show workspace overview, projects, and vocabulary
  config show                               Show resolved URL, config path, proxy, and connectivity
  config set [--url URL] [--proxy URL]      Save defaults to ~/.config/gr8r/config.json

  projects [--archived]                     List projects
  project view <key-or-id>                  Inspect a project and its tasks
  project create <name> [--key KEY] ...     Create a project
  project update <ref> [--status ...] ...   Update a project or its milestones
  project delete <ref> --yes                Permanently delete a project and its tasks

  labels                                    List workspace labels
  label create <name> [--id ID] [--color C] Create a custom workspace label
  label update <ref> [--name N] [--color C] Rename or recolor a label
  label delete <ref> --yes                  Delete a label and detach from tasks

  tasks [-p PROJECT] [--ready] ...          List/filter tasks (--ready: unblocked & unclaimed)
  task view <ref> [<ref> ...]                Inspect tasks, Markdown descriptions, subtasks, comments
  task create <title> [-p PROJECT] ...      Create a task (--dep, --desc - reads Markdown from stdin)
  task update <ref> [<ref> ...] [flags]      Update one or more tasks
  task claim <ref> [--ttl 4h] [--agent NAME] Atomically claim a task for an agent session
  task claim --next [-p PROJECT] [-l LABEL] Atomically claim highest-priority ready task
  task release <ref> [--status todo]        Release an active agent claim
  task start <ref> [-a me]                  Move task to 'progress'
  task done <ref> [<ref> ...]                Complete tasks (and optionally post a comment)
  task cancel <ref> [<ref> ...]              Cancel tasks (and optionally post rationale)
  task reopen <ref> [--status todo]         Reopen a completed task
  task delete <ref> --yes                   Permanently delete a task

  subtask add <task> <title> [--note TEXT]  Add a subtask
  subtask update <task> <sub-id> [flags]    Update a subtask (--done / --undone / --note / --due)
  subtask list <task>                       List subtasks with indices
  subtask done <task> (<target...> | --all) Complete subtasks by ID, index, or exact title
  subtask undone <task> <sub-id>            Mark a subtask incomplete
  subtask promote <task> <sub-id>           Promote a subtask into a standalone task
  subtask remove <task> <sub-id>            Delete a subtask

  comment list <task>                       List task comments
  comment add <task> [text] [--needs-owner] Post a comment (--needs-owner flags owner Inbox)
  comment update <task> <comment-id> [text] Edit a comment or change its owner alert flag
  comment delete <task> <comment-id>        Delete a comment

  inbox [--unread] [--type blocker|...]     List Inbox notifications (blockers, mentions, updates)
  inbox read <id | --all> [-p PROJECT]      Mark one or all Inbox notifications read
  inbox unread <id>                         Mark an Inbox notification unread

  attach <task-or-project> <path> [--name]  Upload & attach a screenshot/file to a task or project
  files [-p PROJECT] [-t TASK]              List project/task attachments
  file download <file-id> [-o PATH]         Download an attachment's persisted blob
  file delete <file-id> --yes               Delete an attachment from project & task

  docs [-p PROJECT]                         List Markdown Project Docs
  doc view <id-or-slug> [-p PROJECT]        Read a Project Doc as Markdown
  doc create <title> [-p PROJECT] [--body -] Create a Markdown Project Doc
  doc update <id-or-slug> [-p PROJECT] ...  Update or --append Markdown to a Project Doc
  doc delete <id-or-slug> [-p PROJECT] -y   Delete a Project Doc

  pr-sync --url <PR-URL> [--url <PR-URL>]   Refresh pull requests from GitHub
  pr-sync --task <task-ref>                 Refresh every linked pull request for a task
  pr-sync [--file -] | [--repo R --pr N ..] Link PR metadata to tasks & sync status
  search <query>                            Search tasks, projects, people, files, docs, and comments
  activity [-p PROJECT] [-t TASK] [--limit] Show recent workspace activity
`;

export const GLOBAL_FLAGS = new Set(['help', 'json', 'url', 'token', 'proxy', 'agent']);
const RECEIPT_FLAGS = ['commit', 'pr', 'verified'];

const TASK_UPDATE_FLAGS = [
  'title',
  'priority',
  'assignee',
  'project',
  'parent',
  'due',
  'start',
  'estimate',
  'label',
  'labels',
  'add-label',
  'remove-label',
  'deps',
  'dep',
  'add-dep',
  'remove-dep',
  'desc',
  'desc-file',
  'append-desc',
  'recur',
  'fav',
  'no-fav',
  'archive',
  'restore',
  'needs-owner',
  'if-rev',
  'comment',
  'discovered-from',
  ...RECEIPT_FLAGS,
];

export const PR_METADATA_FLAGS = /** @type {const} */ (['repo', 'pr', 'merged', 'state', 'draft', 'title', 'head', 'pr-url', 'merged-at', 'body', 'body-file']);

/** @type {Record<string, string[] | Record<string, string[]>>} */
export const COMMAND_FLAGS = {
  status: [],
  projects: ['archived'],
  labels: [],
  tasks: ['project', 'parent', 'status', 'priority', 'assignee', 'label', 'labels', 'due', 'query', 'sort', 'dir', 'limit', 'archived', 'ready', 'claimed'],
  attach: ['name', 'task', 'project'],
  files: ['project', 'task', 'type'],
  docs: ['project'],
  'pr-sync': ['task', 'file', ...PR_METADATA_FLAGS],
  search: ['query'],
  activity: ['project', 'task', 'limit'],
  config: {
    '': [],
    show: [],
    set: ['clear-token', 'clear-proxy', 'url', 'token', 'proxy'],
  },
  project: {
    view: ['archived'],
    create: ['name', 'key', 'desc', 'desc-file', 'status', 'color', 'icon', 'lead', 'team', 'start', 'due', 'fav', 'private', 'add-milestone'],
    update: [
      'name',
      'desc',
      'desc-file',
      'status',
      'color',
      'icon',
      'lead',
      'team',
      'start',
      'due',
      'fav',
      'no-fav',
      'archive',
      'restore',
      'remove-milestone',
      'add-milestone',
      'if-rev',
    ],
    delete: ['yes'],
  },
  label: {
    create: ['name', 'id', 'color'],
    update: ['name', 'color'],
    delete: ['yes'],
  },
  task: {
    view: [],
    create: [
      'title',
      'project',
      'parent',
      'status',
      'priority',
      'assignee',
      'due',
      'start',
      'estimate',
      'label',
      'labels',
      'add-label',
      'deps',
      'dep',
      'add-dep',
      'desc',
      'desc-file',
      'subtask',
      'recur',
      'fav',
      'needs-owner',
      'discovered-from',
      ...RECEIPT_FLAGS,
    ],
    claim: ['next', 'force', 'project', 'parent', 'label', 'labels', 'priority', 'assignee', 'status', 'ttl'],
    release: ['status'],
    update: ['status', ...TASK_UPDATE_FLAGS],
    reopen: ['status', ...TASK_UPDATE_FLAGS],
    start: TASK_UPDATE_FLAGS,
    done: TASK_UPDATE_FLAGS,
    cancel: TASK_UPDATE_FLAGS,
    delete: ['yes'],
  },
  subtask: {
    list: [],
    add: ['title', 'note', 'due', 'assignee', 'done'],
    update: ['done', 'undone', 'title', 'note', 'due', 'assignee'],
    done: ['done', 'undone', 'title', 'note', 'due', 'assignee', 'all'],
    undone: ['done', 'undone', 'title', 'note', 'due', 'assignee'],
    promote: [],
    remove: [],
  },
  comment: {
    list: [],
    add: ['body', 'body-file', 'needs-owner'],
    update: ['body', 'body-file', 'needs-owner', 'clear-needs-owner'],
    delete: [],
  },
  inbox: {
    '': ['unread', 'project', 'task', 'type', 'limit'],
    read: ['all', 'project', 'task', 'type'],
    unread: [],
  },
  file: {
    download: ['output'],
    delete: ['yes'],
  },
  doc: {
    view: ['project'],
    create: ['title', 'project', 'slug', 'pinned', 'body', 'desc', 'body-file', 'desc-file'],
    update: ['project', 'title', 'slug', 'pinned', 'unpinned', 'body', 'desc', 'body-file', 'desc-file', 'append', 'append-desc'],
    delete: ['project', 'yes'],
  },
};

/** @type {Record<string, [string, ...string[]]>} */
const COMMAND_HELP = {
  status: ['', '--json'],
  projects: ['', '--archived'],
  labels: ['', '--json'],
  tasks: ['', '-p PID --status open'],
  attach: ['(<task-or-project-ref> <path> | <path> -t TASK | <path> -p PROJECT)', 'PID-201 ./screenshot.png'],
  files: ['', '-t PID-201'],
  docs: ['', '-p PID'],
  'pr-sync': [
    '[--url <PR-URL> ... | <PR-URL> ... | --task <task-ref> | <json-file> | --file <path-or-> | --repo <owner/name> --pr <number>]',
    '--task PID-201',
    '--url https://github.com/owner/repo/pull/42',
    '--repo owner/repo --pr 42 --state open',
  ],
  search: ['(<query> | --query <text>)', '"release notes"'],
  activity: ['', '-p PID --limit 20'],
  'config show': ['', '--json'],
  'config set': ['', '--proxy direct'],
  'project view': ['<project-ref>', 'PID'],
  'project create': ['(<name> | --name <text>)', '"Release Planning" --key PID --status planning'],
  'project update': ['<project-ref>', 'PID --status active'],
  'project delete': ['<project-ref> --yes', 'PID --yes'],
  'label create': ['(<name> | --name <text>)', '"Infrastructure" --color indigo'],
  'label update': ['<label-ref>', 'infra --name "Platform"'],
  'label delete': ['<label-ref> --yes', 'infra --yes'],
  'task view': ['<task-ref> [<task-ref> ...]', 'PID-201 PID-202'],
  'task create': ['(<title> | --title <text>)', '"Write release notes" -p PID --priority high', '"Draft a runbook" -p PID --desc - < runbook.md'],
  'task update': ['<task-ref> [<task-ref> ...]', 'PID-201 --status progress --due 2026-12-01'],
  'task claim': ['(<task-ref> | --next)', 'PID-201 --agent worker-a --ttl 4h', '--next -p PID --agent worker-a'],
  'task release': ['<task-ref>', 'PID-201 --status todo'],
  'task start': ['<task-ref>', 'PID-201 -a me'],
  'task done': ['<task-ref> [<task-ref> ...]', 'PID-201 PID-202 --comment "Verified the release."'],
  'task cancel': ['<task-ref> [<task-ref> ...]', 'PID-201 --comment "Superseded by PID-202."'],
  'task reopen': ['<task-ref>', 'PID-201 --status todo'],
  'task delete': ['<task-ref> --yes', 'PID-201 --yes'],
  'subtask list': ['<task-ref>', 'PID-201'],
  'subtask add': ['<task-ref> (<title> | --title <text>)', 'PID-201 "Check the screenshots"'],
  'subtask update': ['<task-ref> <subtask-id>', 'PID-201 s_01_1 --note "Ready for review."'],
  'subtask done': ['<task-ref> (<target> ... | --all)', 'PID-201 1 2 --note "Verified."', 'PID-201 --all'],
  'subtask undone': ['<task-ref> <subtask-id>', 'PID-201 s_01_1'],
  'subtask promote': ['<task-ref> <subtask-id>', 'PID-201 s_01_1'],
  'subtask remove': ['<task-ref> <subtask-id>', 'PID-201 s_01_1'],
  'comment list': ['<task-ref>', 'PID-201'],
  'comment add': ['<task-ref> [<text> | --body <text-or-> | --body-file <path>]', 'PID-201 "Ready for review." --needs-owner'],
  'comment update': ['<task-ref> <comment-id> [<text>]', 'PID-201 c_01_1 --clear-needs-owner'],
  'comment delete': ['<task-ref> <comment-id>', 'PID-201 c_01_1'],
  inbox: ['', '--unread -p PID'],
  'inbox read': ['(<notification-id> | --all)', '--all -p PID'],
  'inbox unread': ['<notification-id>', 'n_01_1'],
  'file download': ['<file-id>', 'f_01_1 -o ./screenshot.png'],
  'file delete': ['<file-id> --yes', 'f_01_1 --yes'],
  'doc view': ['<id-or-slug>', 'release-runbook -p PID'],
  'doc create': ['(<title> | --title <text>)', '"Release Runbook" -p PID --body-file runbook.md'],
  'doc update': ['<id-or-slug>', 'release-runbook -p PID --append "Check the build logs."'],
  'doc delete': ['<id-or-slug> --yes', 'release-runbook -p PID --yes'],
};

/** @type {Record<string, string[]>} */
const COMMAND_ALIASES = {
  workspace: ['status'],
  'project get': ['project', 'view'],
  'project show': ['project', 'view'],
  'project ls': ['projects'],
  'project list': ['projects'],
  'label add': ['label', 'create'],
  'label remove': ['label', 'delete'],
  'task get': ['task', 'view'],
  'task show': ['task', 'view'],
  'task edit': ['task', 'update'],
  'task set': ['task', 'update'],
  'task close': ['task', 'done'],
  'task complete': ['task', 'done'],
  'task finish': ['task', 'done'],
  'task rm': ['task', 'delete'],
  'task del': ['task', 'delete'],
  'task ls': ['tasks'],
  'task list': ['tasks'],
  'task comment': ['comment', 'add'],
  'subtask check': ['subtask', 'done'],
  'subtask ls': ['subtask', 'list'],
  'subtask delete': ['subtask', 'remove'],
  'comment remove': ['comment', 'delete'],
  'inbox list': ['inbox'],
  'file remove': ['file', 'delete'],
  'doc get': ['doc', 'view'],
  'doc show': ['doc', 'view'],
  'doc ls': ['docs'],
  'doc list': ['docs'],
  'doc remove': ['doc', 'delete'],
};

export const PARSE_OPTIONS = /** @type {const} */ ({
  help: { type: 'boolean', short: 'h' },
  json: { type: 'boolean' },
  url: { type: 'string', multiple: true },
  token: { type: 'string' },
  proxy: { type: 'string' },
  agent: { type: 'string' },
  'clear-token': { type: 'boolean' },
  'clear-proxy': { type: 'boolean' },
  project: { type: 'string', short: 'p' },
  parent: { type: 'string' },
  task: { type: 'string', short: 't' },
  status: { type: 'string', short: 's' },
  priority: { type: 'string' },
  assignee: { type: 'string', short: 'a' },
  label: { type: 'string', short: 'l', multiple: true },
  tag: { type: 'string', multiple: true },
  labels: { type: 'string' },
  'add-label': { type: 'string', multiple: true },
  'remove-label': { type: 'string', multiple: true },
  deps: { type: 'string' },
  dep: { type: 'string', multiple: true },
  'add-dep': { type: 'string', multiple: true },
  'remove-dep': { type: 'string', multiple: true },
  'depends-on': { type: 'string', multiple: true },
  'blocked-by': { type: 'string', multiple: true },
  due: { type: 'string' },
  start: { type: 'string' },
  estimate: { type: 'string' },
  desc: { type: 'string', short: 'd' },
  description: { type: 'string' },
  'desc-file': { type: 'string' },
  'append-desc': { type: 'string' },
  append: { type: 'string' },
  slug: { type: 'string' },
  pinned: { type: 'boolean' },
  unpinned: { type: 'boolean' },
  output: { type: 'string', short: 'o' },
  subtask: { type: 'string', multiple: true },
  note: { type: 'string' },
  body: { type: 'string' },
  'body-file': { type: 'string' },
  file: { type: 'string', short: 'f' },
  repo: { type: 'string' },
  pr: { type: 'string' },
  commit: { type: 'string' },
  verified: { type: 'string' },
  'discovered-from': { type: 'string' },
  state: { type: 'string' },
  head: { type: 'string' },
  'pr-url': { type: 'string' },
  'merged-at': { type: 'string' },
  merged: { type: 'boolean' },
  draft: { type: 'boolean' },
  comment: { type: 'string' },
  id: { type: 'string' },
  title: { type: 'string' },
  name: { type: 'string' },
  key: { type: 'string' },
  color: { type: 'string' },
  icon: { type: 'string' },
  lead: { type: 'string' },
  team: { type: 'string' },
  recur: { type: 'string' },
  query: { type: 'string', short: 'q' },
  sort: { type: 'string' },
  dir: { type: 'string' },
  limit: { type: 'string', short: 'n' },
  'if-rev': { type: 'string' },
  'add-milestone': { type: 'string', multiple: true },
  'remove-milestone': { type: 'string', multiple: true },
  archived: { type: 'boolean' },
  ready: { type: 'boolean' },
  claimed: { type: 'string' },
  next: { type: 'boolean' },
  force: { type: 'boolean' },
  ttl: { type: 'string' },
  'needs-owner': { type: 'boolean' },
  'clear-needs-owner': { type: 'boolean' },
  unread: { type: 'boolean' },
  all: { type: 'boolean' },
  type: { type: 'string' },
  archive: { type: 'boolean' },
  restore: { type: 'boolean' },
  fav: { type: 'boolean' },
  'no-fav': { type: 'boolean' },
  private: { type: 'boolean' },
  done: { type: 'boolean' },
  undone: { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
});

/**
 * @typedef {ReturnType<typeof parseCliArgs>['opts']} ParsedCliValues
 * @typedef {Omit<ParsedCliValues, 'url'> & { url?: string | undefined }} CliOpts
 */

/**
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  try {
    const { values, positionals, tokens } = parseArgs({
      args: argv,
      allowPositionals: true,
      allowNegative: true,
      strict: true,
      tokens: true,
      options: PARSE_OPTIONS,
    });
    return { opts: values, positionals, tokens };
  } catch (err) {
    if (errorCode(err)?.startsWith('ERR_PARSE_ARGS_') === true) {
      throw new CliUsageError(errorMessage(err), { cause: err });
    }
    throw err;
  }
}

export class CliUsageError extends Error {}

/**
 * @param {string[]} pos
 * @returns {{ pos: string[]; alias?: string | undefined }}
 */
export function resolveCommand(pos) {
  for (const length of [2, 1]) {
    const label = pos.slice(0, length).join(' ');
    const target = Object.hasOwn(COMMAND_ALIASES, label) ? COMMAND_ALIASES[label] : undefined;
    if (target) {
      return { pos: [...target, ...pos.slice(length)], alias: label };
    }
  }
  return { pos };
}

const STDIN_FLAGS = new Set(['desc', 'body', 'note', 'comment', 'append', 'append-desc']);
/** @type {Record<string, string>} */
const FLAG_VALUES = {
  priority: PRIOS.map(({ id }) => id).join('|'),
  state: 'open|merged|closed',
  sort: [...VIEW_SORT_OPTIONS.map(([id]) => id), 'key', 'ready'].join('|'),
  dir: 'asc|desc|1|-1',
  claimed: 'none|any|agent',
};

/** @param {string} flag @param {string} cmd @param {string} label */
function formatHelpFlag(flag, cmd, label) {
  /** @type {Record<string, { readonly type: 'string' | 'boolean'; readonly short?: string; readonly multiple?: boolean }>} */
  const optionMap = PARSE_OPTIONS;
  const spec = optionMap[flag];
  if (!spec) {
    return `--${flag}`;
  }
  const name = `${spec.short !== undefined ? `-${spec.short}, ` : ''}--${flag}`;
  if (spec.type === 'boolean') {
    return name;
  }
  let value = FLAG_VALUES[flag] ?? 'value';
  if (flag === 'status') {
    const statuses = cmd === 'project' ? Object.keys(PSTAT) : STATUSES.map(({ id }) => id);
    if (cmd === 'tasks') {
      statuses.push('open');
    }
    value = (label === 'task claim' ? statuses.filter(id => !isClosedStatus(id)) : statuses).join('|');
  } else if (flag === 'type') {
    value = cmd === 'files' ? 'fig|pdf|zip|img|sheet|doc|code|other|all' : 'blocker|mention|assign|comment|update|all';
  } else if (STDIN_FLAGS.has(flag)) {
    value = 'text-or-';
  }
  return `${name} <${value}>${spec.multiple === true && flag !== 'url' ? ' (repeatable)' : ''}`;
}

/**
 * @param {string} cmd
 * @param {string | undefined} sub
 * @param {string[] | Record<string, string[]>} entry
 * @returns {{ label: string; commandFlags: string[]; subcommands: string[]; syntax: string; examples: string[] }}
 */
function resolveHelpParts(cmd, sub, entry) {
  const hasSubcommands = !Array.isArray(entry);
  const subKey = sub ?? '';
  const label = hasSubcommands && subKey !== '' ? `${cmd} ${subKey}` : cmd;
  const flags = hasSubcommands ? entry[subKey] : entry;
  const commandFlags = flags ? flags.filter(flag => !GLOBAL_FLAGS.has(flag)) : [];
  const subcommands = hasSubcommands && subKey === '' ? Object.keys(entry).filter(key => key !== '') : [];
  const helpSpec = flags ? COMMAND_HELP[label === 'config' ? 'config show' : label] : undefined;
  const syntax = helpSpec ? helpSpec[0] : '<subcommand> [flags]';
  const examples = helpSpec ? helpSpec.slice(1) : [`${subcommands[0] ?? ''} --help`];
  return { label, commandFlags, subcommands, syntax, examples };
}

/**
 * @param {string} cmd
 * @param {string | undefined} sub
 * @param {string[] | Record<string, string[]>} entry
 * @param {string | undefined} alias
 * @returns {string[]}
 */
function buildCommandHelpLines(cmd, sub, entry, alias) {
  const { label, commandFlags, subcommands, syntax, examples } = resolveHelpParts(cmd, sub, entry);
  const displayLabel = alias ?? label;
  const usage = [`Usage: gr8r ${displayLabel}`, syntax, commandFlags.length > 0 ? '[flags]' : ''].filter(part => part !== '').join(' ');
  const lines = [usage];
  if (subcommands.length > 0) {
    lines.push('', `Subcommands: ${subcommands.join(', ')}`, `Run "gr8r ${cmd} <subcommand> --help" for details.`);
  }
  if (commandFlags.length > 0) {
    lines.push('', 'Command flags:', ...commandFlags.map(flag => `  ${formatHelpFlag(flag, cmd, label)}`));
  }
  lines.push(
    '',
    `Global flags: ${[...GLOBAL_FLAGS].map(flag => formatHelpFlag(flag, cmd, label)).join('; ')}`,
    '',
    examples.length === 1 ? 'Example:' : 'Examples:',
    ...examples.map(example => `  gr8r ${displayLabel} ${example}`),
  );
  if (cmd === 'pr-sync') {
    lines.push('', 'Put the server --url before pr-sync. Use - or pipe JSON to read from stdin.');
  }
  if (commandFlags.some(flag => STDIN_FLAGS.has(flag))) {
    lines.push('', 'Use - to read text from stdin. For values starting with a dash, use --flag=-foo.');
  }
  return lines;
}

/**
 * @param {string[]} pos
 * @param {HelpStreams} streams
 * @param {string | undefined} alias
 * @returns {number}
 */
export function showCommandHelp(pos, { stdout, stderr }, alias) {
  const cmd = pos[0] ?? '';
  const sub = pos[1];
  const entry = Object.hasOwn(COMMAND_FLAGS, cmd) ? COMMAND_FLAGS[cmd] : undefined;
  if (!entry) {
    stderr(`Unknown command: ${cmd}. Run "gr8r --help" for usage.`);
    return 1;
  }
  if (!Array.isArray(entry) && sub !== undefined && sub !== '' && !Object.hasOwn(entry, sub)) {
    stderr(`Unknown subcommand: ${cmd} ${sub}. Run "gr8r ${cmd} --help" for subcommands or "gr8r --help" for all commands.`);
    return 1;
  }
  stdout(buildCommandHelpLines(cmd, sub, entry, alias).join('\n'));
  return 0;
}

/**
 * @param {string} cmd
 * @param {string | undefined} sub
 * @param {CliOpts} opts
 * @returns {void}
 */
export function validateCommandFlags(cmd, sub, opts) {
  const entry = Object.hasOwn(COMMAND_FLAGS, cmd) ? COMMAND_FLAGS[cmd] : undefined;
  if (!entry) {
    return;
  }
  /** @type {string[]} */
  let flagList;
  let cmdLabel;
  if (Array.isArray(entry)) {
    flagList = entry;
    cmdLabel = cmd;
  } else {
    const subKey = sub ?? '';
    const subFlags = Object.hasOwn(entry, subKey) ? entry[subKey] : undefined;
    if (!subFlags) {
      return;
    }
    flagList = subFlags;
    cmdLabel = subKey !== '' ? `${cmd} ${subKey}` : cmd;
  }
  const allowed = new Set(flagList);
  for (const [flag, value] of Object.entries(opts)) {
    if (value === undefined || GLOBAL_FLAGS.has(flag) || allowed.has(flag)) {
      continue;
    }
    throw new CliUsageError(`Flag --${flag} is not supported for "${cmdLabel}"`);
  }
}

/**
 * @param {string} label
 * @param {string | undefined} value
 * @param {string} [hint]
 * @returns {never}
 */
export function unexpectedOperand(label, value, hint = `Run: gr8r ${label} --help`) {
  throw new CliUsageError(`Unexpected argument ${JSON.stringify(value)} for "${label}". ${hint}`);
}

/**
 * @param {string} label
 * @param {boolean} nested
 * @param {CliOpts} opts
 * @returns {number}
 */
function maxOperandsFor(label, nested, opts) {
  switch (label) {
    case 'config':
    case 'config show':
    case 'config set':
    case 'inbox':
      return 0;
    case 'inbox read':
      return opts.all === true ? 0 : 1;
    case 'task claim':
      return opts.next === true ? 0 : 1;
    case 'project create':
    case 'label create':
      return opts.name !== undefined ? 0 : 1;
    case 'task create':
    case 'doc create':
      return opts.title !== undefined ? 0 : 1;
    case 'subtask add':
      return opts.title !== undefined ? 1 : 2;
    case 'subtask update':
    case 'subtask undone':
    case 'subtask promote':
    case 'subtask remove':
    case 'comment delete':
      return 2;
    case 'comment add':
    case 'comment update':
      return (label === 'comment add' ? 1 : 2) + (opts.body === undefined && opts['body-file'] === undefined ? 1 : 0);
    case 'attach':
      return opts.task !== undefined && opts.task !== '' ? 1 : 2;
    case 'search':
      return opts.query !== undefined ? 0 : Number.POSITIVE_INFINITY;
    case 'subtask done':
      return opts.all === true ? 1 : Number.POSITIVE_INFINITY;
    case 'task view':
    case 'task update':
    case 'task done':
    case 'task cancel':
    case 'pr-sync': // The source determines the allowed operands.
      return Number.POSITIVE_INFINITY;
    default:
      return nested ? 1 : 0;
  }
}

/**
 * @param {string[]} pos
 * @param {CliOpts} opts
 * @returns {void}
 */
export function validateOperands(pos, opts) {
  const [cmd = '', sub, ...rest] = pos;
  const entry = Object.hasOwn(COMMAND_FLAGS, cmd) ? COMMAND_FLAGS[cmd] : undefined;
  if (!entry) {
    return;
  }
  const nested = !Array.isArray(entry);
  if (nested && !Object.hasOwn(entry, sub ?? '')) {
    if (cmd === 'inbox') {
      unexpectedOperand(cmd, sub);
    }
    return;
  }
  const label = nested && sub !== undefined && sub !== '' ? `${cmd} ${sub}` : cmd;
  const operands = nested ? rest : [sub, ...rest].filter(value => value !== undefined);
  const max = maxOperandsFor(label, nested, opts);
  if (operands.length > max) {
    const extra = operands[max];
    const hint = label === 'tasks' && extra !== undefined ? `To filter by project, use: gr8r tasks -p ${extra}` : undefined;
    unexpectedOperand(label, extra, hint);
  }
}

/**
 * @param {string} cmd
 * @param {string | undefined} sub
 * @param {CliOpts} opts
 * @returns {void}
 */
function normalizeDescriptionAliases(cmd, sub, opts) {
  if (cmd === 'task' && (sub === 'create' || sub === 'update') && opts.body !== undefined) {
    if (opts.desc !== undefined || opts.description !== undefined) {
      throw new CliUsageError('Pass only one of --desc, --description, or --body');
    }
    opts.desc = opts.body;
    delete opts.body;
  }
  if (opts.description !== undefined) {
    if (opts.desc !== undefined) {
      throw new CliUsageError('Pass either --desc or --description, not both');
    }
    opts.desc = opts.description;
    delete opts.description;
  }
}

/**
 * @param {string} cmd
 * @param {string | undefined} sub
 * @param {CliOpts} opts
 * @returns {void}
 */
export function normalizeFlagAliases(cmd, sub, opts) {
  normalizeDescriptionAliases(cmd, sub, opts);
  if (opts.tag) {
    opts.label = [...(opts.label ?? []), ...opts.tag];
    delete opts.tag;
  }
  if (opts['depends-on'] || opts['blocked-by']) {
    const target = cmd === 'task' && sub === 'create' ? 'dep' : 'add-dep';
    opts[target] = [...(opts[target] ?? []), ...(opts['depends-on'] ?? []), ...(opts['blocked-by'] ?? [])];
    delete opts['depends-on'];
    delete opts['blocked-by'];
  }
  if ((cmd === 'task' || cmd === 'tasks') && opts.status !== undefined) {
    const normalized = normalizeTaskStatus(opts.status);
    if (normalized !== undefined) {
      opts.status = normalized;
    }
  }
}

/**
 * @param {string} raw
 * @returns {number}
 */
export function parseIfRev(raw) {
  const rev = Number(raw);
  if (!Number.isInteger(rev) || rev < 0) {
    throw new CliUsageError(`Invalid --if-rev "${raw}": expected non-negative integer`);
  }
  return rev;
}

/**
 * @param {URLSearchParams} params
 * @param {string} key
 * @param {string | undefined} value
 * @returns {void}
 */
export function setNonEmptyParam(params, key, value) {
  if (value !== undefined && value !== '') {
    params.set(key, value);
  }
}

/**
 * @param {JsonRecord} body
 * @param {string} key
 * @param {string | undefined} value
 * @returns {void}
 */
export function setNonEmptyField(body, key, value) {
  if (value !== undefined && value !== '') {
    body[key] = value;
  }
}
