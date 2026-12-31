import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { addComment } from '../../src/core/domain/actions.js';
import { createDefaultState } from '../../src/core/domain/base.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { createProject } from '../../src/core/domain/projects.js';
import { createTask, deleteTasks } from '../../src/core/domain/tasks.js';
import { handleDomainApi } from '../api.js';
import { liteState } from '../sqlite-deltas.js';
import { numeric, record, required, rows, string } from './json-helpers.js';
import { apiJson, checkedWorkspace, jsonBody, keyedWrite, storedState, withServer } from './server-harness.js';

/** @typedef {import('../../types/fork-domain.js').WorkspaceState} WorkspaceState */

await test('domain API applies atomic project, task, subtask, comment, notification, claim, search, and activity operations', async t => {
  const { base } = await withServer(t);

  const ws0 = await apiJson(base, 'GET', 'workspace');
  assert.equal(ws0.status, 200);
  assert.equal(ws0.json['rev'], 0);
  assert.equal(ws0.json['initialized'], false);
  // Reading /api/workspace does not mutate an uninitialized server.
  assert.deepEqual((await apiJson(base, 'GET', 'state')).json, { rev: 0, state: null });

  const createdProj = await apiJson(base, 'POST', 'projects', { name: 'Pi Durable', key: 'PID', status: 'active' });
  assert.equal(createdProj.status, 201);
  assert.equal(createdProj.json['rev'], 1);
  assert.equal(record(createdProj.json['project'])['key'], 'PID');
  assert.equal(record(createdProj.json['project'])['due'], null);

  const batch = await apiJson(base, 'POST', 'tasks', {
    project: 'PID',
    tasks: [
      { title: 'Slice 1', priority: 'high', assignee: 'me', labels: ['backend'], desc: '#### Goal\n\nShip **UsageDoc**.' },
      { title: 'Slice 2', priority: 'medium', deps: ['PID-201'] },
    ],
  });
  assert.equal(batch.status, 201);
  assert.equal(batch.json['rev'], 2);
  assert.deepEqual(
    rows(batch.json['tasks']).map(x => x['key']),
    ['PID-201', 'PID-202'],
  );
  assert.deepEqual(required(rows(batch.json['tasks'])[1])['depKeys'], ['PID-201']);

  // Optional ifRev guard rejects stale mutations without touching state.
  assert.equal((await apiJson(base, 'PATCH', 'tasks/PID-201', { ifRev: 1, status: 'done' })).status, 409);

  // Subtasks, comments, and task patches advance revision atomically.
  const sub = await apiJson(base, 'POST', 'tasks/PID-201/subtasks', { title: 'Add projection', note: 'Include child runs' });
  assert.equal(sub.status, 201);
  const sid = string(record(sub.json['subtask'])['id']);

  const doneSub = await apiJson(base, 'PATCH', `tasks/PID-201/subtasks/${sid}`, { done: true });
  assert.equal(doneSub.status, 200);
  assert.equal(record(doneSub.json['task'])['subtaskDoneCount'], 1);

  const cmt = await apiJson(base, 'POST', 'tasks/PID-201/comments', { text: 'PR #42 merged and verified live' });
  assert.equal(cmt.status, 201);

  const detail = await apiJson(base, 'GET', 'tasks/pid-201');
  assert.equal(detail.status, 200);
  assert.equal(record(detail.json['task'])['descMarkdown'], '#### Goal\n\nShip **UsageDoc**.');
  assert.equal(rows(detail.json['comments']).length, 1);
  assert.ok(rows(detail.json['activity']).length >= 3);

  const promoted = await apiJson(base, 'POST', `tasks/PID-201/subtasks/${sid}/promote`, {});
  assert.equal(promoted.status, 201);
  assert.equal(record(promoted.json['task'])['key'], 'PID-203');
  assert.equal(record(promoted.json['parentTask'])['subtaskCount'], 0);

  // Atomic PATCH /tasks/:ref with comment validates empty comments, bumps rev once, and records a completion receipt without routine agent inbox noise.
  const badComment = await apiJson(base, 'PATCH', 'tasks/PID-202', { status: 'done', comment: '   ' });
  assert.equal(badComment.status, 400);
  assert.equal(badComment.json['error'], 'Comment text cannot be empty');

  const revBeforePatch = numeric((await apiJson(base, 'GET', 'tasks/PID-202')).json['rev']);
  const atomicDone = await apiJson(
    base,
    'PATCH',
    'tasks/PID-202',
    { status: 'done', comment: 'Merged PR #77 and verified' },
    { 'x-gr8r-agent': 'pi:atomic-worker' },
  );
  assert.equal(atomicDone.status, 200);
  assert.equal(atomicDone.json['rev'], revBeforePatch + 1);
  const atomicTask = record(atomicDone.json['task']);
  const atomicReceipt = record(atomicTask['receipt']);
  assert.equal(atomicTask['status'], 'done');
  assert.equal(atomicTask['commentCount'], 1);
  assert.equal(atomicReceipt['summary'], 'Merged PR #77 and verified');
  assert.equal(atomicReceipt['agent'], 'pi:atomic-worker');
  assert.equal(record(atomicDone.json['comment'])['text'], 'Merged PR #77 and verified');
  assert.equal(rows((await apiJson(base, 'GET', 'inbox?task=PID-202')).json['notifications']).length, 0);

  // needsOwner + comment in one PATCH emits a single blocker notification with the comment snippet.
  const atomicBlocker = await apiJson(
    base,
    'PATCH',
    'tasks/PID-203',
    { status: 'progress', needsOwner: true, comment: 'Need API key rotation sign-off' },
    { 'x-gr8r-agent': 'pi:atomic-worker' },
  );
  assert.equal(atomicBlocker.status, 200);
  const blockers = rows((await apiJson(base, 'GET', 'inbox?task=PID-203')).json['notifications']);
  assert.equal(blockers.length, 1);
  assert.equal(required(blockers[0])['type'], 'blocker');
  assert.equal(required(blockers[0])['snippet'], 'Need API key rotation sign-off');

  const wsForMember = await apiJson(base, 'GET', 'workspace');
  await apiJson(base, 'PATCH', 'workspace', {
    baseRev: wsForMember.json['rev'],
    patch: {
      members: {
        created: [{ id: 'm2', name: 'Alex Teammate', email: 'alex@example.com', role: 'Member', team: '', title: '', c: '#38A169', status: 'active' }],
        updated: {},
        deleted: [],
      },
    },
  });

  // Assigning owner + plain comment in one PATCH preserves both assign and comment notifications.
  await apiJson(base, 'POST', 'tasks', { project: 'PID', title: 'Assign plus comment slice', assignee: null });
  const assignComment = await apiJson(base, 'PATCH', 'tasks/PID-204', { by: 'm2', assignee: 'me', comment: 'Please review the handoff diff' });
  assert.equal(assignComment.status, 200);
  assert.deepEqual(
    rows((await apiJson(base, 'GET', 'inbox?task=PID-204')).json['notifications']).map(n => [n['type'], n['snippet']]),
    [
      ['comment', 'Please review the handoff diff'],
      ['assign', ''],
    ],
  );

  // POST /api/tasks accepts `dep` alias; when a status+comment PATCH suppresses its own comment notification
  // (push_mention === false on @owner, or non-agent commenting on another member's task), the status update keeps the snippet.
  const depCreate = await apiJson(base, 'POST', 'tasks', { project: 'PID', title: 'REST dep alias create', dep: 'PID-204' });
  assert.equal(depCreate.status, 201);
  const depKey = string(record(depCreate.json['task'])['key']);
  assert.deepEqual(record(depCreate.json['task'])['depKeys'], ['PID-204']);

  await apiJson(base, 'PATCH', 'workspace', {
    baseRev: depCreate.json['rev'],
    patch: { notifPrefs: { set: { push_mention: false }, deleted: [] } },
  });
  assert.equal((await apiJson(base, 'PATCH', `tasks/${depKey}`, { by: 'm2', status: 'done', comment: '@Mitch finished and verified' })).status, 200);
  assert.deepEqual(
    rows((await apiJson(base, 'GET', `inbox?task=${depKey}`)).json['notifications']).map(n => [n['type'], n['text'], n['snippet']]),
    [['update', 'completed', '@Mitch finished and verified']],
  );
  const latestWs = await apiJson(base, 'GET', 'workspace');
  await apiJson(base, 'PATCH', 'workspace', {
    baseRev: latestWs.json['rev'],
    patch: { notifPrefs: { set: { push_mention: true }, deleted: [] } },
  });

  const otherTask = await apiJson(base, 'POST', 'tasks', { project: 'PID', title: 'Other member task', assignee: 'm2' });
  const otherKey = string(record(otherTask.json['task'])['key']);
  assert.equal((await apiJson(base, 'PATCH', `tasks/${otherKey}`, { by: 'm2', status: 'done', comment: 'All green from teammate' })).status, 200);
  assert.deepEqual(
    rows((await apiJson(base, 'GET', `inbox?task=${otherKey}`)).json['notifications']).map(n => [n['type'], n['text'], n['snippet']]),
    [['update', 'completed', 'All green from teammate']],
  );

  // Idempotent POST /api/tasks/:ref/claim does not bump rev or timestamps on identical re-claim.
  const claimFirst = await apiJson(base, 'POST', 'tasks/PID-203/claim', {}, { 'x-gr8r-agent': 'pi:claimer' });
  assert.equal(claimFirst.status, 200);
  const claimSecond = await apiJson(base, 'POST', 'tasks/PID-203/claim', {}, { 'x-gr8r-agent': 'pi:claimer' });
  assert.equal(claimSecond.status, 200);
  assert.equal(claimSecond.json['rev'], claimFirst.json['rev']);
  assert.equal(record(claimSecond.json['task'])['claimedAt'], record(claimFirst.json['task'])['claimedAt']);
  assert.equal(record(claimSecond.json['task'])['updated'], record(claimFirst.json['task'])['updated']);

  const search = await apiJson(base, 'GET', 'search?q=UsageDoc');
  assert.equal(search.status, 200);
  assert.deepEqual(
    rows(search.json['tasks']).map(x => x['key']),
    ['PID-201'],
  );

  const act = await apiJson(base, 'GET', 'activity?project=PID&limit=5');
  assert.equal(act.status, 200);
  assert.equal(rows(act.json['activity']).length, 5);

  assert.equal((await apiJson(base, 'DELETE', `tasks/PID-201/comments/${string(record(cmt.json['comment'])['id'])}`)).status, 200);
  assert.equal((await apiJson(base, 'DELETE', 'tasks/PID-201')).status, 200);
  // Deleting PID-201 cascades out of PID-202 deps.
  assert.deepEqual(record((await apiJson(base, 'GET', 'tasks/PID-202')).json['task'])['deps'], []);
});

