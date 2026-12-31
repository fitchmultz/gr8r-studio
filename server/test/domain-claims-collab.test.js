import { test } from 'node:test';
import assert from 'node:assert/strict';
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
import { markAllNotifsRead, mentionsWorkspaceOwner, pushNotif, queryInbox, setNotifRead } from '../../src/core/domain/activity.js';
import { DEFAULT_CLAIM_TTL_MS, createDefaultState } from '../../src/core/domain/base.js';
import { applyTaskPatch } from '../../src/core/domain/edit-task.js';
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
import { syncGitHubPullRequests } from '../../src/core/domain/github.js';
import { commentsOfTask, isClaimActive, isTaskBlocked, isTaskReady } from '../../src/core/domain/lookups.js';
import { createProject, duplicateProject, updateProject } from '../../src/core/domain/projects.js';
import { formatTaskForApi, queryTasks, searchWorkspace } from '../../src/core/domain/query.js';
import { createTask, deleteTasks, duplicateTask } from '../../src/core/domain/tasks.js';
import { FIXED_NOW, assertDomainError, createProjectWorkspace } from './domain-helpers.js';
import { required } from './json-helpers.js';

await test('a claim in a task patch checks the destination project and requested archive state atomically', () => {
  const { data, project: source } = createProjectWorkspace({ key: 'AA', name: 'Alpha' });
  const target = createProject(data, { key: 'BB', name: 'Beta' }, { now: FIXED_NOW });
  const task = createTask(data, { project: source.id, title: 'First' }, { now: FIXED_NOW });
  updateProject(data, target, { archived: true });
  const claim = { project: target.id, claimedBy: 'pi:worker' };
  assertDomainError(() => applyTaskPatch(data, task, claim), 409, /project BB is archived/);
  assertDomainError(() => applyTaskPatch(data, task, { ...claim, archived: true }), 409, /archived task .*project BB is also archived/);
  assert.equal(task.project, source.id);
  assert.equal(task.claimedBy ?? '', '');
});

