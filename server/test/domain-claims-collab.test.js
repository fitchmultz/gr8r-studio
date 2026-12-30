import { test } from 'node:test';
import assert from 'node:assert/strict';
import { required } from './json-helpers.js';
import { markdownToHtml } from '../../src/core/markdown/to-html.js';
import { DEFAULT_CLAIM_TTL_MS, DomainError, createDefaultState } from '../../src/core/domain/base.js';
import {
  addComment,
  addSubtask,
  claimNextReadyTask,
  claimTask,
  releaseTask,
  toggleReaction,
  updateComment,
  updateSubtask,
} from '../../src/core/domain/actions.js';
import { applyTaskPatch } from '../../src/core/domain/edit-task.js';
import { applyWorkspacePatch } from '../../src/core/domain/merge.js';
import {
  attachFileRecord,
  createDoc,
  deleteDoc,
  deleteWorkspaceFile,
  docsOfProject,
  fileTypeFromName,
  formatDocForApi,
  updateDoc,
} from '../../src/core/domain/files.js';
import { commentsOfTask, isClaimActive, isTaskBlocked, isTaskReady } from '../../src/core/domain/lookups.js';
import { createProject, deleteProject, duplicateProject, updateProject } from '../../src/core/domain/projects.js';
import { createTask, deleteTasks, duplicateTask } from '../../src/core/domain/tasks.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { formatTaskForApi, queryTasks, searchWorkspace } from '../../src/core/domain/query.js';
import { markAllNotifsRead, mentionsWorkspaceOwner, pushNotif, queryInbox, setNotifRead } from '../../src/core/domain/activity.js';
import { syncGitHubPullRequests } from '../../src/core/domain/github.js';

const FIXED_NOW = Date.UTC(2026, 10, 14, 18, 0, 0);

await test('a claim in a task patch checks the destination project and the requested archive state', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const source = createProject(data, { key: 'AA', name: 'Alpha' });
  const target = createProject(data, { key: 'BB', name: 'Beta' });
  const task = createTask(data, { project: source.id, title: 'First' });
  updateProject(data, target, { archived: true });
  const claim = { project: target.id, claimedBy: 'pi:worker' };
  assert.throws(() => applyTaskPatch(data, task, claim), { status: 409, message: /project BB is archived/ });
  assert.throws(() => applyTaskPatch(data, task, { ...claim, archived: true }), { status: 409, message: /archived task .*project BB is also archived/ });
  assert.equal(task.project, source.id);
  assert.ok((task.claimedBy ?? '') === '');
});

