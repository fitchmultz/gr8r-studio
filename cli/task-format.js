import { asRecord, bool, displayValue, nonEmptyStr, num, optNum, optRec, rec, recs, str, strList } from './json.js';

/**
 * @import { JsonRecord } from './json.js'
 */

/**
 * @param {{ archived?: unknown }} project
 * @returns {string}
 */
export const projectArchiveNote = project => (project.archived === true ? ' (archived)' : '');

/**
 * @param {{ archived?: unknown; projectArchived?: unknown }} task
 * @returns {string}
 */
export const taskArchiveNote = task => `${task.archived === true ? ' (task archived)' : ''}${task.projectArchived === true ? ' (project archived)' : ''}`;

/**
 * @param {JsonRecord} task
 * @returns {string}
 */
export const formatTaskStatus = task => str(task, 'status') + taskArchiveNote(task);

/**
 * @param {JsonRecord} t
 * @param {unknown} rev
 * @returns {string[]}
 */
function formatTaskHeaderLines(t, rev) {
  const projectLabel = nonEmptyStr(t, 'projectKey') !== '' ? nonEmptyStr(t, 'projectKey') : str(t, 'project');
  const assignee = nonEmptyStr(t, 'assigneeName') !== '' ? nonEmptyStr(t, 'assigneeName') : 'Unassigned';
  const due = nonEmptyStr(t, 'due');
  const start = nonEmptyStr(t, 'start');
  const estimate = nonEmptyStr(t, 'estimate');
  const claimedBy = nonEmptyStr(t, 'claimedBy');
  const claimedAt = optNum(t, 'claimedAt');
  const parentKey = nonEmptyStr(t, 'parentKey');
  const parentTitle = nonEmptyStr(t, 'parentTitle');
  const discoveredFromKey = nonEmptyStr(t, 'discoveredFromKey');

  const lines = [
    `${str(t, 'key')}  ${str(t, 'title')}`,
    `Status: ${formatTaskStatus(t)} | Priority: ${str(t, 'priority')} | Project: ${projectLabel} (${str(t, 'projectName')}) | Rev: ${displayValue(rev)}`,
    `Assignee: ${assignee}${due !== '' ? ` | Due: ${due}` : ''}${start !== '' ? ` | Start: ${start}` : ''}${estimate !== '' ? ` | Est: ${estimate}` : ''}`,
  ];
  if (claimedBy !== '') {
    lines.push(`Claimed by: ${claimedBy}${claimedAt !== undefined && claimedAt !== 0 ? ` (${new Date(claimedAt).toISOString()})` : ''}`);
  }
  if (parentKey !== '') {
    lines.push(`Parent: ${parentKey}${parentTitle !== '' ? ` (${parentTitle})` : ''}`);
  }
  if (discoveredFromKey !== '') {
    lines.push(`Discovered from: ${discoveredFromKey}`);
  }
  return lines;
}

/**
 * @param {JsonRecord} t
 * @returns {string[]}
 */
function formatTaskRelationsLines(t) {
  /** @type {string[]} */
  const lines = [];
  const spawnedTasks = recs(t, 'spawnedTasks');
  if (spawnedTasks.length > 0) {
    lines.push(`Spawned follow-ups: ${spawnedTasks.map(other => str(other, 'key')).join(', ')}`);
  }
  const receipt = optRec(t, 'receipt');
  if (receipt) {
    const entries = ['summary', 'commit', 'pr', 'verified', 'agent'].filter(key => nonEmptyStr(receipt, key) !== '');
    if (entries.length > 0) {
      lines.push('Receipt:', ...entries.map(key => `  ${key}: ${str(receipt, key)}`));
    }
  }
  const labels = strList(t, 'labels');
  if (labels.length > 0) {
    lines.push(`Labels: ${labels.join(', ')}`);
  }
  const depKeys = strList(t, 'depKeys');
  if (depKeys.length > 0) {
    const openDepKeys = strList(t, 'openDepKeys');
    const openSuffix = openDepKeys.length > 0 ? ` (open: ${openDepKeys.join(', ')})` : ' (all resolved)';
    lines.push(`Blocked by: ${depKeys.join(', ')}${openSuffix}`);
  }
  const blocksKeys = strList(t, 'blocksKeys');
  if (blocksKeys.length > 0) {
    lines.push(`Blocks: ${blocksKeys.join(', ')}`);
  }
  return lines;
}

/**
 * @param {JsonRecord} t
 * @returns {string[]}
 */