await test('agent claims, --ready queue ordering, dependency unblocking, and release enforce multi-agent invariants', () => {
  const { data, project: p } = createProjectWorkspace({ name: 'Swarm Queue', key: 'SWM' });
  const blocker = createTask(data, { project: p.id, title: 'Step 1: Schema', priority: 'medium', status: 'todo' }, { now: FIXED_NOW });
  const blocked = createTask(data, { project: p.id, title: 'Step 2: API', priority: 'urgent', status: 'todo', deps: [blocker.key] }, { now: FIXED_NOW });
  const urgentReady = createTask(data, { project: p.id, title: 'Hotfix', priority: 'high', status: 'todo' }, { now: FIXED_NOW });
  createTask(data, { project: p.id, title: 'In review', priority: 'urgent', status: 'review' }, { now: FIXED_NOW });

  assert.equal(isTaskBlocked(data, blocked), true);
  assert.equal(isTaskReady(data, blocked), false);
  assert.equal(isTaskReady(data, blocker), true);
  assert.deepEqual(
    queryTasks(data, { project: p.id, ready: true, status: 'open' }).map(t => t.key),
    [urgentReady.key, blocker.key],
  );

  // Blocked task requires --force; claimNextReadyTask atomically takes highest-priority ready work.
  assertDomainError(() => claimTask(data, blocked, { agent: 'pi:worker-1', now: FIXED_NOW + 10 }), 409);
  const firstClaimed = required(claimNextReadyTask(data, { project: p.id }, { agent: 'pi:worker-1', now: FIXED_NOW + 20 }));
  assert.equal(firstClaimed.key, urgentReady.key);
  assert.equal(firstClaimed.status, 'progress');
  assert.equal(firstClaimed.claimedBy, 'pi:worker-1');

  // Same-agent reclaim is idempotent; competing agent gets 409 unless --force.
  const actLenBeforeReclaim = data.activity.length;
  const reclaimed = claimTask(data, urgentReady, { agent: 'pi:worker-1', now: FIXED_NOW + 30 });
  assert.equal(reclaimed.claimedAt, FIXED_NOW + 20);
  assert.equal(reclaimed.updated, FIXED_NOW + 20);
  assert.equal(data.activity.length, actLenBeforeReclaim);
  assertDomainError(() => claimTask(data, urgentReady, { agent: 'pi:worker-2', now: FIXED_NOW + 40 }), 409);
  assert.equal(claimTask(data, urgentReady, { agent: 'pi:worker-2', force: true, now: FIXED_NOW + 50 }).claimedBy, 'pi:worker-2');
  assert.equal(urgentReady.claimedAt, FIXED_NOW + 50);

  const secondClaimed = required(claimNextReadyTask(data, { project: p.id }, { agent: 'pi:worker-3', now: FIXED_NOW + 60 }));
  assert.equal(secondClaimed.key, blocker.key);
  assert.equal(claimNextReadyTask(data, { project: p.id }, { agent: 'pi:worker-4', now: FIXED_NOW + 70 }), null);

  // Completing blocker clears its claim and unblocks dependent; explicit release returns task to todo.
  applyTaskPatch(data, blocker, { status: 'done' }, { agent: 'pi:worker-3', now: FIXED_NOW + 80 });
  assert.equal(blocker.claimedBy, null);
  assert.equal(isTaskReady(data, blocked), true);
  assert.equal(addComment(data, blocked, 'Ready to start', { agent: 'pi:worker-4', now: FIXED_NOW + 90 }).agent, 'pi:worker-4');

  releaseTask(data, urgentReady, { status: 'todo', agent: 'pi:worker-2', now: FIXED_NOW + 100 });
  assert.equal(urgentReady.claimedBy, null);
  assert.equal(urgentReady.status, 'todo');

  // Fractional drag-drop orders sort numerically in --ready and subtask mutations record agent attribution.
  const pOrder = createProject(data, { name: 'Order Tie-Break', key: 'ORD' }, { now: FIXED_NOW });
  const ordA = createTask(data, { project: pOrder.id, title: 'Ord 5', priority: 'medium', status: 'todo', order: 5 }, { now: FIXED_NOW });
  const midDrag = createTask(data, { project: pOrder.id, title: 'Ord 5.001', priority: 'medium', status: 'todo', order: 5.001 }, { now: FIXED_NOW });
  const lateInt = createTask(data, { project: pOrder.id, title: 'Ord 6', priority: 'medium', status: 'todo', order: 6 }, { now: FIXED_NOW });
  assert.deepEqual(
    queryTasks(data, { project: pOrder.id, ready: true, status: 'open' }).map(t => t.key),
    [ordA.key, midDrag.key, lateInt.key],
  );
  const sub = addSubtask(data, ordA, 'Wire subtask attribution', { agent: 'pi:worker-9', now: FIXED_NOW + 120 });
  updateSubtask(data, ordA, sub.id, { assignee: 'me', due: '2026-12-01' }, { agent: 'pi:worker-9', now: FIXED_NOW + 121 });
  assert.equal(required(data.activity[0]).agent, 'pi:worker-9');
  assert.equal(required(data.activity[1]).agent, 'pi:worker-9');
});

await test('only the original unnamed Pi session can upgrade its legacy UUIDv7 claim', () => {
  const { data, project } = createProjectWorkspace({ name: 'Claim upgrade', key: 'UP' });
  const task = createTask(data, { project: project.id, title: 'Resume work' }, { now: FIXED_NOW });
  const sessionId = '019b7e01-1234-7123-89ab-1234deadbeef';
  const agent = 'pi:019b7e01-deadbeef';
  claimTask(data, task, { agent: 'pi:019b7e01', sessionId, now: FIXED_NOW });
  assertDomainError(() => claimTask(data, task, { agent: 'pi:019b7e01-cafefeed', sessionId: '019b7e01-1234-7123-89ab-1234cafefeed', now: FIXED_NOW + 1 }), 409);
  assertDomainError(() => claimTask(data, task, { agent: 'pi:explicit', sessionId, now: FIXED_NOW + 1 }), 409);

  const upgraded = claimTask(data, task, { agent, sessionId, now: FIXED_NOW + 2 });
  assert.equal(upgraded.claimedBy, agent);
  assert.equal(upgraded.claimedSessionId, sessionId);
  assertDomainError(() => claimTask(data, task, { agent: 'pi:explicit', sessionId, now: FIXED_NOW + 3 }), 409);
});