await test('agent claims, --ready queue ordering, dependency unblocking, and claim cleanup enforce multi-agent invariants', () => {
  const state = createDefaultState(FIXED_NOW);
  const p = createProject(state.data, { name: 'Swarm Queue', key: 'SWM' }, { now: FIXED_NOW });
  const blocker = createTask(state.data, { project: p.id, title: 'Step 1: Schema', priority: 'medium', status: 'todo' }, { now: FIXED_NOW });
  const blocked = createTask(state.data, { project: p.id, title: 'Step 2: API', priority: 'urgent', status: 'todo', deps: [blocker.key] }, { now: FIXED_NOW });
  const urgentReady = createTask(state.data, { project: p.id, title: 'Hotfix', priority: 'high', status: 'todo' }, { now: FIXED_NOW });

  assert.equal(isTaskBlocked(state.data, blocked), true);
  assert.equal(isTaskReady(state.data, blocked), false);
  assert.equal(isTaskReady(state.data, blocker), true);

  // --ready orders urgent/high before medium and excludes blocked tasks.
  assert.deepEqual(
    queryTasks(state.data, { project: p.id, ready: true, status: 'open' }).map(t => t.key),
    [urgentReady.key, blocker.key],
  );

  // Claiming a blocked task without --force fails with 409.
  assert.throws(() => claimTask(state.data, blocked, { agent: 'pi:worker-1', now: FIXED_NOW + 10 }), DomainError);

  // claimNextReadyTask atomically claims the highest-priority ready slice.
  const firstClaimed = claimNextReadyTask(state.data, { project: p.id }, { agent: 'pi:worker-1', now: FIXED_NOW + 20 });
  assert.ok(firstClaimed);
  assert.equal(firstClaimed.key, urgentReady.key);
  assert.equal(firstClaimed.status, 'progress');
  assert.equal(firstClaimed.claimedBy, 'pi:worker-1');

  // Idempotent re-claim by the same agent succeeds; competing agent gets 409 unless --force.
  const actLenBeforeReclaim = state.data.activity.length;
  const reclaimedSame = claimTask(state.data, urgentReady, { agent: 'pi:worker-1', now: FIXED_NOW + 30 });
  assert.equal(reclaimedSame.claimedBy, 'pi:worker-1');
  assert.equal(reclaimedSame.claimedAt, FIXED_NOW + 20);
  assert.equal(reclaimedSame.updated, FIXED_NOW + 20);
  assert.equal(state.data.activity.length, actLenBeforeReclaim);
  assert.throws(() => claimTask(state.data, urgentReady, { agent: 'pi:worker-2', now: FIXED_NOW + 40 }), DomainError);
  assert.equal(claimTask(state.data, urgentReady, { agent: 'pi:worker-2', force: true, now: FIXED_NOW + 50 }).claimedBy, 'pi:worker-2');
  assert.equal(urgentReady.claimedAt, FIXED_NOW + 50);

  // Next worker gets blocker; third worker sees empty queue (null).
  const secondClaimed = claimNextReadyTask(state.data, { project: p.id }, { agent: 'pi:worker-3', now: FIXED_NOW + 60 });
  assert.ok(secondClaimed);
  assert.equal(secondClaimed.key, blocker.key);
  assert.equal(claimNextReadyTask(state.data, { project: p.id }, { agent: 'pi:worker-4', now: FIXED_NOW + 70 }), null);

  // Completing blocker clears its claim AND unblocks Step 2 in the ready queue.
  applyTaskPatch(state.data, blocker, { status: 'done' }, { agent: 'pi:worker-3', now: FIXED_NOW + 80 });
  assert.equal(blocker.claimedBy, null);
  assert.equal(isTaskReady(state.data, blocked), true);

  const cmt = addComment(state.data, blocked, 'Ready to start', { agent: 'pi:worker-4', now: FIXED_NOW + 90 });
  assert.equal(cmt.agent, 'pi:worker-4');

  // Explicit release returns task to todo and clears claim.
  releaseTask(state.data, urgentReady, { status: 'todo', agent: 'pi:worker-2', now: FIXED_NOW + 100 });
  assert.equal(urgentReady.claimedBy, null);
  assert.equal(urgentReady.status, 'todo');

  // Fractional drag-drop orders sort numerically in --ready, and concurrent todo patches scrub claims.
  const pOrder = createProject(state.data, { name: 'Order Tie-Break', key: 'ORD' }, { now: FIXED_NOW });
  const ordA = createTask(state.data, { project: pOrder.id, title: 'Ord 5', priority: 'medium', status: 'todo', order: 5 }, { now: FIXED_NOW });
  const midDrag = createTask(state.data, { project: pOrder.id, title: 'Ord 5.001', priority: 'medium', status: 'todo', order: 5.001 }, { now: FIXED_NOW });
  const lateInt = createTask(state.data, { project: pOrder.id, title: 'Ord 6', priority: 'medium', status: 'todo', order: 6 }, { now: FIXED_NOW });
  createTask(state.data, { project: pOrder.id, title: 'In review', priority: 'urgent', status: 'review' }, { now: FIXED_NOW });
  assert.deepEqual(
    queryTasks(state.data, { project: pOrder.id, ready: true, status: 'open' }).map(t => t.key),
    [ordA.key, midDrag.key, lateInt.key],
  );
  claimTask(state.data, midDrag, { agent: 'pi:worker-9', now: FIXED_NOW + 110 });
  applyWorkspacePatch(state, { tasks: { updated: { [midDrag.id]: { fields: { set: { status: 'todo' } } } } } });
  assert.equal(midDrag.claimedBy, null);
  assert.equal(isTaskReady(state.data, midDrag), true);

  const sub = addSubtask(state.data, ordA, 'Wire subtask attribution', { agent: 'pi:worker-9', now: FIXED_NOW + 120 });
  updateSubtask(state.data, ordA, sub.id, { assignee: 'me', due: '2026-12-01' }, { agent: 'pi:worker-9', now: FIXED_NOW + 121 });
  assert.equal(required(state.data.activity[0]).agent, 'pi:worker-9');
  assert.equal(required(state.data.activity[1]).agent, 'pi:worker-9');
});

