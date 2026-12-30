import { test } from 'node:test';
import assert from 'node:assert/strict';
import { required } from './json-helpers.js';
import { DomainError, createDefaultState } from '../../src/core/domain/base.js';
import { addComment, updateComment } from '../../src/core/domain/actions.js';
import { applyTaskPatch } from '../../src/core/domain/edit-task.js';
import { applyWorkspacePatch } from '../../src/core/domain/merge.js';
import { createProject } from '../../src/core/domain/projects.js';
import { createTask, duplicateTask } from '../../src/core/domain/tasks.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { extractPullRequestTaskRefs, syncGitHubPullRequests } from '../../src/core/domain/github.js';
import { formatProjectForApi, queryTasks, searchWorkspace } from '../../src/core/domain/query.js';
import { isTaskOverdue, projectProgress } from '../../src/core/domain/lookups.js';

const FIXED_NOW = Date.UTC(2026, 10, 14, 18, 0, 0);

await test('syncGitHubPullRequests handles draft/ready/merge, stacked (1/n) PRs, Refs vs Closes, prose safety, and idempotency', () => {
  const state = createDefaultState(FIXED_NOW);
  const pid = createProject(state.data, { name: 'Pi Durable', key: 'PID', status: 'active' }, { now: FIXED_NOW });
  const t1 = createTask(state.data, { project: pid.id, title: 'Slice 1', status: 'backlog' }, { now: FIXED_NOW });
  const t2 = createTask(state.data, { project: pid.id, title: 'Slice 2 (untouched)', status: 'todo' }, { now: FIXED_NOW });
  const t3 = createTask(state.data, { project: pid.id, title: 'Slice 3 (referenced)', status: 'backlog' }, { now: FIXED_NOW });

  // 1. Draft PR on branch feat/pid-201-part1 moves backlog -> progress; prose/code mentions of PID-202 are ignored; Refs PID-203 links non-closing.
  const r1 = syncGitHubPullRequests(
    state.data,
    [
      {
        repo: 'fitchmultz/pi-durable',
        number: 101,
        title: 'Ledger schema (1/2)',
        headRef: 'feat/pid-201-ledger',
        body: 'Avoids colliding with PID-202.\n```\nCloses PID-202\n```\nRefs PID-203',
        state: 'OPEN',
        draft: true,
        updatedAt: '2026-11-15T01:00:00Z',
      },
    ],
    { now: FIXED_NOW + 100 },
  );
  assert.equal(r1.changed, true);
  assert.equal(t1.status, 'progress');
  assert.equal(t2.status, 'todo');
  assert.equal(t2.prs.length, 0);
  assert.equal(t3.status, 'progress');
  assert.equal(required(t3.prs[0]).closing, false);

  // Repeated identical sync is a strict no-op.
  const noop = syncGitHubPullRequests(
    state.data,
    [
      {
        repo: 'fitchmultz/pi-durable',
        number: 101,
        title: 'Ledger schema (1/2)',
        headRef: 'feat/pid-201-ledger',
        body: 'Avoids colliding with PID-202.\n```\nCloses PID-202\n```\nRefs PID-203',
        state: 'open',
        draft: true,
        updatedAt: '2026-11-15T01:00:00Z',
      },
    ],
    { now: FIXED_NOW + 200 },
  );
  assert.equal(noop.changed, false);

  // 2. Marking PR #101 ready moves PID-201 to review; stale older event is ignored.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 101,
      title: 'Ledger schema (1/2)',
      headRef: 'feat/pid-201-ledger',
      body: 'Refs PID-203',
      state: 'open',
      draft: false,
      updatedAt: '2026-11-15T01:05:00Z',
    },
    { now: FIXED_NOW + 300 },
  );
  assert.equal(t1.status, 'review');

  const stale = syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 101,
      title: 'Ledger schema (1/2)',
      headRef: 'feat/pid-201-ledger',
      body: 'Refs PID-203',
      state: 'open',
      draft: true,
      updatedAt: '2026-11-15T01:01:00Z',
    },
    { now: FIXED_NOW + 350 },
  );
  assert.equal(stale.changed, false);
  assert.equal(required(t1.prs[0]).draft, false);

  // 3. Merging part (1/2) alone keeps PID-201 in review (incomplete stack) and keeps Refs-only PID-203 open.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 101,
      title: 'Ledger schema (1/2)',
      headRef: 'feat/pid-201-ledger',
      body: 'Refs PID-203',
      state: 'MERGED',
      merged: true,
      updatedAt: '2026-11-15T01:10:00Z',
    },
    { now: FIXED_NOW + 400 },
  );
  assert.equal(t1.status, 'review');
  assert.equal(t3.status, 'progress');

  // 4. Merging part (2/2) completes the stack and marks PID-201 done; duplicating PID-201 does not copy PR links.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 102,
      title: 'Ledger UI (2/2) (PID-201)',
      headRef: 'feat/ledger-ui',
      body: '',
      state: 'merged',
      merged: true,
      updatedAt: '2026-11-15T01:15:00Z',
    },
    { now: FIXED_NOW + 500 },
  );
  assert.equal(t1.status, 'done');
  assert.equal(t1.prs.length, 2);
  assert.equal(searchWorkspace(state.data, 'pi-durable#102').tasks[0]?.id, t1.id);

  const dup = duplicateTask(state.data, t1.id, { now: FIXED_NOW + 600 });
  assert.deepEqual(dup.prs, []);

  // 5. Prior non-stacked merged PR does not prematurely complete a later follow-up (1/2) stack;
  //    and completing a recurring task via PR merge spawns the next occurrence with prs: [].
  const tRecur = createTask(state.data, { project: pid.id, title: 'Weekly audit', status: 'todo', recur: 'Weekly', due: '2026-11-18' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 201,
      title: `Initial audit (${tRecur.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T01:20:00Z',
    },
    { now: FIXED_NOW + 700 },
  );
  assert.equal(tRecur.status, 'done');
  const nextOcc = state.data.tasks.find(x => x.id !== tRecur.id && x.title === 'Weekly audit');
  assert.ok(nextOcc);
  assert.deepEqual(nextOcc.prs, []);

  // Follow-up stacked PR (1/2) created after completion reopens tRecur -> review, and merging (1/2) alone keeps it in review.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 202,
      title: `Audit follow-up (1/2) (${tRecur.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T02:00:00Z',
      updatedAt: '2026-11-15T02:00:00Z',
    },
    { now: FIXED_NOW + 800 },
  );
  assert.equal(tRecur.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 202,
      title: `Audit follow-up (1/2) (${tRecur.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T02:00:00Z',
      updatedAt: '2026-11-15T02:10:00Z',
    },
    { now: FIXED_NOW + 900 },
  );
  assert.equal(tRecur.status, 'review');

  // 6. Prior completed (1/2)+(2/2) stack whose (2/2) later gets a comment/label updatedAt bump (and CLI flag-shape
  //    new (1/2) without createdAt) still keeps a new follow-up (1/2) incomplete until its own (2/2) merges.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 203,
      title: `Audit follow-up (2/2) (${tRecur.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T02:05:00Z',
      updatedAt: '2026-11-15T02:20:00Z',
    },
    { now: FIXED_NOW + 1000 },
  );
  assert.equal(tRecur.status, 'done');

  // Open new stack C (1/2), then bump old #203 (2/2) updatedAt via post-merge comment/label, then merge C (1/2).
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 210,
      title: `Second stack (1/2) (${tRecur.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T03:00:00Z',
      updatedAt: '2026-11-15T03:00:00Z',
    },
    { now: FIXED_NOW + 1100 },
  );
  assert.equal(tRecur.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 203,
      title: `Audit follow-up (2/2) (${tRecur.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T02:05:00Z',
      updatedAt: '2026-11-15T03:05:00Z',
    },
    { now: FIXED_NOW + 1200 },
  );
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 210,
      title: `Second stack (1/2) (${tRecur.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T03:00:00Z',
      updatedAt: '2026-11-15T03:10:00Z',
    },
    { now: FIXED_NOW + 1300 },
  );
  assert.equal(tRecur.status, 'review');

  // Also verify timestamp-less CLI shape on a reopened task with a pre-existing merged (2/2).
  applyTaskPatch(state.data, t1.id, { status: 'review' }, { now: FIXED_NOW + 1400 });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 150,
      title: `CLI flag stack (1/2) (${t1.key})`,
      state: 'merged',
      merged: true,
    },
    { now: FIXED_NOW + 1400 },
  );
  assert.equal(t1.status, 'review');

  // Backfilling a prior cycle's (2/2) without timestamps after a new follow-up (1/2) is already open
  // does not synthesize a fake mergedAt that prematurely completes the follow-up (1/2) on merge.
  const tBackfill = createTask(state.data, { project: pid.id, title: 'Backfill order guard', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 303,
      title: `Follow-up (1/2) (${tBackfill.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T03:00:00Z',
      updatedAt: '2026-11-15T03:00:00Z',
    },
    { now: Date.parse('2026-11-15T12:00:00Z') },
  );
  assert.equal(tBackfill.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 302,
      title: `Prior cycle (2/2) (${tBackfill.key})`,
      state: 'merged',
      merged: true,
    },
    { now: Date.parse('2026-11-15T12:00:20Z') },
  );
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 303,
      title: `Follow-up (1/2) (${tBackfill.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T03:00:00Z',
      updatedAt: '2026-11-15T03:10:00Z',
    },
    { now: Date.parse('2026-11-15T12:00:40Z') },
  );
  assert.equal(tBackfill.status, 'review');

  // 7. Stale webhook redelivery after a newer body edit unlinked KEY-123 does not re-link the PR or flip status.
  const tUnlink = createTask(state.data, { project: pid.id, title: 'Unlink redelivery guard', status: 'todo' }, { now: FIXED_NOW });
  const openWithKey = {
    repo: 'fitchmultz/pi-durable',
    number: 401,
    title: 'Refactor router',
    body: `Closes ${tUnlink.key}`,
    state: 'open',
    draft: false,
    updatedAt: '2026-11-15T01:00:00Z',
  };
  syncGitHubPullRequests(state.data, openWithKey, { now: FIXED_NOW + 2000 });
  assert.equal(tUnlink.status, 'review');
  assert.equal(tUnlink.prs.length, 1);

  syncGitHubPullRequests(state.data, { ...openWithKey, body: 'Removed accidental task ref', updatedAt: '2026-11-15T01:05:00Z' }, { now: FIXED_NOW + 2100 });
  assert.equal(tUnlink.prs.length, 0);
  assert.equal(tUnlink.status, 'progress');
  applyTaskPatch(state.data, tUnlink.id, { status: 'todo' }, { now: FIXED_NOW + 2200 });

  const staleRedelivery = syncGitHubPullRequests(state.data, openWithKey, { now: FIXED_NOW + 2300 });
  assert.equal(staleRedelivery.changed, false);
  assert.equal(tUnlink.prs.length, 0);
  assert.equal(tUnlink.status, 'todo');

  // 8. Re-syncing a timestamp-less prior (2/2) with a late updatedAt does not turn it into a new stack's completion;
  //    and syncing same-stack #4 (2/2) merged without timestamps before #3 (1/2) merges still completes the stack.
  const tLate = createTask(state.data, { project: pid.id, title: 'Late updatedAt guard', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    { repo: 'fitchmultz/pi-durable', number: 2, title: `Prior (2/2) (${tLate.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-14T10:00:00Z') },
  );
  assert.equal(tLate.status, 'done');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 3,
      title: `Follow-up (1/2) (${tLate.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T01:00:00Z',
    },
    { now: Date.parse('2026-11-15T01:00:00Z') },
  );
  assert.equal(tLate.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 2,
      title: `Prior (2/2) (${tLate.key})`,
      state: 'merged',
      merged: true,
      updatedAt: '2026-11-15T02:00:00Z',
    },
    { now: Date.parse('2026-11-15T02:00:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 3,
      title: `Follow-up (1/2) (${tLate.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T02:30:00Z',
    },
    { now: Date.parse('2026-11-15T02:30:00Z') },
  );
  assert.equal(tLate.status, 'review');
  // Backfilling the prior PR's historical mergedAt (< follow-up createdAt) after the follow-up (1/2) merged stays review.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 2,
      title: `Prior (2/2) (${tLate.key})`,
      state: 'merged',
      merged: true,
      mergedAt: '2026-11-14T10:00:00Z',
      updatedAt: '2026-11-15T03:00:00Z',
    },
    { now: Date.parse('2026-11-15T03:00:00Z') },
  );
  assert.equal(tLate.status, 'review');

  // Out-of-order same-cycle #6 (2/2) synced merged without timestamps while #5 (1/2) is open completes when #5 merges.
  const tOutOrder = createTask(state.data, { project: pid.id, title: 'Out-of-order (2/2) first', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 5,
      title: `Stack part A (1/2) (${tOutOrder.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T01:00:00Z',
    },
    { now: Date.parse('2026-11-15T01:00:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    { repo: 'fitchmultz/pi-durable', number: 6, title: `Stack part B (2/2) (${tOutOrder.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T02:00:00Z') },
  );
  assert.equal(tOutOrder.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 5,
      title: `Stack part A (1/2) (${tOutOrder.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T03:00:00Z',
    },
    { now: Date.parse('2026-11-15T03:00:00Z') },
  );
  assert.equal(tOutOrder.status, 'done');

  // Current-cycle cross-repo (2/2) first synced without timestamps and later re-synced with real mergedAt >= (1/2) createdAt completes the stack.
  const tCross = createTask(state.data, { project: pid.id, title: 'Cross-repo mergedAt backfill', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/front',
      number: 10,
      title: `Feature UI (1/2) (${tCross.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T01:00:00Z',
    },
    { now: Date.parse('2026-11-15T01:00:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/back', number: 20, title: `Feature API (2/2) (${tCross.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T02:00:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/front',
      number: 10,
      title: `Feature UI (1/2) (${tCross.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T03:00:00Z',
    },
    { now: Date.parse('2026-11-15T03:00:00Z') },
  );
  assert.equal(tCross.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/back',
      number: 20,
      title: `Feature API (2/2) (${tCross.key})`,
      state: 'merged',
      merged: true,
      mergedAt: '2026-11-15T02:30:00Z',
      updatedAt: '2026-11-15T04:00:00Z',
    },
    { now: Date.parse('2026-11-15T04:00:00Z') },
  );
  assert.equal(tCross.status, 'done');

  // Cross-repo stack whose (1/2) was synced merged without timestamps at 03:00 completes when (2/2) syncs at 03:05 with mergedAt 02:30.
  const tCrossCli = createTask(state.data, { project: pid.id, title: 'Cross-repo timestamp-less partial', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/front', number: 30, title: `Feature UI (1/2) (${tCrossCli.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T03:00:00Z') },
  );
  assert.equal(tCrossCli.status, 'progress');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/back',
      number: 40,
      title: `Feature API (2/2) (${tCrossCli.key})`,
      state: 'merged',
      merged: true,
      mergedAt: '2026-11-15T02:30:00Z',
      updatedAt: '2026-11-15T02:31:00Z',
    },
    { now: Date.parse('2026-11-15T03:05:00Z') },
  );
  assert.equal(tCrossCli.status, 'done');

  // Cross-repo stack whose (1/2) opens without timestamps, (2/2) merges while (1/2) is open, then (1/2) merges without timestamps reaches done.
  const tCrossOpenCli = createTask(state.data, { project: pid.id, title: 'Cross-repo open CLI partial', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/front', number: 50, title: `Feature UI (1/2) (${tCrossOpenCli.key})`, state: 'open', draft: false },
    { now: Date.parse('2026-11-15T03:10:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/back', number: 60, title: `Feature API (2/2) (${tCrossOpenCli.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T03:15:00Z') },
  );
  assert.equal(tCrossOpenCli.status, 'review');
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/front', number: 50, title: `Feature UI (1/2) (${tCrossOpenCli.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T03:20:00Z') },
  );
  assert.equal(tCrossOpenCli.status, 'done');

  // Timestamp-less cross-repo backfill of a prior (2/2) after a timestamped follow-up (1/2) merged stays review until a real mergedAt >= createdAt arrives.
  const tCrossBackfill = createTask(state.data, { project: pid.id, title: 'Cross-repo timestamp-less backfill guard', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/front',
      number: 70,
      title: `Follow-up UI (1/2) (${tCrossBackfill.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T01:00:00Z',
    },
    { now: Date.parse('2026-11-15T01:00:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/front',
      number: 70,
      title: `Follow-up UI (1/2) (${tCrossBackfill.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T01:00:00Z',
      mergedAt: '2026-11-15T02:00:00Z',
      updatedAt: '2026-11-15T02:00:00Z',
    },
    { now: Date.parse('2026-11-15T02:00:00Z') },
  );
  assert.equal(tCrossBackfill.status, 'review');
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/back', number: 5, title: `Prior cycle (2/2) (${tCrossBackfill.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T03:00:00Z') },
  );
  assert.equal(tCrossBackfill.status, 'review');

  // Timestamp-less cross-repo (1/2) opened and merged on 11-15 stays review when a prior-cycle (2/2) with 11-14 mergedAt is linked afterward.
  const tCrossPrior = createTask(
    state.data,
    { project: pid.id, title: 'Cross-repo prior mergedAt guard', status: 'todo', recur: 'Weekly', due: '2026-11-18' },
    { now: FIXED_NOW },
  );
  const tasksBefore = state.data.tasks.length;
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/front', number: 80, title: `Feature UI (1/2) (${tCrossPrior.key})`, state: 'open', draft: false },
    { now: Date.parse('2026-11-15T03:00:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/front', number: 80, title: `Feature UI (1/2) (${tCrossPrior.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T03:05:00Z') },
  );
  assert.equal(tCrossPrior.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/back',
      number: 8,
      title: `Prior cycle (2/2) (${tCrossPrior.key})`,
      state: 'merged',
      merged: true,
      mergedAt: '2026-11-14T10:00:00Z',
      updatedAt: '2026-11-15T03:10:00Z',
    },
    { now: Date.parse('2026-11-15T03:15:00Z') },
  );
  assert.equal(tCrossPrior.status, 'review');
  assert.equal(state.data.tasks.length, tasksBefore);
});

await test('canceled status excludes tasks from open/overdue counts and progress denominator without counting as done', () => {
  const state = createDefaultState(FIXED_NOW);
  const p = createProject(state.data, { name: 'Cancelation Semantics', key: 'CAN' }, { now: FIXED_NOW });
  const tDone = createTask(state.data, { project: p.id, title: 'Shipped slice', status: 'done' }, { now: FIXED_NOW });
  const tTodo = createTask(state.data, { project: p.id, title: 'Superseded slice', status: 'progress', due: '2026-11-10' }, { now: FIXED_NOW });

  assert.equal(isTaskOverdue(tTodo, FIXED_NOW), true);
  assert.equal(projectProgress(state.data, p.id), 50);

  // Cancel via British spelling alias as well to prevent agent spelling errors.
  applyTaskPatch(state.data, tTodo, { status: 'cancelled' }, { now: FIXED_NOW + 100 });
  assert.equal(tTodo.status, 'canceled');
  assert.equal(tTodo.canceledAt, FIXED_NOW + 100);
  assert.equal(tTodo.prevStatus, 'progress');
  assert.equal(isTaskOverdue(tTodo, FIXED_NOW + 100), false);

  // Canceled tasks are not open, not overdue, and excluded from progress denominator.
  const apiProj = formatProjectForApi(state, p, FIXED_NOW + 100);
  assert.equal(apiProj.taskCount, 2);
  assert.equal(apiProj.doneCount, 1);
  assert.equal(apiProj.canceledCount, 1);
  assert.equal(apiProj.openCount, 0);
  assert.equal(apiProj.overdueCount, 0);
  assert.equal(apiProj.progress, 100);

  assert.deepEqual(
    queryTasks(state.data, { project: p.id, status: 'open' }, { now: FIXED_NOW + 100 }).map(t => t.key),
    [],
  );
  assert.deepEqual(
    queryTasks(state.data, { project: p.id, status: 'canceled' }, { now: FIXED_NOW + 100 }).map(t => t.key),
    [tTodo.key],
  );
  assert.deepEqual(
    queryTasks(state.data, { project: p.id, status: 'done' }, { now: FIXED_NOW + 100 }).map(t => t.key),
    [tDone.key],
  );

  // Reopening clears canceledAt.
  applyTaskPatch(state.data, tTodo, { status: 'todo' }, { now: FIXED_NOW + 200 });
  assert.equal(tTodo.canceledAt, null);
  assert.equal(projectProgress(state.data, p.id), 50);

  // Timestamp-less or updatedAt-only merge syncs do not overwrite an explicit cancellation;
  // only an explicit mergedAt after canceledAt completes the task.
  syncGitHubPullRequests(state.data, { repo: 'acme/app', number: 12, title: `feat: attempt (${tTodo.key})`, state: 'open' }, { now: FIXED_NOW + 1000 });
  applyTaskPatch(state.data, tTodo, { status: 'canceled' }, { now: FIXED_NOW + 2000 });
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/app', number: 12, title: `feat: attempt (${tTodo.key})`, state: 'merged', merged: true },
    { now: FIXED_NOW + 3000 },
  );
  assert.equal(tTodo.status, 'canceled');
  assert.equal(tTodo.canceledAt, FIXED_NOW + 2000);

  // Resyncing PR #12 with an authoritative mergedAt older than canceledAt keeps the task canceled.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 12,
      title: `feat: attempt (${tTodo.key})`,
      state: 'merged',
      merged: true,
      mergedAt: new Date(FIXED_NOW + 1500).toISOString(),
    },
    { now: FIXED_NOW + 3500 },
  );
  assert.equal(tTodo.status, 'canceled');
  assert.equal(tTodo.canceledAt, FIXED_NOW + 2000);

  // Resyncing PR #15 with an authoritative mergedAt after canceledAt completes the task even after an earlier timestamp-less merge.
  const tResync = createTask(state.data, { project: p.id, title: 'Resync slice', status: 'progress' }, { now: FIXED_NOW });
  syncGitHubPullRequests(state.data, { repo: 'acme/app', number: 15, title: `feat: resync (${tResync.key})`, state: 'open' }, { now: FIXED_NOW + 1000 });
  applyTaskPatch(state.data, tResync, { status: 'canceled' }, { now: FIXED_NOW + 2000 });
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/app', number: 15, title: `feat: resync (${tResync.key})`, state: 'merged', merged: true },
    { now: FIXED_NOW + 3000 },
  );
  assert.equal(tResync.status, 'canceled');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 15,
      title: `feat: resync (${tResync.key})`,
      state: 'merged',
      merged: true,
      mergedAt: new Date(FIXED_NOW + 2500).toISOString(),
    },
    { now: FIXED_NOW + 4000 },
  );
  assert.equal(tResync.status, 'done');
  assert.equal(tResync.prs.find(x => x.number === 15)?.mergedAt, FIXED_NOW + 2500);

  // Deliberately reopened tasks with a pre-existing merged link lacking mergedAtExact stay reopened on timestamped resync.
  const tReopened = createTask(
    state.data,
    { project: p.id, title: 'Reopened recurring slice', status: 'done', recur: 'Weekly', due: '2026-11-20' },
    { now: FIXED_NOW },
  );
  tReopened.prs = [
    {
      repo: 'acme/app',
      number: 16,
      title: `feat: legacy (${tReopened.key})`,
      url: 'https://github.com/acme/app/pull/16',
      headRef: 'feat/legacy',
      state: 'merged',
      draft: false,
      closing: true,
      updatedAt: FIXED_NOW + 500,
      linkedSeq: 1,
      mergedSeq: 1,
      mergedAt: FIXED_NOW + 500,
    },
  ];
  applyTaskPatch(state.data, tReopened, { status: 'todo' }, { now: FIXED_NOW + 1000 });
  const countBeforeResync = state.data.tasks.length;
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 16,
      title: `feat: legacy (${tReopened.key})`,
      state: 'merged',
      merged: true,
      mergedAt: new Date(FIXED_NOW + 500).toISOString(),
      updatedAt: new Date(FIXED_NOW + 6000).toISOString(),
    },
    { now: FIXED_NOW + 6000 },
  );
  assert.equal(tReopened.status, 'todo');
  assert.equal(state.data.tasks.length, countBeforeResync);

  // Two-PR canceled task: closing PR #80 merges after canceledAt while sibling PR #81 is still open;
  // once #81 closes unmerged, the deferred post-cancel merge completes the task deterministically.
  const tSibling = createTask(state.data, { project: p.id, title: 'Sibling PR slice', status: 'progress' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    [
      { repo: 'acme/app', number: 80, title: `feat: attempt A (${tSibling.key})`, state: 'open' },
      { repo: 'acme/app', number: 81, title: `feat: attempt B (${tSibling.key})`, state: 'open' },
    ],
    { now: FIXED_NOW + 500 },
  );
  applyTaskPatch(state.data, tSibling, { status: 'canceled' }, { now: FIXED_NOW + 1000 });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 80,
      title: `feat: attempt A (${tSibling.key})`,
      state: 'merged',
      merged: true,
      mergedAt: new Date(FIXED_NOW + 1800).toISOString(),
      updatedAt: new Date(FIXED_NOW + 2000).toISOString(),
    },
    { now: FIXED_NOW + 2000 },
  );
  assert.equal(tSibling.status, 'canceled');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 81,
      title: `feat: attempt B (${tSibling.key})`,
      state: 'closed',
      merged: false,
      updatedAt: new Date(FIXED_NOW + 3000).toISOString(),
    },
    { now: FIXED_NOW + 3000 },
  );
  assert.equal(tSibling.status, 'done');

  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 13,
      title: `feat: superseded (${tTodo.key})`,
      state: 'merged',
      merged: true,
      updatedAt: new Date(FIXED_NOW + 4000).toISOString(),
    },
    { now: FIXED_NOW + 4000 },
  );
  assert.equal(tTodo.status, 'canceled');

  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 14,
      title: `feat: replacement (${tTodo.key})`,
      state: 'merged',
      merged: true,
      mergedAt: new Date(FIXED_NOW + 5000).toISOString(),
    },
    { now: FIXED_NOW + 5000 },
  );
  assert.equal(tTodo.status, 'done');
});

await test('GitHub refs recognize Gr8r and decorated keys outside fenced code and comments', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const p = createProject(data, { name: 'Personal Skills', key: 'PAS' }, { now: FIXED_NOW });
  const t = createTask(data, { project: p.id, title: 'Reference', key: 'PAS-220' }, { now: FIXED_NOW });
  for (const [body, closing] of /** @type {const} */ ([
    ['Gr8r: **PAS-220**', false],
    ['Closes `PAS-220`', true],
    ['Completes Gr8r: PAS-220', true],
  ])) {
    assert.deepEqual(extractPullRequestTaskRefs(data, { body }).get(t.id), { closing });
  }
  const fenced = '````md\n```\nCloses `PAS-220`\n````\n<!-- Completes Gr8r: PAS-220 -->\n~~~\nGr8r: **PAS-220**\n~~~\n> ```\n> Closes PAS-220\n> ```';
  assert.equal(extractPullRequestTaskRefs(data, { body: fenced }).size, 0);
});

await test('pasted PR links deduplicate, enrich without a task key in GitHub, and backfill older comments', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const url = 'https://github.com/fitchmultz/gr8r-studio/pull/';
  const task = createTask(data, { title: 'Track delivery', description: `See [PR](${url}1).` }, { now: FIXED_NOW });
  applyTaskPatch(data, task, { appendDesc: `See also ${url}2.` }, { now: FIXED_NOW + 1 });
  const comment = addComment(data, task, `New ${url}3) and duplicate ${url.toUpperCase()}1.`, { now: FIXED_NOW + 2 });
  updateComment(data, task, comment.id, { text: `Added ${url}4#discussion` }, { now: FIXED_NOW + 3 });
  assert.deepEqual(
    task.prs.map(pr => pr.number),
    [1, 2, 3, 4],
  );
  assert.ok(task.prs.every(pr => pr.source === 'mention' && (pr.closing === false || pr.closing === undefined) && pr.state === 'open' && pr.title === ''));
  assert.equal(required(task.prs[0]).url, `${url}1`);

  const repo = 'fitchmultz/gr8r-studio';
  syncGitHubPullRequests(data, { repo, number: 1, title: 'PR without a key', body: 'No task ref', draft: true, state: 'open' }, { now: FIXED_NOW + 4 });
  assert.equal(required(task.prs[0]).title, 'PR without a key');
  assert.equal(required(task.prs[0]).draft, true);
  assert.equal(required(task.prs[0]).source, 'mention');
  syncGitHubPullRequests(
    data,
    { repo, number: 1, title: 'Merged without a key', state: 'merged', createdAt: FIXED_NOW, mergedAt: FIXED_NOW + 5, updatedAt: FIXED_NOW + 5 },
    { now: FIXED_NOW + 5 },
  );
  assert.equal(required(task.prs[0]).title, 'Merged without a key');
  assert.equal(required(task.prs[0]).state, 'merged');
  assert.equal(required(task.prs[0]).mergedAt, FIXED_NOW + 5);
  assert.equal(required(task.prs[0]).createdAt, FIXED_NOW);
  assert.equal(required(task.prs[0]).updatedAt, FIXED_NOW + 5);
  assert.equal(required(task.prs[0]).source, 'mention');
  assert.equal(required(task.prs[0]).closing, false);
  assert.equal(task.status, 'todo');

  const oldTask = createTask(data, { title: 'Old delivery', status: 'done' }, { now: FIXED_NOW });
  data.comments.push({ id: 'legacy-comment', task: oldTask.id, text: `Merged ${url}5.` });
  syncGitHubPullRequests(data, { repo, number: 5, title: 'Old PR without a key', body: '', state: 'merged' }, { now: FIXED_NOW + 6 });
  assert.equal(required(oldTask.prs[0]).title, 'Old PR without a key');
  assert.equal(required(oldTask.prs[0]).source, 'mention');
  assert.equal(required(oldTask.prs[0]).closing, false);
  addComment(data, oldTask, `Another delivery: ${url}6`, { now: FIXED_NOW + 7 });
  assert.equal(required(oldTask.prs[1]).state, 'merged');
});

await test('syncing a browser PR mention does not overwrite GitHub metadata received in the meantime', () => {
  const base = createDefaultState(FIXED_NOW);
  const task = createTask(base.data, { title: 'PR sync race' }, { now: FIXED_NOW });
  const server = structuredClone(base);
  const client = structuredClone(base);
  const repo = 'fitchmultz/gr8r-studio';
  addComment(client.data, task.id, `https://github.com/${repo}/pull/7`, { now: FIXED_NOW + 1 });
  syncGitHubPullRequests(
    server.data,
    [
      { repo, number: 7, title: `Ship the fix (${task.key})`, state: 'open', updatedAt: FIXED_NOW + 2 },
      { repo, number: 8, title: `Follow-up (${task.key})`, state: 'open', updatedAt: FIXED_NOW + 2 },
    ],
    { now: FIXED_NOW + 2 },
  );
  applyWorkspacePatch(server, diffWorkspacePatch(base, client), { now: FIXED_NOW + 3 });
  const merged = required(server.data.tasks.find(t => t.id === task.id));
  assert.ok(merged.prs);
  assert.equal(merged.prs.length, 2);
  assert.equal(required(merged.prs[0]).source, 'mention');
  assert.equal(required(merged.prs[0]).closing, true);
  assert.equal(required(merged.prs[0]).title, `Ship the fix (${task.key})`);
  assert.equal(required(merged.prs[1]).title, `Follow-up (${task.key})`);
});

await test('closing a follow-up PR only considers merges from its own review cycle', () => {
  const { data } = createDefaultState();
  const t = createTask(data, { title: 'Delivery' });
  const pr = { repo: 'acme/app', title: t.key };
  syncGitHubPullRequests(data, { ...pr, number: 10, state: 'merged' }, { now: FIXED_NOW });
  assert.equal(t.status, 'done');
  syncGitHubPullRequests(data, { ...pr, number: 11, state: 'open', createdAt: FIXED_NOW + 1 });
  assert.equal(t.status, 'review');
  syncGitHubPullRequests(data, { ...pr, number: 11, state: 'closed' });
  assert.equal(t.status, 'progress');
  syncGitHubPullRequests(data, [
    { ...pr, number: 12, state: 'open' },
    { ...pr, number: 13, state: 'open' },
  ]);
  syncGitHubPullRequests(data, { ...pr, number: 12, state: 'merged' });
  assert.equal(t.status, 'review');
  syncGitHubPullRequests(data, { ...pr, number: 13, state: 'closed' });
  assert.equal(t.status, 'done');
});

await test('explicit Refs hold completion even after a mention, and metadata refreshes respect a manual reopen', () => {
  const { data } = createDefaultState();
  const t = createTask(data, { title: 'Release', descMd: 'See https://github.com/acme/app/pull/1' });
  const ref = { repo: 'acme/app', number: 1 };
  const closing = { repo: 'acme/app', number: 2 };
  syncGitHubPullRequests(data, { ...ref, body: `Refs ${t.key}`, state: 'open' });
  syncGitHubPullRequests(data, { ...closing, title: t.key, headRef: 'feature', draft: true });
  syncGitHubPullRequests(data, { ...closing, body: 'Ready', draft: false });
  assert.equal(t.status, 'review');
  syncGitHubPullRequests(data, { ...closing, state: 'merged' }, { agent: 'pi' });
  assert.equal(t.status, 'review');
  assert.equal(data.activity.find(a => a.verb === 'merged PR on')?.agent, 'pi');
  syncGitHubPullRequests(data, { ...ref, state: 'closed' });
  assert.equal(t.status, 'done');
  applyTaskPatch(data, t, { status: 'todo' });
  syncGitHubPullRequests(data, { ...closing, title: '', merged: false });
  const link = required(t.prs.find(x => x.number === 2));
  assert.deepEqual([link.title, link.state, link.headRef, t.status], ['', 'merged', 'feature', 'todo']);
});

await test('an exact post-cancellation merge time counts even when it matches the earlier estimate', () => {
  const { data } = createDefaultState();
  const t = createTask(data, { title: 'Release', status: 'canceled', canceledAt: FIXED_NOW });
  const pr = { repo: 'acme/app', number: 1, title: t.key, state: 'merged', updatedAt: FIXED_NOW + 100 };
  syncGitHubPullRequests(data, pr);
  assert.equal(t.status, 'canceled');
  syncGitHubPullRequests(data, { ...pr, mergedAt: pr.updatedAt });
  assert.equal(t.status, 'done');
});

await test('syncGitHubPullRequests rejects invalid pull request state strings with DomainError 400', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const task = required(data.tasks[0]);
  assert.throws(
    () => syncGitHubPullRequests(data, { repo: 'acme/app', number: 501, title: task.key, state: 'pending' }, { now: FIXED_NOW }),
    err => err instanceof DomainError && err.status === 400,
  );
});