await test('search limit applies to every collection after matching', async t => {
  const { base } = await withServer(t);
  const full = createDefaultState();
  const d = full.data;
  for (const i of [1, 2]) {
    const title = `Needle ${String(i)}`;
    const p = createProject(d, { name: title, key: `ND${String(i)}` });
    const task = createTask(d, { project: p.id, title });
    d.members.push({ id: `person${String(i)}`, name: title });
    d.files.push({ id: `file${String(i)}`, name: title, project: p.id });
    d.docs.push({ id: `doc${String(i)}`, title, project: p.id });
    d.comments.push({ id: `comment${String(i)}`, text: title, task: task.id });
  }
  assert.equal((await apiJson(base, 'POST', 'sync', { baseRev: 0, state: full })).status, 200);
  for (const limit of [2, 1]) {
    const matches = (await apiJson(base, 'GET', `search?q=needle&limit=${String(limit)}`)).json;
    const keys = ['tasks', 'people', 'projects', 'docs', 'files', 'comments'];
    assert.deepEqual(
      keys.map(k => rows(matches[k]).length),
      keys.map(() => limit),
    );
  }
});

/** @param {(store:{rev:number},response:{destroyed:boolean})=>void} afterFirstCommit */
async function interruptBatch(afterFirstCommit) {
  const state = createDefaultState();
  createProject(state.data, { key: 'AA', name: 'Alpha' });
  const refs = ['First', 'Second'].map(title => createTask(state.data, { project: 'AA', title }).key);
  let store = { state, rev: 0 };
  const res = { destroyed: false };
  /** @type {{status:number, body: Record<string,unknown>}[]} */
  const responses = [];
  await handleDomainApi({
    req: { method: 'PATCH', headers: {}, socket: { destroyed: false } },
    res,
    url: new URL('http://localhost/api/tasks'),
    readBody: async () => JSON.stringify({ refs, patch: { ifRev: 0, status: 'done' } }),
    getStore: () => store,
    inboxRev: 0,
    changesSince: () => ({ rev: store.rev, reset: true }),
    hasBlob: () => false,
    commitState: (/** @type {WorkspaceState} */ draft) => {
      store = { state: draft, rev: store.rev + 1 };
      if (store.rev === 1) {
        setImmediate(() => afterFirstCommit(store, res));
      }
      return store;
    },
    send: (/** @type {unknown} */ _, /** @type {number} */ status, /** @type {unknown} */ body) => {
      responses.push({ status, body: record(body) });
    },
  });
  assert.deepEqual(
    store.state.data.tasks.filter(task => refs.includes(task.key)).map(task => task.status),
    ['done', 'todo'],
  );
  return responses;
}