await test('live inbox keeps blockers, mentions, and human or GitHub updates without routine agent noise', () => {
  const state = createDefaultState(FIXED_NOW);
  const p = createProject(state.data, { name: 'Inbox Flow', key: 'IBX' }, { now: FIXED_NOW });
  const t = createTask(state.data, { project: p.id, title: 'Rotate webhook secret', assignee: state.data.me }, { now: FIXED_NOW });

  // Owner's own interactive comments/edits (no agent, no --needs-owner) produce zero Inbox noise.
  addComment(state.data, t, 'Checking current secret store', { now: FIXED_NOW + 10 });
  applyTaskPatch(state.data, t, { status: 'progress' }, { now: FIXED_NOW + 20 });
  assert.equal(queryInbox(state.data).length, 0);

  // Code-fenced `@owner` does not trigger a false mention; real `@owner` does.
  assert.equal(mentionsWorkspaceOwner(state.data, 'Run `@owner` in shell'), false);
  assert.equal(mentionsWorkspaceOwner(state.data, 'Install @fitchmultz/pi-subagents, @earendil-works/pi-ai, or @mitch.tools/package'), false);
  assert.equal(mentionsWorkspaceOwner(state.data, 'Please confirm, @owner.'), true);
  createTask(state.data, { project: p.id, title: 'Code span desc', descMarkdown: 'Run `@owner` in shell' }, { agent: 'pi:worker-1', now: FIXED_NOW + 25 });
  assert.equal(queryInbox(state.data, { type: 'mention' }).length, 0);
  addComment(state.data, t, 'Please confirm, @owner.', { agent: 'pi:worker-1', now: FIXED_NOW + 30 });
  assert.equal(queryInbox(state.data, { type: 'mention', unread: true }).length, 1);
  addComment(state.data, t, 'Installed @fitchmultz/pi-subagents', { agent: 'pi:worker-1', now: FIXED_NOW + 31 });
  assert.equal(queryInbox(state.data, { task: t.id }).length, 1);
  assert.equal(required(state.data.activity[0]).verb, 'commented on');
  assert.equal(required(state.data.activity[0]).agent, 'pi:worker-1');

  // Completing a recurring task as an agent emits neither a routine update nor an assign for the next occurrence.
  const rec = createTask(
    state.data,
    { project: p.id, title: 'Weekly audit', assignee: state.data.me, due: '2026-04-20', recur: 'Weekly' },
    { now: FIXED_NOW + 31 },
  );
  applyTaskPatch(state.data, rec, { status: 'done' }, { agent: 'pi:worker-1', now: FIXED_NOW + 32 });
  assert.equal(queryInbox(state.data, { type: 'assign' }).length, 0);
  assert.equal(queryInbox(state.data, { type: 'update' }).length, 0);

  // push_mention and push_assign preferences gate mention and assign Inbox notifications consistently.
  state.data.notifPrefs = { ...state.data.notifPrefs, push_mention: false, push_assign: false };
  addComment(state.data, t, 'Ping @owner.', { agent: 'pi:worker-1', now: FIXED_NOW + 35 });
  createTask(state.data, { project: p.id, title: 'Muted assign', assignee: state.data.me }, { agent: 'pi:worker-1', now: FIXED_NOW + 36 });
  assert.equal(queryInbox(state.data, { type: 'mention', unread: true }).length, 1);
  assert.equal(queryInbox(state.data, { type: 'comment' }).length, 0);
  assert.equal(queryInbox(state.data, { type: 'assign' }).length, 0);
  state.data.notifPrefs = { ...state.data.notifPrefs, push_mention: false, push_assign: true };
  const assignedWithMention = createTask(
    state.data,
    { project: p.id, title: 'Assigned handoff', assignee: state.data.me, descMarkdown: 'Please review @owner.' },
    { agent: 'pi:worker-1', now: FIXED_NOW + 36.5 },
  );
  const assignNotifs = queryInbox(state.data, { type: 'assign', task: assignedWithMention.id });
  assert.equal(assignNotifs.length, 0);
  deleteTasks(state.data, [assignedWithMention.id]);
  state.data.notifPrefs = { ...state.data.notifPrefs, push_mention: true, push_assign: true };

  // Member-authored updates still notify; skipStatusNotif and default snippets behave as before.
  state.data.members.push({ id: 'm2', name: 'Sam Rivera' });
  const tNoStatusNotif = createTask(state.data, { project: p.id, title: 'Atomic comment close' }, { now: FIXED_NOW + 36.7 });
  applyTaskPatch(state.data, tNoStatusNotif, { status: 'done' }, { by: 'm2', skipStatusNotif: true, now: FIXED_NOW + 36.8 });
  assert.equal(queryInbox(state.data, { task: tNoStatusNotif.id }).length, 0);
  const tCleanDone = createTask(state.data, { project: p.id, title: 'Clean done snippet' }, { now: FIXED_NOW + 36.85 });
  applyTaskPatch(state.data, tCleanDone, { status: 'done' }, { by: 'm2', now: FIXED_NOW + 36.9 });
  assert.equal(required(queryInbox(state.data, { task: tCleanDone.id })[0]).snippet, '');
  deleteTasks(state.data, [tNoStatusNotif.id, tCleanDone.id]);

  // Claiming an unassigned ready task does not emit spurious "assigned you" notifications.
  createTask(state.data, { project: p.id, title: 'Ready slice', assignee: null }, { now: FIXED_NOW + 37 });
  const claimed = claimNextReadyTask(state.data, { project: p.id, assignee: 'none' }, { agent: 'pi:worker-2', now: FIXED_NOW + 38 });
  assert.ok(claimed);
  assert.equal(claimed.claimedBy, 'pi:worker-2');
  createTask(state.data, { project: p.id, title: 'Already done', status: 'done', assignee: state.data.me }, { agent: 'pi:worker-2', now: FIXED_NOW + 39 });
  assert.equal(queryInbox(state.data, { type: 'assign' }).length, 0);

  // Explicit --needs-owner creates a blocker notification.
  const blockerText = 'Blocked on production DNS approval. '.repeat(10).trim();
  const blockerComment = addComment(state.data, t, blockerText, { agent: 'pi:worker-1', needsOwner: true, now: FIXED_NOW + 40 });
  const blockers = queryInbox(state.data, { type: 'blocker', unread: true });
  assert.equal(blockers.length, 1);
  assert.equal(required(blockers[0]).agent, 'pi:worker-1');
  assert.equal(required(blockers[0]).snippet, blockerText.slice(0, 240));
  assert.equal(blockerComment.text, blockerText);

  // GitHub PR opening ready -> moves task to review AND notifies Inbox with PR snippet.
  syncGitHubPullRequests(
    state.data,
    [{ repo: 'fitchmultz/gr8r-studio', number: 99, title: 'feat: rotate secret', body: `Closes ${t.key}`, state: 'open', draft: false }],
    { now: FIXED_NOW + 50 },
  );
  const updates = queryInbox(state.data, { type: 'update', task: t.id, unread: true });
  assert.equal(updates.length, 1);
  assert.match(required(required(updates[0]).snippet), /gr8r-studio#99/);

  // Marking individual and all notifications read updates unread counts; deleting the task cascades its notifications.
  setNotifRead(state.data, required(blockers[0]).id, true);
  assert.equal(queryInbox(state.data, { unread: true }).length, 2);
  assert.equal(markAllNotifsRead(state.data, { project: p.id }), 2);
  assert.equal(queryInbox(state.data, { unread: true }).length, 0);
  deleteTasks(
    state.data,
    state.data.tasks.map(x => x.id),
  );
  assert.equal(queryInbox(state.data).length, 0);
});

await test('cross-project follow-ups, structured completion receipts, and comment editing share the task domain', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const origin = createProject(data, { name: 'Overwatch', key: 'OVR' }, { now: FIXED_NOW });
  const target = createProject(data, { name: 'Pi Fork', key: 'PIF' }, { now: FIXED_NOW });
  const task = createTask(data, { project: origin.id, title: 'Main task' }, { now: FIXED_NOW });
  const followup = createTask(
    data,
    { project: target.id, title: 'Follow-up', discoveredFrom: task.key.toLowerCase(), receipt: { verified: false } },
    { now: FIXED_NOW },
  );
  assert.equal(followup.discoveredFrom, task.id);
  assert.equal(formatTaskForApi(data, followup).discoveredFromKey, task.key);
  assert.deepEqual(formatTaskForApi(data, task).spawnedTasks, [{ id: followup.id, key: followup.key, title: followup.title, status: 'todo' }]);
  assert.throws(() => applyTaskPatch(data, followup, { discoveredFrom: 'OVR-999' }), /Task not found: OVR-999/);
  assert.equal(followup.discoveredFrom, task.id);
  const seq = target.seq;
  assert.throws(() => createTask(data, { project: target.id, title: 'Bad ref', discoveredFrom: 'OVR-999' }), /Task not found: OVR-999/);
  assert.equal(target.seq, seq);
  applyTaskPatch(data, followup, { discoveredFrom: null }, { now: FIXED_NOW + 1 });
  assert.deepEqual(formatTaskForApi(data, task).spawnedTasks, []);
  applyTaskPatch(data, followup, { discoveredFrom: task.id, receipt: { commit: 'abc123' } }, { now: FIXED_NOW + 2 });
  assert.equal(followup.discoveredFrom, task.id);
  assert.deepEqual(followup.receipt, { commit: 'abc123', verified: false });

  const completion = 'Verified the follow-up. '.repeat(15).trim();
  applyTaskPatch(
    data,
    followup,
    { status: 'done', verified: true, pr: 'https://github.com/fitchmultz/pi/pull/6', sessionId: 'run-1' },
    { agent: 'pi:worker', comment: `${completion}\nLogs and additional context.`, now: FIXED_NOW + 3 },
  );
  assert.deepEqual(formatTaskForApi(data, followup).receipt, {
    summary: completion.slice(0, 240),
    commit: 'abc123',
    pr: 'https://github.com/fitchmultz/pi/pull/6',
    verified: true,
    sessionId: 'run-1',
    agent: 'pi:worker',
    at: FIXED_NOW + 3,
  });
  applyTaskPatch(data, followup, { status: 'todo' }, { agent: 'pi:worker', now: FIXED_NOW + 3.5 });
  assert.equal(followup.receipt, null);
  applyTaskPatch(data, followup, { status: 'done', commit: 'def456' }, { agent: 'pi:worker-2', comment: 'Second completion summary', now: FIXED_NOW + 3.8 });
  assert.deepEqual(formatTaskForApi(data, followup).receipt, {
    summary: 'Second completion summary',
    commit: 'def456',
    agent: 'pi:worker-2',
    at: FIXED_NOW + 3.8,
  });

  const longUnmatched = renderWithinCpuBudget('int a = *p; int b = *q; '.repeat(4000), 150);
  assert.ok(longUnmatched.includes('int a = *p;'));
  const imported = createTask(
    data,
    { project: origin.id, title: 'Completed import', status: 'done', receipt: { summary: 'Preserve the supplied summary' }, comment: 'Other text' },
    { agent: 'pi:importer', now: FIXED_NOW + 4 },
  );
  assert.deepEqual(imported.receipt, { summary: 'Preserve the supplied summary', agent: 'pi:importer', at: FIXED_NOW + 4 });

  const comment = addComment(data, followup, 'Draft notes', { agent: 'pi:worker', now: FIXED_NOW + 5 });
  assert.throws(() => updateComment(data, task, comment.id, { text: 'Wrong task' }), { status: 404 });
  assert.throws(() => updateComment(data, followup, comment.id, { text: '  ' }), /Comment text cannot be empty/);
  updateComment(data, followup, comment.id, { text: 'Needs review', needsOwner: true }, { agent: 'pi:worker', now: FIXED_NOW + 6 });
  assert.equal(comment.text, 'Needs review');
  assert.equal(comment.agent, 'pi:worker');
  assert.equal(comment.at, FIXED_NOW + 5);
  assert.equal(comment.editedAt, FIXED_NOW + 6);
  assert.equal(comment.needsOwner, true);
  assert.equal(required(queryInbox(data, { task: followup.id, type: 'blocker' })[0]).snippet, 'Needs review');
  updateComment(data, followup, comment.id, { needsOwner: false }, { now: FIXED_NOW + 7 });
  assert.equal(comment.needsOwner, false);
});

