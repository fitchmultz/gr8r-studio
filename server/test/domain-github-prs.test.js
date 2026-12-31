import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addComment, updateComment } from '../../src/core/domain/actions.js';
import { createDefaultState } from '../../src/core/domain/base.js';
import { applyTaskPatch } from '../../src/core/domain/edit-task.js';
import { extractPullRequestTaskRefs, syncGitHubPullRequests } from '../../src/core/domain/github.js';
import { searchWorkspace } from '../../src/core/domain/query.js';
import { createTask, duplicateTask } from '../../src/core/domain/tasks.js';
import { FIXED_NOW, assertDomainError, createProjectWorkspace } from './domain-helpers.js';
import { required } from './json-helpers.js';

/** @param {string} iso */
const ts = iso => Date.parse(iso);

/**
 * @param {import('../../types/fork-domain.js').WorkspaceData} data
 * @param {unknown} pr
 * @param {number | string} [at]
 * @param {import('../../types/fork-domain.js').MutationOptions} [extra]
 */
const sync = (data, pr, at, extra) =>
  syncGitHubPullRequests(data, pr, {
    ...(at !== undefined ? { now: typeof at === 'string' ? ts(at) : at } : {}),
    ...extra,
  });

await test('extractPullRequestTaskRefs recognizes Gr8r and decorated keys outside fenced code and HTML comments', () => {
  const { data, project: p } = createProjectWorkspace({ name: 'Personal Skills', key: 'PAS' });
  const t = createTask(data, { project: p.id, title: 'Reference', key: 'PAS-220' }, { now: FIXED_NOW });
  /** @type {readonly [string, boolean][]} */
  const cases = [
    ['Gr8r: **PAS-220**', false],
    ['Closes `PAS-220`', true],
    ['Completes Gr8r: PAS-220', true],
  ];
  for (const [body, closing] of cases) {
    assert.deepEqual(extractPullRequestTaskRefs(data, { body }).get(t.id), { closing });
  }
  const fenced = '````md\n```\nCloses `PAS-220`\n````\n<!-- Completes Gr8r: PAS-220 -->\n~~~\nGr8r: **PAS-220**\n~~~\n> ```\n> Closes PAS-220\n> ```';
  assert.equal(extractPullRequestTaskRefs(data, { body: fenced }).size, 0);
});