function formatTaskMediaLines(t) {
  /** @type {string[]} */
  const lines = [];
  const prs = recs(t, 'prs');
  if (prs.length > 0) {
    lines.push('Pull requests:');
    for (const pr of prs) {
      const prState = str(pr, 'state');
      const stateTag = prState === 'open' && bool(pr, 'draft') ? 'draft' : prState;
      const line = `  [${stateTag}] ${str(pr, 'repo')}#${displayValue(pr.number)}  ${str(pr, 'title')}  ${str(pr, 'url')}`;
      lines.push(line.replace(/\s{2,}/g, '  '));
    }
  }
  const attachments = recs(t, 'attachments');
  if (attachments.length > 0) {
    const formatted = attachments.map(a => {
      const id = nonEmptyStr(a, 'id');
      const blobId = nonEmptyStr(a, 'blobId');
      return `${id !== '' ? `[${id}] ` : ''}${str(a, 'name')} (${str(a, 'size')}${blobId !== '' ? ', persisted' : ''})`;
    });
    lines.push(`Attachments (${attachments.length}): ${formatted.join(', ')}`);
  }
  const descMarkdown = nonEmptyStr(t, 'descMarkdown');
  if (descMarkdown !== '') {
    lines.push('', '--- Description ---', descMarkdown);
  }
  return lines;
}

/**
 * @param {JsonRecord} t
 * @param {JsonRecord[]} subIssues
 * @returns {string[]}
 */
function formatSubIssuesLines(t, subIssues) {
  if (subIssues.length === 0) {
    return [];
  }
  const doneCount = optNum(t, 'childDoneCount') ?? 0;
  const totalCount = optNum(t, 'childCount') ?? subIssues.length;
  const lines = ['', `--- Sub-issues (${doneCount}/${totalCount}) ---`];
  for (const c of subIssues) {
    const assigneeName = nonEmptyStr(c, 'assigneeName');
    lines.push(`- [${str(c, 'status')}] ${str(c, 'key')}  ${str(c, 'title')}${assigneeName !== '' ? ` (@${assigneeName})` : ''}`);
  }
  return lines;
}

/**
 * @param {JsonRecord} t
 * @returns {string[]}
 */
function formatSubtasksLines(t) {
  const subtasks = recs(t, 'subtasks');
  if (subtasks.length === 0) {
    return [];
  }
  const lines = ['', `--- Subtasks (${num(t, 'subtaskDoneCount')}/${num(t, 'subtaskCount')}) ---`];
  for (const s of subtasks) {
    const due = nonEmptyStr(s, 'due');
    const note = nonEmptyStr(s, 'note');
    lines.push(`- [${bool(s, 'done') ? 'x' : ' '}] ${str(s, 'id')}  ${str(s, 'title')}${due !== '' ? ` (due ${due})` : ''}`);
    if (note !== '') {
      lines.push(`    note: ${note}`);
    }
  }
  return lines;
}

/**
 * @param {JsonRecord[]} comments
 * @returns {string[]}
 */
function formatCommentsLines(comments) {
  if (comments.length === 0) {
    return [];
  }
  const lines = ['', `--- Comments (${comments.length}) ---`];
  for (const c of comments) {
    const byName = nonEmptyStr(c, 'byName');
    const author = byName !== '' ? byName : str(c, 'by');
    const agent = nonEmptyStr(c, 'agent');
    const who = `${author}${agent !== '' ? ` [${agent}]` : ''}`;
    const ownerTag = bool(c, 'needsOwner') ? ' [NEEDS OWNER]' : '';
    lines.push(`[${str(c, 'id')}] ${who}${ownerTag} (${new Date(num(c, 'at')).toISOString()}): ${str(c, 'text')}`);
  }
  return lines;
}

/**
 * @param {JsonRecord} t
 * @param {JsonRecord[]} subIssues
 * @param {JsonRecord[]} comments
 * @returns {string[]}
 */
function formatTaskChildrenLines(t, subIssues, comments) {
  return [...formatSubIssuesLines(t, subIssues), ...formatSubtasksLines(t), ...formatCommentsLines(comments)];
}

/**
 * @param {unknown} payload
 * @returns {string}
 */
export function formatTaskDetail(payload) {
  const data = asRecord(payload);
  const t = rec(data, 'task');
  const subIssues = recs(data, 'subIssues');
  const comments = recs(data, 'comments');
  return [
    ...formatTaskHeaderLines(t, data.rev),
    ...formatTaskRelationsLines(t),
    ...formatTaskMediaLines(t),
    ...formatTaskChildrenLines(t, subIssues, comments),
  ].join('\n');
}