await test('only the original unnamed Pi session can upgrade its legacy UUIDv7 claim', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const project = createProject(data, { name: 'Claim upgrade', key: 'UP' }, { now: FIXED_NOW });
  const task = createTask(data, { project: project.id, title: 'Resume work' }, { now: FIXED_NOW });
  const sessionId = '019b7e01-1234-7123-89ab-1234deadbeef';
  const agent = 'pi:019b7e01-deadbeef';
  claimTask(data, task, { agent: 'pi:019b7e01', sessionId, now: FIXED_NOW });
  assert.throws(() => claimTask(data, task, { agent: 'pi:019b7e01-cafefeed', sessionId: '019b7e01-1234-7123-89ab-1234cafefeed', now: FIXED_NOW + 1 }), {
    status: 409,
  });
  assert.throws(() => claimTask(data, task, { agent: 'pi:explicit', sessionId, now: FIXED_NOW + 1 }), { status: 409 });
  const upgraded = claimTask(data, task, { agent, sessionId, now: FIXED_NOW + 2 });
  assert.equal(upgraded.claimedBy, agent);
  assert.equal(upgraded.claimedSessionId, sessionId);
  assert.throws(() => claimTask(data, task, { agent: 'pi:explicit', sessionId, now: FIXED_NOW + 3 }), { status: 409 });
});