await test('syncGitHubPullRequests handles draft/ready/merge, Refs vs Closes, idempotency, recurrence, and state validation', () => {
  const { data, project: pid } = createProjectWorkspace({ name: 'Pi Durable', key: 'PID', status: 'active' });
  const t1 = createTask(data, { project: pid.id, title: 'Slice 1', status: 'backlog' }, { now: FIXED_NOW });
  const t2 = createTask(data, { project: pid.id, title: 'Untouched', status: 'todo' }, { now: FIXED_NOW });
  const t3 = createTask(data, { project: pid.id, title: 'Referenced', status: 'backlog' }, { now: FIXED_NOW });
  const repo = 'fitchmultz/pi-durable';

  // Draft PR via headRef moves backlog -> progress; prose/fenced mentions are ignored; Refs links non-closing.
  const draftPayload = {
    repo,
    number: 101,
    title: 'Ledger schema (1/2)',
    headRef: 'feat/pid-201-ledger',
    body: 'Avoids colliding with PID-202.\n```\nCloses PID-202\n```\nRefs PID-203',
    state: 'OPEN',
    draft: true,
    updatedAt: '2026-11-15T01:00:00Z',
  };
  assert.equal(sync(data, [draftPayload], FIXED_NOW + 100).changed, true);
  assert.equal(t1.status, 'progress');
  assert.equal(t2.status, 'todo');
  assert.equal(t2.prs.length, 0);
  assert.equal(t3.status, 'progress');
  assert.equal(required(t3.prs[0]).closing, false);

  // Identical resync is a no-op; ready moves to review; older updatedAt event is ignored.
  assert.equal(sync(data, [{ ...draftPayload, state: 'open' }], FIXED_NOW + 200).changed, false);
  sync(data, { ...draftPayload, body: 'Refs PID-203', draft: false, updatedAt: '2026-11-15T01:05:00Z' }, FIXED_NOW + 300);
  assert.equal(t1.status, 'review');
  const stale = sync(data, { ...draftPayload, body: 'Refs PID-203', draft: true, updatedAt: '2026-11-15T01:01:00Z' }, FIXED_NOW + 350);
  assert.equal(stale.changed, false);
  assert.equal(required(t1.prs[0]).draft, false);

  // Merging (1/2) alone keeps t1 in review and Refs-only t3 open; merging (2/2) completes stack and clears prs on duplicate.
  sync(data, { ...draftPayload, body: 'Refs PID-203', state: 'MERGED', merged: true, updatedAt: '2026-11-15T01:10:00Z' }, FIXED_NOW + 400);
  assert.equal(t1.status, 'review');
  assert.equal(t3.status, 'progress');

  const part2 = {
    repo,
    number: 102,
    title: 'Ledger UI (2/2) (PID-201)',
    headRef: 'feat/ledger-ui',
    body: '',
    state: 'merged',
    merged: true,
    updatedAt: '2026-11-15T01:15:00Z',
  };
  sync(data, part2, FIXED_NOW + 500);
  assert.equal(t1.status, 'done');
  assert.equal(t1.prs.length, 2);
  assert.equal(searchWorkspace(data, 'pi-durable#102').tasks[0]?.id, t1.id);
  assert.deepEqual(duplicateTask(data, t1.id, { now: FIXED_NOW + 600 }).prs, []);

  // Completing a recurring task via PR merge spawns the next occurrence with empty prs.
  const tRecur = createTask(data, { project: pid.id, title: 'Weekly audit', status: 'todo', recur: 'Weekly', due: '2026-11-18' }, { now: FIXED_NOW });
  sync(
    data,
    {
      repo,
      number: 201,
      title: `Initial audit (${tRecur.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T01:20:00Z',
    },
    FIXED_NOW + 700,
  );
  assert.equal(tRecur.status, 'done');
  assert.deepEqual(required(data.tasks.find(x => x.id !== tRecur.id && x.title === 'Weekly audit')).prs, []);

  assertDomainError(() => sync(data, { repo, number: 501, title: t1.key, state: 'pending' }, FIXED_NOW));
});

await test('stacked PR merge completion enforces cycle boundaries across same-repo and cross-repo stacks', () => {
  const { data, project: pid } = createProjectWorkspace({ name: 'Stacks', key: 'STK' });
  const repo = 'fitchmultz/pi-durable';

  // 1. Same-repo: prior merged (2/2) with later updatedAt bump or historical mergedAt backfill never completes a newer (1/2).
  const tPrior = createTask(data, { project: pid.id, title: 'Same-repo prior stack', status: 'todo' }, { now: FIXED_NOW });
  const prior2 = { repo, number: 2, title: `Prior (2/2) (${tPrior.key})`, state: 'merged', merged: true };
  sync(data, prior2, '2026-11-14T10:00:00Z');
  assert.equal(tPrior.status, 'done');
  const followUp1 = {
    repo,
    number: 3,
    title: `Follow-up (1/2) (${tPrior.key})`,
    createdAt: '2026-11-15T01:00:00Z',
  };
  sync(data, { ...followUp1, state: 'open', draft: false, updatedAt: '2026-11-15T01:00:00Z' }, '2026-11-15T01:00:00Z');
  assert.equal(tPrior.status, 'review');
  sync(data, { ...prior2, updatedAt: '2026-11-15T02:00:00Z' }, '2026-11-15T02:00:00Z');
  sync(data, { ...followUp1, state: 'merged', merged: true, updatedAt: '2026-11-15T02:30:00Z' }, '2026-11-15T02:30:00Z');
  assert.equal(tPrior.status, 'review');
  sync(data, { ...prior2, mergedAt: '2026-11-14T10:00:00Z', updatedAt: '2026-11-15T03:00:00Z' }, '2026-11-15T03:00:00Z');
  assert.equal(tPrior.status, 'review');
  sync(data, { repo, number: 4, title: `CLI follow-up (1/2) (${tPrior.key})`, state: 'merged', merged: true }, '2026-11-15T03:10:00Z');
  assert.equal(tPrior.status, 'review');

  // 2. Same-repo out-of-order: higher-numbered (2/2) merged while (1/2) is open completes when (1/2) merges.
  const tOutOrder = createTask(data, { project: pid.id, title: 'Out-of-order same-repo', status: 'todo' }, { now: FIXED_NOW });
  const partA = { repo, number: 5, title: `Part A (1/2) (${tOutOrder.key})`, createdAt: '2026-11-15T01:00:00Z' };
  sync(data, { ...partA, state: 'open', draft: false, updatedAt: '2026-11-15T01:00:00Z' }, '2026-11-15T01:00:00Z');
  sync(data, { repo, number: 6, title: `Part B (2/2) (${tOutOrder.key})`, state: 'merged', merged: true }, '2026-11-15T02:00:00Z');
  assert.equal(tOutOrder.status, 'review');
  sync(data, { ...partA, state: 'merged', merged: true, updatedAt: '2026-11-15T03:00:00Z' }, '2026-11-15T03:00:00Z');
  assert.equal(tOutOrder.status, 'done');

  // 3. Cross-repo with createdAt: timestamp-less (2/2) stays review until authoritative mergedAt >= (1/2) createdAt arrives.
  const tCross = createTask(data, { project: pid.id, title: 'Cross-repo mergedAt backfill', status: 'todo' }, { now: FIXED_NOW });
  const front10 = { repo: 'acme/front', number: 10, title: `UI (1/2) (${tCross.key})`, createdAt: '2026-11-15T01:00:00Z' };
  const back20 = { repo: 'acme/back', number: 20, title: `API (2/2) (${tCross.key})`, state: 'merged', merged: true };
  sync(data, { ...front10, state: 'open', draft: false, updatedAt: '2026-11-15T01:00:00Z' }, '2026-11-15T01:00:00Z');
  sync(data, back20, '2026-11-15T02:00:00Z');
  sync(data, { ...front10, state: 'merged', merged: true, updatedAt: '2026-11-15T03:00:00Z' }, '2026-11-15T03:00:00Z');
  assert.equal(tCross.status, 'review');
  sync(data, { ...back20, mergedAt: '2026-11-15T02:30:00Z', updatedAt: '2026-11-15T04:00:00Z' }, '2026-11-15T04:00:00Z');
  assert.equal(tCross.status, 'done');

  // 4. Cross-repo without createdAt: direct partial enters progress; same-cycle sequence completes; prior mergedAt < observedOpenAt stays review.
  const tDirect = createTask(data, { project: pid.id, title: 'Cross-repo direct partial', status: 'todo' }, { now: FIXED_NOW });
  sync(data, { repo: 'acme/front', number: 30, title: `UI (1/2) (${tDirect.key})`, state: 'merged', merged: true }, '2026-11-15T03:00:00Z');
  assert.equal(tDirect.status, 'progress');
  sync(
    data,
    {
      repo: 'acme/back',
      number: 40,
      title: `API (2/2) (${tDirect.key})`,
      state: 'merged',
      merged: true,
      mergedAt: '2026-11-15T02:30:00Z',
      updatedAt: '2026-11-15T02:31:00Z',
    },
    '2026-11-15T03:05:00Z',
  );
  assert.equal(tDirect.status, 'done');

  const tSeq = createTask(data, { project: pid.id, title: 'Cross-repo sequence completion', status: 'todo' }, { now: FIXED_NOW });
  sync(data, { repo: 'acme/front', number: 50, title: `UI (1/2) (${tSeq.key})`, state: 'open', draft: false }, '2026-11-15T03:10:00Z');
  sync(data, { repo: 'acme/back', number: 60, title: `API (2/2) (${tSeq.key})`, state: 'merged', merged: true }, '2026-11-15T03:15:00Z');
  assert.equal(tSeq.status, 'review');
  sync(data, { repo: 'acme/front', number: 50, title: `UI (1/2) (${tSeq.key})`, state: 'merged', merged: true }, '2026-11-15T03:20:00Z');
  assert.equal(tSeq.status, 'done');

  const tObs = createTask(
    data,
    { project: pid.id, title: 'Cross-repo observedOpenAt', status: 'todo', recur: 'Weekly', due: '2026-11-18' },
    { now: FIXED_NOW },
  );
  const tasksBefore = data.tasks.length;
  sync(data, { repo: 'acme/front', number: 80, title: `UI (1/2) (${tObs.key})`, state: 'open', draft: false }, '2026-11-15T03:00:00Z');
  sync(data, { repo: 'acme/front', number: 80, title: `UI (1/2) (${tObs.key})`, state: 'merged', merged: true }, '2026-11-15T03:05:00Z');
  sync(
    data,
    {
      repo: 'acme/back',
      number: 8,
      title: `Prior (2/2) (${tObs.key})`,
      state: 'merged',
      merged: true,
      mergedAt: '2026-11-14T10:00:00Z',
      updatedAt: '2026-11-15T03:10:00Z',
    },
    '2026-11-15T03:15:00Z',
  );
  assert.equal(tObs.status, 'review');
  assert.equal(data.tasks.length, tasksBefore);
});

await test('unlinking a PR drops review status and watermarks block stale webhook redelivery', () => {
  const { data, project: pid } = createProjectWorkspace({ name: 'Unlink', key: 'UNL' });
  const task = createTask(data, { project: pid.id, title: 'Unlink redelivery guard', status: 'todo' }, { now: FIXED_NOW });
  const openWithKey = {
    repo: 'fitchmultz/pi-durable',
    number: 401,
    title: 'Refactor router',
    body: `Closes ${task.key}`,
    state: 'open',
    draft: false,
    updatedAt: '2026-11-15T01:00:00Z',
  };
  sync(data, openWithKey, FIXED_NOW + 100);
  assert.equal(task.status, 'review');
  assert.equal(task.prs.length, 1);

  sync(data, { ...openWithKey, body: 'Removed accidental ref', updatedAt: '2026-11-15T01:05:00Z' }, FIXED_NOW + 200);
  assert.equal(task.prs.length, 0);
  assert.equal(task.status, 'progress');
  applyTaskPatch(data, task.id, { status: 'todo' }, { now: FIXED_NOW + 300 });

  assert.equal(sync(data, openWithKey, FIXED_NOW + 400).changed, false);
  assert.equal(task.prs.length, 0);
  assert.equal(task.status, 'todo');
});

await test('canceled and manually reopened tasks require an authoritative post-cancel merge timestamp to complete', () => {
  const { data, project: p } = createProjectWorkspace({ name: 'Cancel Merge', key: 'CMG' });
  const repo = 'acme/app';

  // Timestamp-less, updatedAt-only, and pre-cancel mergedAt syncs leave a canceled task canceled.
  const t1 = createTask(data, { project: p.id, title: 'Canceled slice', status: 'progress' }, { now: FIXED_NOW });
  sync(data, { repo, number: 12, title: `feat: attempt (${t1.key})`, state: 'open' }, FIXED_NOW + 1000);
  applyTaskPatch(data, t1, { status: 'canceled' }, { now: FIXED_NOW + 2000 });
  sync(data, { repo, number: 12, title: `feat: attempt (${t1.key})`, state: 'merged', merged: true }, FIXED_NOW + 3000);
  assert.equal(t1.status, 'canceled');
  sync(
    data,
    { repo, number: 12, title: `feat: attempt (${t1.key})`, state: 'merged', merged: true, mergedAt: new Date(FIXED_NOW + 1500).toISOString() },
    FIXED_NOW + 3500,
  );
  assert.equal(t1.status, 'canceled');

  // Exact mergedAt > canceledAt completes even when matching the prior updatedAt estimate.
  const tExact = createTask(data, { project: p.id, title: 'Exact time', status: 'canceled', canceledAt: FIXED_NOW }, { now: FIXED_NOW });
  const exactPr = { repo, number: 15, title: tExact.key, state: 'merged', updatedAt: FIXED_NOW + 100 };
  sync(data, exactPr, FIXED_NOW + 100);
  assert.equal(tExact.status, 'canceled');
  sync(data, { ...exactPr, mergedAt: exactPr.updatedAt }, FIXED_NOW + 200);
  assert.equal(tExact.status, 'done');
  assert.equal(tExact.prs.find(x => x.number === 15)?.mergedAt, FIXED_NOW + 100);

  // Two-PR canceled task: deferred post-cancel merge completes once the sibling open PR closes unmerged.
  const tSibling = createTask(data, { project: p.id, title: 'Sibling PR slice', status: 'progress' }, { now: FIXED_NOW });
  sync(
    data,
    [
      { repo, number: 80, title: `feat: A (${tSibling.key})`, state: 'open' },
      { repo, number: 81, title: `feat: B (${tSibling.key})`, state: 'open' },
    ],
    FIXED_NOW + 500,
  );
  applyTaskPatch(data, tSibling, { status: 'canceled' }, { now: FIXED_NOW + 1000 });
  sync(
    data,
    {
      repo,
      number: 80,
      title: `feat: A (${tSibling.key})`,
      state: 'merged',
      merged: true,
      mergedAt: new Date(FIXED_NOW + 1800).toISOString(),
      updatedAt: new Date(FIXED_NOW + 2000).toISOString(),
    },
    FIXED_NOW + 2000,
  );
  assert.equal(tSibling.status, 'canceled');
  sync(
    data,
    { repo, number: 81, title: `feat: B (${tSibling.key})`, state: 'closed', merged: false, updatedAt: new Date(FIXED_NOW + 3000).toISOString() },
    FIXED_NOW + 3000,
  );
  assert.equal(tSibling.status, 'done');

  // Reopened recurring task with a pre-existing merged link lacking mergedAtExact stays reopened on timestamped resync.
  const tReopened = createTask(data, { project: p.id, title: 'Reopened recurring', status: 'done', recur: 'Weekly', due: '2026-11-20' }, { now: FIXED_NOW });
  tReopened.prs = [
    {
      repo,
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
  applyTaskPatch(data, tReopened, { status: 'todo' }, { now: FIXED_NOW + 1000 });
  const countBefore = data.tasks.length;
  sync(
    data,
    {
      repo,
      number: 16,
      title: `feat: legacy (${tReopened.key})`,
      state: 'merged',
      merged: true,
      mergedAt: new Date(FIXED_NOW + 500).toISOString(),
      updatedAt: new Date(FIXED_NOW + 6000).toISOString(),
    },
    FIXED_NOW + 6000,
  );
  assert.equal(tReopened.status, 'todo');
  assert.equal(data.tasks.length, countBefore);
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
  sync(data, { repo, number: 1, title: 'PR without a key', body: 'No task ref', draft: true, state: 'open' }, FIXED_NOW + 4);
  assert.equal(required(task.prs[0]).draft, true);
  sync(
    data,
    { repo, number: 1, title: 'Merged without a key', state: 'merged', createdAt: FIXED_NOW, mergedAt: FIXED_NOW + 5, updatedAt: FIXED_NOW + 5 },
    FIXED_NOW + 5,
  );
  const pr0 = required(task.prs[0]);
  assert.deepEqual(
    [pr0.title, pr0.state, pr0.mergedAt, pr0.source, pr0.closing, task.status],
    ['Merged without a key', 'merged', FIXED_NOW + 5, 'mention', false, 'todo'],
  );

  const oldTask = createTask(data, { title: 'Old delivery', status: 'done' }, { now: FIXED_NOW });
  data.comments.push({ id: 'legacy-comment', task: oldTask.id, text: `Merged ${url}5.` });
  sync(data, { repo, number: 5, title: 'Old PR without a key', body: '', state: 'merged' }, FIXED_NOW + 6);
  assert.equal(required(oldTask.prs[0]).title, 'Old PR without a key');
  assert.equal(required(oldTask.prs[0]).source, 'mention');
  addComment(data, oldTask, `Another delivery: ${url}6`, { now: FIXED_NOW + 7 });
  assert.equal(required(oldTask.prs[1]).state, 'merged');
});

await test('follow-up PR cycles, Refs holding completion after mention, and metadata refreshes preserve task status', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const tCycle = createTask(data, { title: 'Delivery' }, { now: FIXED_NOW });
  const pr = { repo: 'acme/app', title: tCycle.key };
  sync(data, { ...pr, number: 10, state: 'merged' }, FIXED_NOW);
  assert.equal(tCycle.status, 'done');
  sync(data, { ...pr, number: 11, state: 'open', createdAt: FIXED_NOW + 1 });
  assert.equal(tCycle.status, 'review');
  sync(data, { ...pr, number: 11, state: 'closed' });
  assert.equal(tCycle.status, 'progress');

  sync(data, [
    { ...pr, number: 12, state: 'open' },
    { ...pr, number: 13, state: 'open' },
  ]);
  sync(data, { ...pr, number: 12, state: 'merged' });
  assert.equal(tCycle.status, 'review');
  sync(data, { ...pr, number: 13, state: 'closed' });
  assert.equal(tCycle.status, 'done');

  // Explicit Refs upgrade a mention link to hold completion until closed; metadata refreshes respect manual reopen.
  const tRef = createTask(data, { title: 'Release', descMd: 'See https://github.com/acme/app/pull/1' }, { now: FIXED_NOW });
  const ref = { repo: 'acme/app', number: 1 };
  const closing = { repo: 'acme/app', number: 2 };
  sync(data, { ...ref, body: `Refs ${tRef.key}`, state: 'open' });
  sync(data, { ...closing, title: tRef.key, headRef: 'feature', draft: true });
  sync(data, { ...closing, body: 'Ready', draft: false });
  assert.equal(tRef.status, 'review');
  sync(data, { ...closing, state: 'merged' }, undefined, { agent: 'pi' });
  assert.equal(tRef.status, 'review');
  assert.equal(data.activity.find(a => a.verb === 'merged PR on')?.agent, 'pi');
  sync(data, { ...ref, state: 'closed' });
  assert.equal(tRef.status, 'done');

  applyTaskPatch(data, tRef, { status: 'todo' });
  sync(data, { ...closing, title: '', merged: false });
  const link = required(tRef.prs.find(x => x.number === 2));
  assert.deepEqual([link.title, link.state, link.headRef, tRef.status], ['', 'merged', 'feature', 'todo']);
});