await test('a competing write stops a guarded batch and reports its committed prefix', async () => {
  const responses = await interruptBatch(store => {
    store.rev++;
  });
  assert.equal(responses.length, 1);
  const { status, body } = required(responses[0]);
  assert.equal(status, 409);
  assert.equal(body['error'], 'conflict');
  assert.equal(body['rev'], 2);
  assert.equal(body['failedRef'], 'AA-202');
  assert.deepEqual(
    rows(body['results']).map(result => [record(result['task'])['key'], result['rev']]),
    [['AA-201', 1]],
  );
});

await test('a disconnected batch stops before writing the remaining tasks', async () => {
  const responses = await interruptBatch((_, res) => {
    res.destroyed = true;
  });
  assert.deepEqual(responses, []);
});

await test('archived project detail and project-scoped task queries keep summary counts and task list aligned', async t => {
  const { base } = await withServer(t);
  await apiJson(base, 'POST', 'projects', { name: 'Legacy Migration', key: 'LEG' });
  await apiJson(base, 'POST', 'tasks', { project: 'LEG', tasks: [{ title: 'Step 1' }, { title: 'Step 2' }] });
  await apiJson(base, 'PATCH', 'projects/LEG', { archived: true });

  const detail = (await apiJson(base, 'GET', 'projects/LEG')).json;
  assert.equal(record(detail['project'])['archived'], true);
  assert.equal(record(detail['project'])['taskCount'], 2);
  assert.equal(rows(detail['tasks']).length, 2);

  assert.equal(rows((await apiJson(base, 'GET', 'tasks?project=LEG')).json['tasks']).length, 2);
  assert.equal(
    rows((await apiJson(base, 'GET', 'tasks')).json['tasks']).some(task => task['projectKey'] === 'LEG'),
    false,
  );
  assert.equal(rows((await apiJson(base, 'GET', 'tasks?archived=ALL')).json['tasks']).filter(task => task['projectKey'] === 'LEG').length, 2);
});