await test('claims expire at their TTL and clear on review, completion, cancellation, and a closing PR merge', () => {
  const state = createDefaultState(FIXED_NOW);
  const p = createProject(state.data, { name: 'Expiring claims', key: 'TTL' }, { now: FIXED_NOW });
  const t = createTask(state.data, { project: p.id, title: 'Expiring ready claim' }, { now: FIXED_NOW });
  claimTask(state.data, t, { agent: 'pi:one', sessionId: 'run-1', status: 'todo', ttlMs: 10, now: FIXED_NOW });
  assert.equal(t.claimExpiresAt, FIXED_NOW + 10);
  assert.equal(t.claimedSessionId, 'run-1');
  assert.equal(isClaimActive(t, FIXED_NOW + 9), true);
  assert.equal(isTaskReady(state.data, t, FIXED_NOW + 9), false);
  assert.throws(() => claimTask(state.data, t, { agent: 'pi:two', now: FIXED_NOW + 9 }), { status: 409 });
  assert.equal(isClaimActive(t, FIXED_NOW + 10), false);
  assert.equal(isTaskReady(state.data, t, FIXED_NOW + 10), true);
  assert.deepEqual(queryTasks(state.data, { project: p.id, ready: true, claimed: 'none' }, { now: FIXED_NOW + 10 }), [t]);
  const expired = formatTaskForApi(state.data, t, FIXED_NOW + 10);
  assert.equal(expired.claimExpired, true);
  assert.equal(expired.claimedBy, null);
  assert.equal(expired.claimedSessionId, null);
  assert.equal(expired.ready, true);
  claimTask(state.data, t, { agent: 'pi:two', now: FIXED_NOW + 10 });
  assert.equal(t.claimedBy, 'pi:two');
  assert.equal(t.claimExpiresAt, FIXED_NOW + 10 + DEFAULT_CLAIM_TTL_MS);
  assert.equal(t.claimedSessionId, null);

  /** @param {import('../../types/fork-domain.js').WorkspaceTask} task @param {string} claimant */
  function assertReleased(task, claimant) {
    assert.equal(task.claimedBy, null);
    assert.equal(task.claimedAt, null);
    assert.equal(task.claimExpiresAt, null);
    assert.equal(task.claimedSessionId, null);
    assert.equal(task.lastAgent, claimant);
  }
  applyTaskPatch(state.data, t, { status: 'review' }, { agent: 'pi:reviewer', now: FIXED_NOW + 11 });
  assertReleased(t, 'pi:two');

  for (const status of ['done', 'canceled']) {
    const slice = createTask(state.data, { project: p.id, title: status }, { now: FIXED_NOW });
    claimTask(state.data, slice, { agent: 'pi:one', sessionId: 'run-1', now: FIXED_NOW });
    applyTaskPatch(state.data, slice, { status }, { now: FIXED_NOW + 1 });
    assertReleased(slice, 'pi:one');
  }
  const offline = createTask(state.data, { project: p.id, title: 'Offline review' }, { now: FIXED_NOW });
  claimTask(state.data, offline, { agent: 'pi:one', sessionId: 'run-1', now: FIXED_NOW });
  applyWorkspacePatch(state, { tasks: { updated: { [offline.id]: { fields: { set: { status: 'review', claimedBy: null } } } } } }, { now: FIXED_NOW + 1 });
  assertReleased(offline, 'pi:one');

  const merge = createTask(state.data, { project: p.id, title: 'Merge release' }, { now: FIXED_NOW });
  claimTask(state.data, merge, { agent: 'pi:one', sessionId: 'run-1', now: FIXED_NOW });
  syncGitHubPullRequests(state.data, { repo: 'fitchmultz/app', number: 19, title: `Fix ${merge.key}`, state: 'merged' }, { now: FIXED_NOW + 1 });
  assert.equal(merge.status, 'done');
  assertReleased(merge, 'pi:one');
});