await test('claims expire at TTL (including pre-TTL orphans) and clear on review, close, and PR merge', () => {
  const { data, project: p } = createProjectWorkspace({ name: 'Expiring claims', key: 'TTL' });
  const t = createTask(data, { project: p.id, title: 'Expiring ready claim' }, { now: FIXED_NOW });
  claimTask(data, t, { agent: 'pi:one', sessionId: 'run-1', status: 'todo', ttlMs: 10, now: FIXED_NOW });
  assert.equal(t.claimExpiresAt, FIXED_NOW + 10);
  assert.equal(isClaimActive(t, FIXED_NOW + 9), true);
  assert.equal(isTaskReady(data, t, FIXED_NOW + 9), false);
  assertDomainError(() => claimTask(data, t, { agent: 'pi:two', now: FIXED_NOW + 9 }), 409);

  assert.equal(isClaimActive(t, FIXED_NOW + 10), false);
  assert.equal(isTaskReady(data, t, FIXED_NOW + 10), true);
  assert.deepEqual(queryTasks(data, { project: p.id, ready: true, claimed: 'none' }, { now: FIXED_NOW + 10 }), [t]);
  const expired = formatTaskForApi(data, t, FIXED_NOW + 10);
  assert.equal(expired.claimExpired, true);
  assert.equal(expired.claimedBy, null);
  assert.equal(expired.claimedSessionId, null);
  assert.equal(expired.ready, true);

  claimTask(data, t, { agent: 'pi:two', now: FIXED_NOW + 10 });
  assert.equal(t.claimedBy, 'pi:two');
  assert.equal(t.claimExpiresAt, FIXED_NOW + 10 + DEFAULT_CLAIM_TTL_MS);
  assert.equal(t.claimedSessionId, null);

  // Pre-TTL persisted claim without claimExpiresAt expires after DEFAULT_CLAIM_TTL_MS.
  const orphan = createTask(data, { project: p.id, title: 'Legacy orphan', status: 'todo' }, { now: FIXED_NOW });
  orphan.claimedBy = 'pi:legacy-orphan';
  orphan.claimedAt = FIXED_NOW - 73 * 60 * 60 * 1000;
  delete orphan.claimExpiresAt;
  assert.equal(
    queryTasks(data, { project: p.id, ready: true }, { now: FIXED_NOW }).some(x => x.id === orphan.id),
    true,
  );

  /** @param {import('../../types/fork-domain.js').WorkspaceTask} task @param {string} claimant */
  function assertReleased(task, claimant) {
    assert.equal(task.claimedBy, null);
    assert.equal(task.claimedAt, null);
    assert.equal(task.claimExpiresAt, null);
    assert.equal(task.claimedSessionId, null);
    assert.equal(task.lastAgent, claimant);
  }

  applyTaskPatch(data, t, { status: 'review' }, { agent: 'pi:reviewer', now: FIXED_NOW + 11 });
  assertReleased(t, 'pi:two');
  for (const status of ['done', 'canceled']) {
    const slice = createTask(data, { project: p.id, title: status }, { now: FIXED_NOW });
    claimTask(data, slice, { agent: 'pi:one', sessionId: 'run-1', now: FIXED_NOW });
    applyTaskPatch(data, slice, { status }, { now: FIXED_NOW + 1 });
    assertReleased(slice, 'pi:one');
  }

  const merge = createTask(data, { project: p.id, title: 'Merge release' }, { now: FIXED_NOW });
  claimTask(data, merge, { agent: 'pi:one', sessionId: 'run-1', now: FIXED_NOW });
  syncGitHubPullRequests(data, { repo: 'fitchmultz/app', number: 19, title: `Fix ${merge.key}`, state: 'merged' }, { now: FIXED_NOW + 1 });
  assert.equal(merge.status, 'done');
  assertReleased(merge, 'pi:one');
});