await test('PATCH /api/workspace merges concurrent browser deltas, returns 409 when uninitialized, and reconciles lite desc edits', async t => {
  const { base, dataFile } = await withServer(t);

  // Uninitialized server rejects PATCH /api/workspace with 409 so client falls back to full /api/sync seed.
  const uninit = await apiJson(base, 'PATCH', 'workspace', { baseRev: 5, patch: { collapsed: true } });
  assert.equal(uninit.status, 409);
  assert.deepEqual(uninit.json, { error: 'uninitialized', rev: 0, state: null });

  const initial = createDefaultState(1700000000000);
  createProject(initial.data, { name: 'Pi Durable', key: 'PID', status: 'active' });
  const t1 = createTask(initial.data, { project: 'PID', title: 'Initial slice', status: 'todo' });
  assert.equal((await apiJson(base, 'POST', 'sync', { baseRev: 0, state: initial })).status, 200);

  // Fast-path PATCH at current baseRev=1 returns merged: false without echoing full state.
  const browser1 = structuredClone(initial);
  browser1.collapsed = true;
  const fastRes = await apiJson(base, 'PATCH', 'workspace', { baseRev: 1, patch: diffWorkspacePatch(initial, browser1) });
  assert.deepEqual(fastRes.json, { rev: 2, merged: false });

  // Agent creates PID-202 while browser at baseRev=2 marks PID-201 done & creates colliding PID-202.
  await apiJson(base, 'POST', 'tasks', { project: 'PID', title: 'Agent concurrent task' });

  const browser2 = structuredClone(browser1);
  required(browser2.data.tasks.find(x => x.id === t1.id)).status = 'done';
  createTask(browser2.data, { project: 'PID', title: 'Browser concurrent task' });

  const mergeRes = (await apiJson(base, 'PATCH', 'workspace', { baseRev: 2, patch: diffWorkspacePatch(browser1, browser2) })).json;
  assert.equal(mergeRes['rev'], 4);
  assert.equal(mergeRes['merged'], true);
  const state4 = checkedWorkspace(mergeRes['state'], storedState(dataFile));
  const pidTasks = state4.data.tasks.filter(x => string(x.key).startsWith('PID-'));
  assert.equal(required(pidTasks.find(x => x.key === 'PID-201')).status, 'done');
  assert.equal(required(pidTasks.find(x => x.key === 'PID-202')).title, 'Agent concurrent task');
  assert.equal(required(pidTasks.find(x => x.key === 'PID-203')).title, 'Browser concurrent task');

  // Browser deleting a commented task via PATCH /api/workspace succeeds cleanly with 200 (cascade already removed comment).
  const browserWithComment = structuredClone(state4);
  addComment(browserWithComment.data, t1.id, 'Note before delete');
  await apiJson(base, 'PATCH', 'workspace', { baseRev: 4, patch: diffWorkspacePatch(state4, browserWithComment) });
  const browserDeleted = structuredClone(browserWithComment);
  deleteTasks(browserDeleted.data, [t1.id]);
  const delHttp = await apiJson(base, 'PATCH', 'workspace', { baseRev: 5, patch: diffWorkspacePatch(browserWithComment, browserDeleted) });
  assert.equal(delHttp.status, 200);
  assert.deepEqual(delHttp.json, { rev: 6, merged: false });

  // Browser description-only edit on ?lite=1 returns incremental deltas (merged: false) with reconciled descMd.
  const curLite = (await apiJson(base, 'GET', 'state?lite=1')).json;
  const liteSnap = checkedWorkspace(curLite['state'], liteState(storedState(dataFile)));
  const descDraft = structuredClone(liteSnap);
  const targetTask = required(descDraft.data.tasks.find(x => x.key === 'PID-202'));
  targetTask.desc = '<p>Updated <b>rich</b> note</p>';
  const descPatchRes = (await apiJson(base, 'PATCH', 'workspace?lite=1', { baseRev: curLite['rev'], patch: diffWorkspacePatch(liteSnap, descDraft) })).json;
  assert.equal(descPatchRes['rev'], 7);
  assert.equal(descPatchRes['merged'], false);
  assert.equal(descPatchRes['state'], undefined);
  const descDeltas = rows(descPatchRes['deltas']);
  assert.equal(descDeltas.length, 1);
  assert.equal(required(rows(record(required(descDeltas[0])['upserts'])['tasks'])[0])['descMd'], 'Updated **rich** note');
});