await test('persisted attachment records and Markdown Project Docs round-trip, search, sync, and cascade cleanly', () => {
  const state = createDefaultState(FIXED_NOW);
  const p = createProject(state.data, { name: 'Docs & Blobs', key: 'DCB' }, { now: FIXED_NOW });
  const t = createTask(state.data, { project: p.id, title: 'QA UI flow' }, { now: FIXED_NOW });

  const sha = 'a'.repeat(64);
  const fileRec = attachFileRecord(
    state.data,
    { task: t.key, name: 'qa-shot.png', blobId: sha, sizeBytes: 4096, mime: 'image/png', url: 'blob:http://localhost/dead' },
    { agent: 'pi:qa-agent', now: FIXED_NOW + 10 },
  );
  assert.equal(required(state.data.activity[0]).extra, '“qa-shot.png”');
  assert.equal(fileRec.url, `/api/blobs/${sha}?name=qa-shot.png&mime=image%2Fpng`);
  assert.equal(t.attachments.length, 1);
  assert.equal(required(t.attachments[0]).blobId, sha);
  assert.equal(fileTypeFromName('bundle.tgz'), 'zip');
  assert.equal(fileTypeFromName('App.tsx'), 'code');
  const localOnly = attachFileRecord(state.data, { project: p.id, name: 'local.png', url: 'blob:http://localhost/ephemeral' }, { now: FIXED_NOW + 15 });
  assert.equal(localOnly.url, undefined);

  deleteWorkspaceFile(state.data, fileRec.id, { now: FIXED_NOW + 20 });
  assert.equal(required(state.data.activity[0]).extra, '“qa-shot.png”');
  assert.equal(t.attachments.length, 0);

  // formatTaskForApi exposes reverse dependency keys via blocksKeys for non-archived dependents.
  const blocker = createTask(state.data, { project: p.id, title: 'Blocker task' }, { now: FIXED_NOW + 21 });
  const dependent = createTask(state.data, { project: p.id, title: 'Blocked task', deps: [blocker.id] }, { now: FIXED_NOW + 22 });
  assert.deepEqual(formatTaskForApi(state.data, blocker).blocksKeys, [dependent.key]);
  applyTaskPatch(state.data, dependent, { archived: true }, { now: FIXED_NOW + 23 });
  assert.deepEqual(formatTaskForApi(state.data, blocker).blocksKeys, []);

  const notesDoc = createDoc(state.data, { project: p.id, title: 'Notes', bodyMarkdown: 'Existing base doc' }, { now: FIXED_NOW + 25 });
  const snapBeforeDoc = structuredClone(state);
  const doc = createDoc(
    state.data,
    {
      project: p.id,
      title: 'Runbook & Architecture',
      pinned: true,
      bodyMarkdown: '#### Deploy\n\nRun `docker compose up -d --build`.',
    },
    { agent: 'pi:arch-agent', now: FIXED_NOW + 30 },
  );
  assert.equal(doc.slug, 'runbook-architecture');
  assert.match(formatDocForApi(state.data, doc).bodyMarkdown, /docker compose up -d --build/);
  assert.equal(searchWorkspace(state.data, 'docker compose').docs.length, 1);

  updateDoc(state.data, 'runbook-architecture', { appendBody: '#### Rollback\n\nCheckout previous tag.' }, { project: p.id, now: FIXED_NOW + 40 });
  assert.match(formatDocForApi(state.data, doc).bodyMarkdown, /Rollback/);

  const peer = structuredClone(snapBeforeDoc);
  const peerExistingDoc = createDoc(
    peer.data,
    { project: p.id, title: 'Runbook & Architecture', bodyMarkdown: 'Peer established doc' },
    { now: FIXED_NOW + 35 },
  );
  applyWorkspacePatch(peer, diffWorkspacePatch(snapBeforeDoc, state));
  const peerDocsAfter = docsOfProject(peer.data, p.id);
  assert.equal(peerDocsAfter.find(d => d.id === peerExistingDoc.id)?.slug, 'runbook-architecture');
  assert.equal(peerDocsAfter.find(d => d.id === doc.id)?.slug, 'runbook-architecture-2');

  deleteDoc(state.data, doc.id, { now: FIXED_NOW + 50 });
  deleteDoc(state.data, notesDoc.id, { now: FIXED_NOW + 51 });
  assert.equal(docsOfProject(state.data, p.id).length, 0);

  // Renaming a doc title and creating a new doc with the old title keeps the original slug resolvable.
  const d1 = createDoc(state.data, { project: p.id, title: 'Alpha' }, { now: FIXED_NOW + 60 });
  updateDoc(state.data, d1.id, { title: 'Beta' }, { now: FIXED_NOW + 61 });
  const d2 = createDoc(state.data, { project: p.id, title: 'Alpha' }, { now: FIXED_NOW + 62 });
  assert.equal(updateDoc(state.data, 'alpha', {}, { project: p.id }).id, d1.id);
  // Updating d2's slug via diffWorkspacePatch to collide with d1's untouched 'alpha' slug keeps d1='alpha' and assigns d2='alpha-3' (or 'alpha-2').
  const slugUpdBase = structuredClone(state);
  const slugUpdLocal = structuredClone(state);
  required(slugUpdLocal.data.docs.find(x => x.id === d2.id)).slug = 'alpha';
  applyWorkspacePatch(slugUpdBase, diffWorkspacePatch(state, slugUpdLocal));
  assert.equal(slugUpdBase.data.docs.find(x => x.id === d1.id)?.slug, 'alpha');
  assert.equal(slugUpdBase.data.docs.find(x => x.id === d2.id)?.slug, 'alpha-2');

  // Moving a doc out of a concurrently deleted project into p does not steal p's untouched doc slug.
  const pRescueSrc = createProject(state.data, { name: 'Rescue Src', key: 'RSC' }, { now: FIXED_NOW + 63 });
  const dRescueMoved = createDoc(state.data, { project: pRescueSrc.id, title: 'Alpha' }, { now: FIXED_NOW + 64 });
  const rescueBase = structuredClone(state);
  const rescuePeer = structuredClone(state);
  required(rescuePeer.data.docs.find(x => x.id === dRescueMoved.id)).project = p.id;
  deleteProject(rescuePeer.data, pRescueSrc.id);
  applyWorkspacePatch(rescueBase, diffWorkspacePatch(state, rescuePeer));
  assert.equal(rescueBase.data.docs.find(x => x.id === d1.id)?.slug, 'alpha');
  assert.equal(rescueBase.data.docs.find(x => x.id === dRescueMoved.id)?.slug, 'alpha-3');
  deleteDoc(state.data, dRescueMoved.id, { now: FIXED_NOW + 64 });
  deleteProject(state.data, pRescueSrc.id);

  // attachFileRecord supports { project, target: <project-ref> } without misclassifying project ref as task.
  const projFile = attachFileRecord(state.data, { project: 'DCB', target: 'DCB', name: 'spec.pdf', blobId: sha }, { now: FIXED_NOW + 65 });
  assert.equal(projFile.project, p.id);
  assert.equal(projFile.task, null);

  // Duplicating a task or project mints distinct attachment IDs and data.files rows so deleting from the copy keeps the original intact.
  const origAttach = attachFileRecord(state.data, { task: t.id, name: 'qa-shot.png', blobId: sha, sizeBytes: 42 }, { now: FIXED_NOW + 70 });
  const tCopy = duplicateTask(state.data, t.id, { now: FIXED_NOW + 71 });
  assert.equal(tCopy.attachments.length, 1);
  const copyId = required(required(tCopy.attachments[0]).id);
  assert.notEqual(copyId, origAttach.id);
  assert.equal(
    state.data.files.some(f => f.id === copyId && f.task === tCopy.id),
    true,
  );
  deleteWorkspaceFile(state.data, copyId, { now: FIXED_NOW + 72 });
  assert.equal(tCopy.attachments.length, 0);
  assert.equal(t.attachments.length, 1);
  assert.equal(
    state.data.files.some(f => f.id === origAttach.id && f.task === t.id),
    true,
  );

  const pCopy = duplicateProject(state.data, p.id, { now: FIXED_NOW + 73 });
  const pCopyFiles = state.data.files.filter(f => f.project === pCopy.id);
  assert.equal(
    pCopyFiles.some(f => (f.task ?? '') === '' && f.name === 'spec.pdf' && f.id !== projFile.id),
    true,
  );
  assert.equal(
    pCopyFiles.some(f => (f.task ?? '') !== '' && f.name === 'qa-shot.png' && f.id !== origAttach.id),
    true,
  );
});