await test('live inbox keeps blockers, mentions, and human or GitHub updates without routine agent noise', () => {
  const { data, project: p } = createProjectWorkspace({ name: 'Inbox Flow', key: 'IBX' });
  data.members.push({ id: 'm2', name: 'Sam Rivera' });
  const t = createTask(data, { project: p.id, title: 'Rotate webhook secret', assignee: data.me }, { now: FIXED_NOW });

  // Owner's own edits/comments produce zero Inbox noise.
  addComment(data, t, 'Checking current secret store', { now: FIXED_NOW + 10 });
  applyTaskPatch(data, t, { status: 'progress' }, { now: FIXED_NOW + 20 });
  assert.equal(queryInbox(data).length, 0);

  // Code-fenced @owner and scoped npm packages do not trigger false mentions; real @owner does.
  assert.equal(mentionsWorkspaceOwner(data, 'Run `@owner` in shell'), false);
  assert.equal(mentionsWorkspaceOwner(data, 'Install @fitchmultz/pi-subagents or @mitch.tools/package'), false);
  assert.equal(mentionsWorkspaceOwner(data, 'Please confirm, @owner.'), true);
  createTask(data, { project: p.id, title: 'Code span desc', descMarkdown: 'Run `@owner` in shell' }, { agent: 'pi:worker-1', now: FIXED_NOW + 25 });
  assert.equal(queryInbox(data, { type: 'mention' }).length, 0);
  addComment(data, t, 'Please confirm, @owner.', { agent: 'pi:worker-1', now: FIXED_NOW + 30 });
  assert.equal(queryInbox(data, { type: 'mention', unread: true }).length, 1);
  addComment(data, t, 'Installed @fitchmultz/pi-subagents', { agent: 'pi:worker-1', now: FIXED_NOW + 31 });
  assert.equal(queryInbox(data, { task: t.id }).length, 1);

  // Completing a recurring task as an agent emits neither routine update nor assign for the next occurrence.
  const rec = createTask(data, { project: p.id, title: 'Weekly audit', assignee: data.me, due: '2026-04-20', recur: 'Weekly' }, { now: FIXED_NOW + 31 });
  applyTaskPatch(data, rec, { status: 'done' }, { agent: 'pi:worker-1', now: FIXED_NOW + 32 });
  assert.equal(queryInbox(data, { type: 'assign' }).length, 0);
  assert.equal(queryInbox(data, { type: 'update' }).length, 0);

  // push_mention gates agent mentions; push_assign gates human assignments; agent tasks never leak assign.
  data.notifPrefs = { ...data.notifPrefs, push_mention: false, push_assign: false };
  addComment(data, t, 'Ping @owner.', { agent: 'pi:worker-1', now: FIXED_NOW + 35 });
  createTask(data, { project: p.id, title: 'Muted human assign', assignee: data.me }, { by: 'm2', now: FIXED_NOW + 36 });
  assert.equal(queryInbox(data, { type: 'mention', unread: true }).length, 1);
  assert.equal(queryInbox(data, { type: 'assign' }).length, 0);

  data.notifPrefs = { ...data.notifPrefs, push_mention: false, push_assign: true };
  const agentWithMention = createTask(
    data,
    { project: p.id, title: 'Agent handoff', assignee: data.me, descMarkdown: 'Please review @owner.' },
    { agent: 'pi:worker-1', now: FIXED_NOW + 36.5 },
  );
  assert.equal(queryInbox(data, { type: 'assign', task: agentWithMention.id }).length, 0);
  const humanAssign = createTask(data, { project: p.id, title: 'Human assign', assignee: data.me }, { by: 'm2', now: FIXED_NOW + 36.6 });
  assert.equal(queryInbox(data, { type: 'assign', task: humanAssign.id }).length, 1);
  deleteTasks(data, [agentWithMention.id, humanAssign.id]);
  data.notifPrefs = { ...data.notifPrefs, push_mention: true, push_assign: true };

  // Member-authored status updates respect skipStatusNotif and default to an empty snippet.
  const tNoNotif = createTask(data, { project: p.id, title: 'Atomic comment close' }, { now: FIXED_NOW + 36.7 });
  applyTaskPatch(data, tNoNotif, { status: 'done' }, { by: 'm2', skipStatusNotif: true, now: FIXED_NOW + 36.8 });
  assert.equal(queryInbox(data, { task: tNoNotif.id }).length, 0);
  const tCleanDone = createTask(data, { project: p.id, title: 'Clean done snippet' }, { now: FIXED_NOW + 36.85 });
  applyTaskPatch(data, tCleanDone, { status: 'done' }, { by: 'm2', now: FIXED_NOW + 36.9 });
  assert.equal(required(queryInbox(data, { task: tCleanDone.id })[0]).snippet, '');
  deleteTasks(data, [tNoNotif.id, tCleanDone.id]);

  // Claiming an unassigned ready task or importing a done task does not emit assign notifications.
  createTask(data, { project: p.id, title: 'Ready slice', assignee: null }, { now: FIXED_NOW + 37 });
  assert.equal(claimNextReadyTask(data, { project: p.id, assignee: 'none' }, { agent: 'pi:worker-2', now: FIXED_NOW + 38 })?.claimedBy, 'pi:worker-2');
  createTask(data, { project: p.id, title: 'Already done', status: 'done', assignee: data.me }, { agent: 'pi:worker-2', now: FIXED_NOW + 39 });
  assert.equal(queryInbox(data, { type: 'assign' }).length, 0);

  // Explicit --needs-owner creates a blocker notification truncated to 240 chars.
  const blockerText = 'Blocked on production DNS approval. '.repeat(10).trim();
  const blockerComment = addComment(data, t, blockerText, { agent: 'pi:worker-1', needsOwner: true, now: FIXED_NOW + 40 });
  const blockers = queryInbox(data, { type: 'blocker', unread: true });
  assert.equal(blockers.length, 1);
  assert.equal(required(blockers[0]).agent, 'pi:worker-1');
  assert.equal(required(blockers[0]).snippet, blockerText.slice(0, 240));
  assert.equal(blockerComment.text, blockerText);

  // GitHub PR opening ready notifies Inbox even when sync runs under an agent identity.
  syncGitHubPullRequests(
    data,
    [{ repo: 'fitchmultz/gr8r-studio', number: 99, title: 'feat: rotate secret', body: `Closes ${t.key}`, state: 'open', draft: false }],
    { agent: 'pi:sync-worker', now: FIXED_NOW + 50 },
  );
  const updates = queryInbox(data, { type: 'update', task: t.id, unread: true });
  assert.equal(updates.length, 1);
  assert.match(required(required(updates[0]).snippet), /gr8r-studio#99/);

  // Read-state updates, invalid pushNotif type guard, and task deletion cascade.
  assertDomainError(() => pushNotif(data, { type: 'bogus', task: t.id, text: 'bad' }, { now: FIXED_NOW + 55 }));
  setNotifRead(data, required(blockers[0]).id, true);
  assert.equal(queryInbox(data, { unread: true }).length, 2);
  assert.equal(markAllNotifsRead(data, { project: p.id }), 2);
  assert.equal(queryInbox(data, { unread: true }).length, 0);
  deleteTasks(
    data,
    data.tasks.map(x => x.id),
  );
  assert.equal(queryInbox(data).length, 0);
});

await test('cross-project follow-ups, structured completion receipts, and comment editing share the task domain', () => {
  const { data, project: origin } = createProjectWorkspace({ name: 'Overwatch', key: 'OVR' });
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

  // Invalid discoveredFrom rejects without mutating existing task or consuming destination sequence numbers.
  assertDomainError(() => applyTaskPatch(data, followup, { discoveredFrom: 'OVR-999' }), 404, /Task not found: OVR-999/);
  assert.equal(followup.discoveredFrom, task.id);
  const seq = target.seq;
  assertDomainError(() => createTask(data, { project: target.id, title: 'Bad ref', discoveredFrom: 'OVR-999' }), 404, /Task not found: OVR-999/);
  assert.equal(target.seq, seq);

  applyTaskPatch(data, followup, { discoveredFrom: null }, { now: FIXED_NOW + 1 });
  assert.deepEqual(formatTaskForApi(data, task).spawnedTasks, []);
  applyTaskPatch(data, followup, { discoveredFrom: task.id, receipt: { commit: 'abc123' } }, { now: FIXED_NOW + 2 });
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

  // Reopening clears the receipt; re-completing captures a fresh receipt; imported done tasks keep explicit summary.
  applyTaskPatch(data, followup, { status: 'todo' }, { agent: 'pi:worker', now: FIXED_NOW + 3.5 });
  assert.equal(followup.receipt, null);
  applyTaskPatch(data, followup, { status: 'done', commit: 'def456' }, { agent: 'pi:worker-2', comment: 'Second completion summary', now: FIXED_NOW + 3.8 });
  assert.deepEqual(formatTaskForApi(data, followup).receipt, {
    summary: 'Second completion summary',
    commit: 'def456',
    agent: 'pi:worker-2',
    at: FIXED_NOW + 3.8,
  });
  const imported = createTask(
    data,
    { project: origin.id, title: 'Completed import', status: 'done', receipt: { summary: 'Preserve the supplied summary' }, comment: 'Other text' },
    { agent: 'pi:importer', now: FIXED_NOW + 4 },
  );
  assert.deepEqual(imported.receipt, { summary: 'Preserve the supplied summary', agent: 'pi:importer', at: FIXED_NOW + 4 });

  // Comment editing enforces ownership, non-empty text, editedAt preservation, and blocker toggles.
  const comment = addComment(data, followup, 'Draft notes', { agent: 'pi:worker', now: FIXED_NOW + 5 });
  assertDomainError(() => updateComment(data, task, comment.id, { text: 'Wrong task' }), 404);
  assertDomainError(() => updateComment(data, followup, comment.id, { text: '  ' }), 400, /Comment text cannot be empty/);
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

await test('comments tolerate sparse snapshots and toggleReaction guards prototype keys', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const task = required(data.tasks[0]);

  const sparse = { ...data };
  assert.ok(Reflect.deleteProperty(sparse, 'comments'));
  assert.deepEqual(commentsOfTask(sparse, task.id), []);
  deleteTasks(sparse, [task.id]);
  assert.deepEqual(sparse.comments, []);

  const comment = addComment(data, task.id, 'Reaction target', { now: FIXED_NOW });
  for (const unsafe of ['__proto__', 'constructor', 'prototype']) {
    assertDomainError(() => toggleReaction(data, comment.id, unsafe));
  }
  const updated = toggleReaction(data, comment.id, 'toString');
  assert.deepEqual(required(updated.re)['toString'], [data.me]);
  toggleReaction(data, comment.id, 'toString');
  assert.deepEqual(required(updated.re)['toString'], []);
});

await test('persisted attachment records and Markdown Project Docs round-trip, search, clone, and cascade cleanly', () => {
  const { data, project: p } = createProjectWorkspace({ name: 'Docs & Blobs', key: 'DCB' });
  const t = createTask(data, { project: p.id, title: 'QA UI flow' }, { now: FIXED_NOW });
  const sha = 'a'.repeat(64);

  const fileRec = attachFileRecord(
    data,
    { task: t.key, name: 'qa-shot.png', blobId: sha, sizeBytes: 4096, mime: 'image/png', url: 'blob:http://localhost/dead' },
    { agent: 'pi:qa-agent', now: FIXED_NOW + 10 },
  );
  assert.equal(fileRec.url, `/api/blobs/${sha}?name=qa-shot.png&mime=image%2Fpng`);
  assert.equal(t.attachments.length, 1);
  assert.equal(required(t.attachments[0]).blobId, sha);
  assert.equal(fileTypeFromName('bundle.tgz'), 'zip');
  assert.equal(fileTypeFromName('App.tsx'), 'code');
  assert.equal(attachFileRecord(data, { project: p.id, name: 'local.png', url: 'blob:http://localhost/ephemeral' }, { now: FIXED_NOW + 15 }).url, undefined);

  deleteWorkspaceFile(data, fileRec.id, { now: FIXED_NOW + 20 });
  assert.equal(t.attachments.length, 0);

  // { project, target: <project-ref> } attaches to the project rather than misclassifying as a task.
  const projFile = attachFileRecord(data, { project: 'DCB', target: 'DCB', name: 'spec.pdf', blobId: sha }, { now: FIXED_NOW + 25 });
  assert.equal(projFile.project, p.id);
  assert.equal(projFile.task, null);

  // Duplicating tasks/projects mints distinct attachment IDs so deleting a copy leaves the original intact.
  const origAttach = attachFileRecord(data, { task: t.id, name: 'qa-shot.png', blobId: sha, sizeBytes: 42 }, { now: FIXED_NOW + 30 });
  const tCopy = duplicateTask(data, t.id, { now: FIXED_NOW + 31 });
  const copyId = required(required(tCopy.attachments[0]).id);
  assert.notEqual(copyId, origAttach.id);
  assert.equal(
    data.files.some(f => f.id === copyId && f.task === tCopy.id),
    true,
  );
  deleteWorkspaceFile(data, copyId, { now: FIXED_NOW + 32 });
  assert.equal(tCopy.attachments.length, 0);
  assert.equal(t.attachments.length, 1);
  assert.equal(
    data.files.some(f => f.id === origAttach.id && f.task === t.id),
    true,
  );

  const pCopy = duplicateProject(data, p.id, { now: FIXED_NOW + 33 });
  const pCopyFiles = data.files.filter(f => f.project === pCopy.id);
  assert.equal(
    pCopyFiles.some(f => (f.task ?? '') === '' && f.name === 'spec.pdf' && f.id !== projFile.id),
    true,
  );
  assert.equal(
    pCopyFiles.some(f => (f.task ?? '') !== '' && f.name === 'qa-shot.png' && f.id !== origAttach.id),
    true,
  );

  // Markdown Project Docs CRUD, search, appendBody, and slug stability across title rename.
  const doc = createDoc(
    data,
    { project: p.id, title: 'Runbook & Architecture', pinned: true, bodyMarkdown: '#### Deploy\n\nRun `docker compose up -d --build`.' },
    { agent: 'pi:arch-agent', now: FIXED_NOW + 40 },
  );
  assert.equal(doc.slug, 'runbook-architecture');
  assert.match(formatDocForApi(data, doc).bodyMarkdown, /docker compose up -d --build/);
  assert.equal(searchWorkspace(data, 'docker compose').docs.length, 1);

  updateDoc(data, 'runbook-architecture', { appendBody: '#### Rollback\n\nCheckout previous tag.' }, { project: p.id, now: FIXED_NOW + 45 });
  assert.match(formatDocForApi(data, doc).bodyMarkdown, /Rollback/);
  deleteDoc(data, doc.id, { now: FIXED_NOW + 50 });
  assert.equal(docsOfProject(data, p.id).length, 0);

  const d1 = createDoc(data, { project: p.id, title: 'Alpha' }, { now: FIXED_NOW + 60 });
  updateDoc(data, d1.id, { title: 'Beta' }, { now: FIXED_NOW + 61 });
  createDoc(data, { project: p.id, title: 'Alpha' }, { now: FIXED_NOW + 62 });
  assert.equal(updateDoc(data, 'alpha', {}, { project: p.id }).id, d1.id);
});