await test('POST /api/github/pull-requests and HMAC POST /api/webhooks/github link PRs idempotently', async t => {
  const unconfigured = await withServer(t);
  assert.equal((await fetch(`${unconfigured.base}/api/webhooks/github`, { method: 'POST', body: '{}' })).status, 503);

  const secret = 'whsec_test_secret';
  const { base } = await withServer(t, { webhookSecret: secret });

  // Invalid HMAC signature is rejected with 401.
  const badSig = await fetch(`${base}/api/webhooks/github`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-hub-signature-256': `sha256=${'0'.repeat(64)}` },
    body: '{}',
  });
  assert.equal(badSig.status, 401);

  const whBody = JSON.stringify({
    action: 'opened',
    repository: { full_name: 'fitchmultz/pi-durable' },
    pull_request: {
      number: 447,
      title: 'feat(personal): closed-loop PR autofix 🚀 (PID-201)',
      body: 'Closes PID-201',
      html_url: 'https://github.com/fitchmultz/pi-durable/pull/447',
      state: 'open',
      merged: false,
      draft: false,
      updated_at: '2026-11-15T02:00:00Z',
      head: { ref: 'feat/pr-autofix-loop' },
    },
  });
  const sig = `sha256=${createHmac('sha256', secret).update(Buffer.from(whBody, 'utf8')).digest('hex')}`;
  /** @param {string} signature */
  const deliver = signature =>
    fetch(`${base}/api/webhooks/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': 'delivery-1', 'x-hub-signature-256': signature },
      body: whBody,
    });

  const early = await deliver(sig);
  assert.equal(early.status, 503);
  assert.deepEqual(await jsonBody(early), { accepted: false, reason: 'uninitialized', rev: 0 });
  assert.equal((await keyedWrite(base, 'projects', { name: 'Pi Durable', key: 'PID' }, 'project')).json['rev'], 1);
  assert.equal((await jsonBody(await deliver(sig)))['changed'], false);
  assert.equal((await keyedWrite(base, 'tasks', { project: 'PID', title: 'PR Autofix Loop', status: 'progress' }, 'task')).json['rev'], 2);

  const okWh = await deliver(sig);
  assert.equal(okWh.status, 200);
  const whJson = await jsonBody(okWh);
  assert.equal(whJson['changed'], true);
  assert.equal(required(rows(whJson['updated'])[0])['status'], 'review');
  const revAfterOpen = whJson['rev'];
  assert.equal(revAfterOpen, 3);
  assert.equal((await deliver('invalid')).status, 401);

  const duplicate = await jsonBody(await deliver(sig));
  assert.equal(duplicate['duplicate'], true);
  assert.equal(duplicate['changed'], false);
  assert.equal(duplicate['rev'], revAfterOpen);

  // Re-sending identical PR via POST /api/github/pull-requests is idempotent and does not bump rev.
  const repeatRes = (
    await apiJson(base, 'POST', 'github/pull-requests', {
      pullRequests: [
        {
          repo: 'fitchmultz/pi-durable',
          number: 447,
          title: 'feat(personal): closed-loop PR autofix 🚀 (PID-201)',
          body: 'Closes PID-201',
          url: 'https://github.com/fitchmultz/pi-durable/pull/447',
          headRef: 'feat/pr-autofix-loop',
          state: 'open',
          draft: false,
          updatedAt: '2026-11-15T02:00:00Z',
        },
      ],
    })
  ).json;
  assert.equal(repeatRes['changed'], false);
  assert.equal(repeatRes['rev'], revAfterOpen);
});

await test('claim-next, claim, and dependency normalization preserve filters, TTL checks, sessions, assignee clears, and object refs', async t => {
  const { base } = await withServer(t);
  await apiJson(base, 'POST', 'projects', { name: 'Claim Suite', key: 'CLM' });
  const root = record((await apiJson(base, 'POST', 'tasks', { project: 'CLM', title: 'Root task', priority: 'low' })).json['task']);
  const child = record((await apiJson(base, 'POST', 'tasks', { project: 'CLM', title: 'Child task', parent: root['key'], priority: 'urgent' })).json['task']);
  assert.equal(child['parent'], root['id']);

  // claim-next with parent: null claims the root task, not the higher-priority child.
  const nextRoot = await apiJson(base, 'POST', 'tasks/claim-next', { project: 'CLM', parent: null }, { 'x-gr8r-agent': 'pi:root-claimer' });
  assert.equal(nextRoot.status, 200);
  assert.equal(record(nextRoot.json['task'])['key'], root['key']);

  // Non-string project returns 404 instead of dropping or coercing the filter, even if project "42" exists.
  await apiJson(base, 'POST', 'projects', { name: 'Numeric Key', key: '42' });
  await apiJson(base, 'POST', 'tasks', { project: '42', title: 'Task under 42' });
  for (const badProj of [42, { id: '42' }]) {
    const badProject = await apiJson(base, 'POST', 'tasks/claim-next', { project: badProj }, { 'x-gr8r-agent': 'pi:root-claimer' });
    assert.equal(badProject.status, 404, `project=${JSON.stringify(badProj)}`);
  }

  // Invalid TTLs return 400 instead of silently succeeding.
  for (const ttlMs of ['abc', 0, -1000, true, {}]) {
    const badTtl = await apiJson(base, 'POST', 'tasks/claim-next', { project: 'CLM', ttlMs }, { 'x-gr8r-agent': 'pi:root-claimer' });
    assert.equal(badTtl.status, 400, `ttlMs=${JSON.stringify(ttlMs)}`);
  }

  // Reclaiming with omitted sessionId preserves the session without bumping rev; assignee: null clears assignee.
  const childKey = string(child['key']);
  const withSession = await apiJson(base, 'POST', `tasks/${childKey}/claim`, { sessionId: 'sess-keep' }, { 'x-gr8r-agent': 'pi:sess' });
  assert.equal(withSession.status, 200);
  assert.equal(record(withSession.json['task'])['claimedSessionId'], 'sess-keep');
  const reclaim = await apiJson(base, 'POST', `tasks/${childKey}/claim`, {}, { 'x-gr8r-agent': 'pi:sess' });
  assert.equal(reclaim.status, 200);
  assert.equal(reclaim.json['rev'], withSession.json['rev']);
  assert.equal(record(reclaim.json['task'])['claimedSessionId'], 'sess-keep');
  const clearAssignee = await apiJson(base, 'POST', `tasks/${childKey}/claim`, { assignee: null }, { 'x-gr8r-agent': 'pi:sess' });
  assert.equal(clearAssignee.status, 200);
  assert.equal(record(clearAssignee.json['task'])['assignee'], null);

  // Dependency normalization preserves object references on create and patch.
  const depTask = record((await apiJson(base, 'POST', 'tasks', { project: 'CLM', title: 'Dep target' })).json['task']);
  const createdWithObjDep = await apiJson(base, 'POST', 'tasks', {
    project: 'CLM',
    title: 'Obj dep create',
    dep: [{ id: depTask['id'], key: depTask['key'] }],
  });
  assert.equal(createdWithObjDep.status, 201);
  assert.deepEqual(record(createdWithObjDep.json['task'])['depKeys'], [depTask['key']]);
  const patchedTarget = record((await apiJson(base, 'POST', 'tasks', { project: 'CLM', title: 'Obj dep patch' })).json['task']);
  const patchedWithObjDep = await apiJson(base, 'PATCH', `tasks/${string(patchedTarget['key'])}`, { dep: [{ id: depTask['id'] }] });
  assert.equal(patchedWithObjDep.status, 200);
  assert.deepEqual(record(patchedWithObjDep.json['task'])['depKeys'], [depTask['key']]);
});