// Measure parser work, excluding time the test process spends waiting to be scheduled.
/** @param {string} markdown @param {number} budgetMs */
function renderWithinCpuBudget(markdown, budgetMs) {
  const start = process.cpuUsage();
  const html = markdownToHtml(markdown);
  const { user, system } = process.cpuUsage(start);
  const elapsedMs = (user + system) / 1000;
  assert.ok(elapsedMs < budgetMs, `Markdown used ${String(elapsedMs)} ms CPU (budget: ${String(budgetMs)} ms)`);
  return html;
}

await test('commentsOfTask handles sparse snapshots missing comments cleanly', () => {
  const { data } = createDefaultState();
  const task = required(data.tasks[0]);
  const sparse = { ...data };
  assert.ok(Reflect.deleteProperty(sparse, 'comments'));
  assert.deepEqual(commentsOfTask(sparse, task.id), []);
  deleteTasks(sparse, [task.id]);
  assert.deepEqual(sparse.comments, []);
});

await test('toggleReaction rejects prototype keys and guards Object.prototype lookups', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const task = required(data.tasks[0]);
  const comment = addComment(data, task.id, 'Reaction target', { now: FIXED_NOW });
  for (const unsafe of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(
      () => toggleReaction(data, comment.id, unsafe),
      err => err instanceof DomainError && err.status === 400,
    );
  }
  const updated = toggleReaction(data, comment.id, 'toString');
  assert.deepEqual(required(updated.re)['toString'], [data.me]);
  toggleReaction(data, comment.id, 'toString');
  assert.deepEqual(required(updated.re)['toString'], []);
});

await test('claimTask, updateSubtask, and pushNotif reject malformed types with DomainError 400', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const task = createTask(data, { title: 'Validate inputs', status: 'todo' }, { now: FIXED_NOW });
  const sub = addSubtask(data, task.id, 'Initial subtask', { now: FIXED_NOW });

  /** @type {import('../../types/fork-domain.js').MutationOptions} */
  const badClaimOpts = { agent: 'agent-a', now: FIXED_NOW };
  Reflect.set(badClaimOpts, 'sessionId', 42);
  assert.throws(
    () => claimTask(data, task.id, badClaimOpts),
    err => err instanceof DomainError && err.status === 400,
  );

  /** @type {Partial<import('../../types/fork-domain.js').Subtask>} */
  const badSubPatch = {};
  Reflect.set(badSubPatch, 'title', 99);
  assert.throws(
    () => updateSubtask(data, task.id, sub.id, badSubPatch, { now: FIXED_NOW }),
    err => err instanceof DomainError && err.status === 400,
  );

  assert.throws(
    () => pushNotif(data, { type: 'bogus', task: task.id, text: 'bad' }, { now: FIXED_NOW }),
    err => err instanceof DomainError && err.status === 400,
  );
});
