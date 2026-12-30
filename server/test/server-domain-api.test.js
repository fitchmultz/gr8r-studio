import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { addComment } from '../../src/core/domain/actions.js';
import { createDefaultState } from '../../src/core/domain/base.js';
import { createProject } from '../../src/core/domain/projects.js';
import { createTask, deleteTasks } from '../../src/core/domain/tasks.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { handleDomainApi } from '../api.js';
import { liteState } from '../sqlite-deltas.js';
import { numeric, record, required, rows, string } from './json-helpers.js';
import { auth, checkedWorkspace, jsonBody, keyedWrite, sqliteDir, storedState, withServer } from './server-harness.js';

/** @typedef {import('../../types/fork-domain.js').WorkspaceState} WorkspaceState */

await test('domain API applies atomic project, task, subtask, comment, search, and activity operations', async t => {
  const { base } = await withServer(t);
  /** @param {string} method @param {string} p @param {unknown} [body] */
  const call = async (method, p, body) => {
    const r = await fetch(base + p, {
      method,
      headers: { ...auth, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, json: await jsonBody(r) };
  };

  const ws0 = await call('GET', '/api/workspace');
  assert.equal(ws0.status, 200);
  assert.equal(ws0.json['rev'], 0);
  assert.equal(ws0.json['initialized'], false);
  // Reading /api/workspace does not mutate an uninitialized server.
  assert.deepEqual(await jsonBody(await fetch(base + '/api/state', { headers: auth })), { rev: 0, state: null });

  const createdProj = await call('POST', '/api/projects', { name: 'Pi Durable', key: 'PID', status: 'active' });
  assert.equal(createdProj.status, 201);
  assert.equal(createdProj.json['rev'], 1);
  assert.equal(record(createdProj.json['project'])['key'], 'PID');
  // A project created without a target date keeps none instead of an invented deadline.
  assert.equal(record(createdProj.json['project'])['due'], null);

  const batch = await call('POST', '/api/tasks', {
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
  const stale = await call('PATCH', '/api/tasks/PID-201', { ifRev: 1, status: 'done' });
  assert.equal(stale.status, 409);

  // Subtasks, comments, and task patches advance revision atomically.
  const sub = await call('POST', '/api/tasks/PID-201/subtasks', { title: 'Add projection', note: 'Include child runs' });
  assert.equal(sub.status, 201);
  const sid = string(record(sub.json['subtask'])['id']);

  const doneSub = await call('PATCH', `/api/tasks/PID-201/subtasks/${sid}`, { done: true });
  assert.equal(doneSub.status, 200);
  assert.equal(record(doneSub.json['task'])['subtaskDoneCount'], 1);

  const cmt = await call('POST', '/api/tasks/PID-201/comments', { text: 'PR #42 merged and verified live' });
  assert.equal(cmt.status, 201);

  const detail = await call('GET', '/api/tasks/pid-201');
  assert.equal(detail.status, 200);
  assert.equal(record(detail.json['task'])['descMarkdown'], '#### Goal\n\nShip **UsageDoc**.');
  assert.equal(rows(detail.json['comments']).length, 1);
  assert.ok(rows(detail.json['activity']).length >= 3);

  const promoted = await call('POST', `/api/tasks/PID-201/subtasks/${sid}/promote`, {});
  assert.equal(promoted.status, 201);
  assert.equal(record(promoted.json['task'])['key'], 'PID-203');
  assert.equal(record(promoted.json['parentTask'])['subtaskCount'], 0);

  // Atomic PATCH /tasks/:ref with comment bumps rev once, records a completion receipt without routine agent inbox noise, and validates empty comments.
  const badComment = await call('PATCH', '/api/tasks/PID-202', { status: 'done', comment: '   ' });
  assert.equal(badComment.status, 400);
  assert.equal(badComment.json['error'], 'Comment text cannot be empty');

  const revBeforePatch = (await call('GET', '/api/tasks/PID-202')).json['rev'];
  const atomicDone = await fetch(base + '/api/tasks/PID-202', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:atomic-worker' },
    body: JSON.stringify({ status: 'done', comment: 'Merged PR #77 and verified' }),
  });
  assert.equal(atomicDone.status, 200);
  const atomicJson = await jsonBody(atomicDone);
  assert.equal(atomicJson['rev'], numeric(revBeforePatch) + 1);
  const atomicTask = record(atomicJson['task']);
  const atomicReceipt = record(atomicTask['receipt']);
  assert.equal(atomicTask['status'], 'done');
  assert.equal(atomicTask['commentCount'], 1);
  assert.equal(atomicReceipt['summary'], 'Merged PR #77 and verified');
  assert.equal(atomicReceipt['agent'], 'pi:atomic-worker');
  assert.equal(record(atomicJson['comment'])['text'], 'Merged PR #77 and verified');
  const pid202Inbox = await call('GET', `/api/inbox?task=PID-202`);
  assert.equal(rows(pid202Inbox.json['notifications']).length, 0);

  // needsOwner + comment in one PATCH emits a single blocker notification with the comment snippet.
  const atomicBlocker = await fetch(base + '/api/tasks/PID-203', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:atomic-worker' },
    body: JSON.stringify({ status: 'progress', needsOwner: true, comment: 'Need API key rotation sign-off' }),
  });
  assert.equal(atomicBlocker.status, 200);
  const pid203Inbox = await call('GET', '/api/inbox?task=PID-203');
  const blockers = rows(pid203Inbox.json['notifications']);
  assert.equal(blockers.length, 1);
  const blocker = required(blockers[0]);
  assert.equal(blocker['type'], 'blocker');
  assert.equal(blocker['snippet'], 'Need API key rotation sign-off');

  const wsForMember = await call('GET', '/api/workspace');
  await call('PATCH', '/api/workspace', {
    baseRev: wsForMember.json['rev'],
    patch: {
      members: {
        created: [{ id: 'm2', name: 'Alex Teammate', email: 'alex@example.com', role: 'Member', team: '', title: '', c: '#38A169', status: 'active' }],
        updated: {},
        deleted: [],
      },
    },
  });

  // Assigning owner + plain comment in one PATCH preserves both the assign notification and the comment notification.
  await call('POST', '/api/tasks', { project: 'PID', title: 'Assign plus comment slice', assignee: null });
  const assignComment = await fetch(base + '/api/tasks/PID-204', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ by: 'm2', assignee: 'me', comment: 'Please review the handoff diff' }),
  });
  assert.equal(assignComment.status, 200);
  const pid204Inbox = await call('GET', '/api/inbox?task=PID-204');
  assert.deepEqual(
    rows(pid204Inbox.json['notifications']).map(n => [n['type'], n['snippet']]),
    [
      ['comment', 'Please review the handoff diff'],
      ['assign', ''],
    ],
  );

  // POST /api/tasks accepts `dep` / `addDeps` (array or CSV string) just like PATCH /api/tasks/:ref.
  const depCreate = await call('POST', '/api/tasks', { project: 'PID', title: 'REST dep alias create', dep: 'PID-204' });
  assert.equal(depCreate.status, 201);
  assert.deepEqual(record(depCreate.json['task'])['depKeys'], ['PID-204']);

  // When a status+comment PATCH's comment will NOT push its own notification (e.g. push_mention === false on an @owner comment,
  // or non-agent member commenting on a task not assigned to owner), the status update notification is preserved with the comment snippet.
  await call('PATCH', '/api/workspace', {
    baseRev: depCreate.json['rev'],
    patch: { notifPrefs: { set: { push_mention: false }, deleted: [] } },
  });
  const mentionMutedDone = await fetch(base + `/api/tasks/${string(record(depCreate.json['task'])['key'])}`, {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ by: 'm2', status: 'done', comment: '@Mitch finished and verified' }),
  });
  assert.equal(mentionMutedDone.status, 200);
  const mutedInbox = await call('GET', `/api/inbox?task=${string(record(depCreate.json['task'])['key'])}`);
  assert.deepEqual(
    rows(mutedInbox.json['notifications']).map(n => [n['type'], n['text'], n['snippet']]),
    [['update', 'completed', '@Mitch finished and verified']],
  );
  const latestWs = await call('GET', '/api/workspace');
  await call('PATCH', '/api/workspace', {
    baseRev: latestWs.json['rev'],
    patch: {
      notifPrefs: { set: { push_mention: true }, deleted: [] },
    },
  });

  const nonAgentOther = await call('POST', '/api/tasks', { project: 'PID', title: 'Other member task', assignee: 'm2' });
  const otherDone = await call('PATCH', `/api/tasks/${string(record(nonAgentOther.json['task'])['key'])}`, {
    by: 'm2',
    status: 'done',
    comment: 'All green from teammate',
  });
  assert.equal(otherDone.status, 200);
  const otherInbox = await call('GET', `/api/inbox?task=${string(record(nonAgentOther.json['task'])['key'])}`);
  assert.deepEqual(
    rows(otherInbox.json['notifications']).map(n => [n['type'], n['text'], n['snippet']]),
    [['update', 'completed', 'All green from teammate']],
  );

  // Idempotent POST /api/tasks/:ref/claim does not bump rev on identical re-claim.
  const claimFirst = await fetch(base + '/api/tasks/PID-203/claim', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:claimer' },
    body: JSON.stringify({}),
  });
  assert.equal(claimFirst.status, 200);
  const claimFirstJson = await jsonBody(claimFirst);
  const claimSecond = await fetch(base + '/api/tasks/PID-203/claim', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:claimer' },
    body: JSON.stringify({}),
  });
  assert.equal(claimSecond.status, 200);
  const claimSecondJson = await jsonBody(claimSecond);
  assert.equal(claimSecondJson['rev'], claimFirstJson['rev']);
  assert.equal(record(claimSecondJson['task'])['claimedAt'], record(claimFirstJson['task'])['claimedAt']);
  assert.equal(record(claimSecondJson['task'])['updated'], record(claimFirstJson['task'])['updated']);

  const search = await call('GET', '/api/search?q=UsageDoc');
  assert.equal(search.status, 200);
  assert.deepEqual(
    rows(search.json['tasks']).map(x => x['key']),
    ['PID-201'],
  );

  const act = await call('GET', '/api/activity?project=PID&limit=5');
  assert.equal(act.status, 200);
  assert.equal(rows(act.json['activity']).length, 5);

  assert.equal((await call('DELETE', `/api/tasks/PID-201/comments/${string(record(cmt.json['comment'])['id'])}`)).status, 200);
  assert.equal((await call('DELETE', '/api/tasks/PID-201')).status, 200);
  // Deleting PID-201 cascades out of PID-202 deps.
  const t202 = await call('GET', '/api/tasks/PID-202');
  assert.deepEqual(record(t202.json['task'])['deps'], []);
});

/** @param {string} base @param {string} route @param {unknown} body @param {string} key @param {string} [method] @param {Record<string, string>} [headers] */

await test('a failed disk write on a domain API mutation leaves in-memory state unchanged', async t => {
  const { base, dataFile } = await withServer(t);
  /** @param {string} p @param {unknown} body */
  const post = (p, body) =>
    fetch(base + p, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  assert.equal((await post('/api/projects', { name: 'Pi Durable', key: 'PID' })).status, 201);
  const db = new DatabaseSync(dataFile);
  try {
    db.exec("CREATE TRIGGER fail_domain BEFORE INSERT ON rev_log BEGIN SELECT RAISE(ABORT,'disk write failed'); END");
    assert.equal((await post('/api/tasks', { project: 'PID', title: 'Should roll back' })).status, 500);
    const list = await jsonBody(await fetch(base + '/api/tasks?project=PID', { headers: auth }));
    assert.equal(list['rev'], 1);
    assert.equal(rows(list['tasks']).length, 0);
    db.exec('DROP TRIGGER fail_domain');
  } finally {
    db.close();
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
  await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Legacy Migration', key: 'LEG' }),
  });
  await fetch(base + '/api/tasks', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'LEG', tasks: [{ title: 'Step 1' }, { title: 'Step 2' }] }),
  });
  await fetch(base + '/api/projects/LEG', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ archived: true }),
  });

  const detail = await jsonBody(await fetch(base + '/api/projects/LEG', { headers: auth }));
  assert.equal(record(detail['project'])['archived'], true);
  assert.equal(record(detail['project'])['taskCount'], 2);
  assert.equal(rows(detail['tasks']).length, 2);

  const scoped = await jsonBody(await fetch(base + '/api/tasks?project=LEG', { headers: auth }));
  assert.equal(rows(scoped['tasks']).length, 2);

  const globalDefault = await jsonBody(await fetch(base + '/api/tasks', { headers: auth }));
  assert.equal(
    rows(globalDefault['tasks']).some(task => task['projectKey'] === 'LEG'),
    false,
  );

  const globalAll = await jsonBody(await fetch(base + '/api/tasks?archived=ALL', { headers: auth }));
  assert.equal(rows(globalAll['tasks']).filter(task => task['projectKey'] === 'LEG').length, 2);
});

/** @param {number} port @param {string} pathname @param {http.OutgoingHttpHeaders} [headers] */

await test('PATCH /api/workspace merges concurrent browser deltas with domain API writes and returns 409 when uninitialized', async t => {
  const { base, dataFile } = await withServer(t);

  // Uninitialized server rejects PATCH /api/workspace with 409 so client falls back to full /api/sync seed.
  const uninit = await fetch(base + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 5, patch: { collapsed: true } }),
  });
  assert.equal(uninit.status, 409);
  assert.deepEqual(await jsonBody(uninit), { error: 'uninitialized', rev: 0, state: null });

  // Seed initial state at rev 0 -> rev 1.
  const initial = createDefaultState(1700000000000);
  createProject(initial.data, { name: 'Pi Durable', key: 'PID', status: 'active' });
  const t1 = createTask(initial.data, { project: 'PID', title: 'Initial slice', status: 'todo' });
  const seedRes = await fetch(base + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 0, state: initial }),
  });
  assert.equal(seedRes.status, 200);

  // Fast-path PATCH at current baseRev=1 returns merged: false without echoing full state.
  const browser1 = structuredClone(initial);
  browser1.collapsed = true;
  const fastRes = await jsonBody(
    await fetch(base + '/api/workspace', {
      method: 'PATCH',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRev: 1, patch: diffWorkspacePatch(initial, browser1) }),
    }),
  );
  assert.deepEqual(fastRes, { rev: 2, merged: false });

  // Agent creates PID-202 via POST /api/tasks (advancing rev 2 -> 3) while browser at baseRev=2 marks PID-201 done & creates colliding PID-202.
  await fetch(base + '/api/tasks', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'PID', title: 'Agent concurrent task' }),
  });

  const browser2 = structuredClone(browser1);
  required(browser2.data.tasks.find(x => x.id === t1.id)).status = 'done';
  createTask(browser2.data, { project: 'PID', title: 'Browser concurrent task' });

  const mergeRes = await jsonBody(
    await fetch(base + '/api/workspace', {
      method: 'PATCH',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRev: 2, patch: diffWorkspacePatch(browser1, browser2) }),
    }),
  );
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
  await fetch(base + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 4, patch: diffWorkspacePatch(state4, browserWithComment) }),
  });
  const browserDeleted = structuredClone(browserWithComment);
  deleteTasks(browserDeleted.data, [t1.id]);
  const delHttp = await fetch(base + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 5, patch: diffWorkspacePatch(browserWithComment, browserDeleted) }),
  });
  assert.equal(delHttp.status, 200);
  assert.deepEqual(await jsonBody(delHttp), { rev: 6, merged: false });

  // Browser description-only edit on ?lite=1 returns incremental deltas (merged: false) with reconciled descMd.
  const liteSrv = await withServer(t, { dataFile: path.join(sqliteDir(t), 'state.sqlite') });
  const liteSeed = createDefaultState();
  const liteProj = createProject(liteSeed.data, { name: 'Lite Desc', key: 'LTD' });
  createTask(liteSeed.data, { project: liteProj.id, title: 'Incremental desc' });
  await fetch(liteSrv.base + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 0, state: liteSeed }),
  });
  const curLite = await jsonBody(await fetch(liteSrv.base + '/api/state?lite=1', { headers: auth }));
  assert.deepEqual(curLite['state'], liteState(liteSeed));
  const descDraft = structuredClone(curLite['state']);
  const targetTask = required(descDraft.data.tasks[0]);
  targetTask.desc = '<p>Updated <b>rich</b> note</p>';
  const descPatchRes = await jsonBody(
    await fetch(liteSrv.base + '/api/workspace?lite=1', {
      method: 'PATCH',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRev: curLite['rev'], patch: diffWorkspacePatch(curLite['state'], descDraft) }),
    }),
  );
  assert.equal(descPatchRes['rev'], 2);
  assert.equal(descPatchRes['merged'], false);
  assert.equal(descPatchRes['state'], undefined);
  const descDeltas = rows(descPatchRes['deltas']);
  assert.equal(descDeltas.length, 1);
  assert.equal(required(rows(record(required(descDeltas[0])['upserts'])['tasks'])[0])['descMd'], 'Updated **rich** note');
});

await test('POST /api/github/pull-requests and HMAC POST /api/webhooks/github link PRs idempotently', async t => {
  const unconfigured = await withServer(t);
  const res503 = await fetch(unconfigured.base + '/api/webhooks/github', { method: 'POST', body: '{}' });
  assert.equal(res503.status, 503);

  const secret = 'whsec_test_secret';
  const { base } = await withServer(t, { webhookSecret: secret });

  // Invalid HMAC signature is rejected with 401.
  const badSig = await fetch(base + '/api/webhooks/github', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
    body: '{}',
  });
  assert.equal(badSig.status, 401);

  // Valid signed webhook with Unicode payload links PID-201 and moves progress -> review.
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
  const sig = 'sha256=' + createHmac('sha256', secret).update(Buffer.from(whBody, 'utf8')).digest('hex');
  /** @param {string} signature */
  const deliver = signature =>
    fetch(base + '/api/webhooks/github', {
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
  const repeatRes = await jsonBody(
    await fetch(base + '/api/github/pull-requests', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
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
      }),
    }),
  );
  assert.equal(repeatRes['changed'], false);
  assert.equal(repeatRes['rev'], revAfterOpen);
});

await test('claim-next, claim, and dependency normalization preserve filters, TTL checks, sessions, assignee clears, and object refs', async t => {
  const { base } = await withServer(t);
  /** @param {string} method @param {string} route @param {unknown} [body] @param {Record<string, string>} [extraHeaders] */
  const req = async (method, route, body, extraHeaders = {}) => {
    const r = await fetch(base + '/api' + route, {
      method,
      headers: { ...auth, 'content-type': 'application/json', ...extraHeaders },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await jsonBody(r) };
  };
  await req('POST', '/projects', { name: 'Claim Suite', key: 'CLM' });
  const root = record((await req('POST', '/tasks', { project: 'CLM', title: 'Root task', priority: 'low' })).json['task']);
  const child = record((await req('POST', '/tasks', { project: 'CLM', title: 'Child task', parent: root['key'], priority: 'urgent' })).json['task']);
  assert.equal(child['parent'], root['id']);

  // claim-next with parent: null claims the root task, not the higher-priority child.
  const nextRoot = await req('POST', '/tasks/claim-next', { project: 'CLM', parent: null }, { 'x-gr8r-agent': 'pi:root-claimer' });
  assert.equal(nextRoot.status, 200);
  assert.equal(record(nextRoot.json['task'])['key'], root['key']);

  // Non-string project returns 404 instead of dropping or coercing the filter, even if project "42" exists.
  await req('POST', '/projects', { name: 'Numeric Key', key: '42' });
  await req('POST', '/tasks', { project: '42', title: 'Task under 42' });
  for (const badProj of [42, { id: '42' }]) {
    const badProject = await req('POST', '/tasks/claim-next', { project: badProj }, { 'x-gr8r-agent': 'pi:root-claimer' });
    assert.equal(badProject.status, 404, `project=${JSON.stringify(badProj)}`);
  }

  // Invalid TTLs return 400 instead of silently succeeding.
  for (const ttlMs of ['abc', 0, -1000, true, {}]) {
    const badTtl = await req('POST', '/tasks/claim-next', { project: 'CLM', ttlMs }, { 'x-gr8r-agent': 'pi:root-claimer' });
    assert.equal(badTtl.status, 400, `ttlMs=${JSON.stringify(ttlMs)}`);
  }

  // Reclaiming with omitted sessionId preserves the session without bumping rev; assignee: null clears assignee.
  const withSession = await req('POST', `/tasks/${string(child['key'])}/claim`, { sessionId: 'sess-keep' }, { 'x-gr8r-agent': 'pi:sess' });
  assert.equal(withSession.status, 200);
  assert.equal(record(withSession.json['task'])['claimedSessionId'], 'sess-keep');
  const reclaim = await req('POST', `/tasks/${string(child['key'])}/claim`, {}, { 'x-gr8r-agent': 'pi:sess' });
  assert.equal(reclaim.status, 200);
  assert.equal(reclaim.json['rev'], withSession.json['rev']);
  assert.equal(record(reclaim.json['task'])['claimedSessionId'], 'sess-keep');
  const clearAssignee = await req('POST', `/tasks/${string(child['key'])}/claim`, { assignee: null }, { 'x-gr8r-agent': 'pi:sess' });
  assert.equal(clearAssignee.status, 200);
  assert.equal(record(clearAssignee.json['task'])['assignee'], null);

  // Dependency normalization preserves object references on create and patch.
  const depTask = record((await req('POST', '/tasks', { project: 'CLM', title: 'Dep target' })).json['task']);
  const createdWithObjDep = await req('POST', '/tasks', {
    project: 'CLM',
    title: 'Obj dep create',
    dep: [{ id: depTask['id'], key: depTask['key'] }],
  });
  assert.equal(createdWithObjDep.status, 201);
  assert.deepEqual(record(createdWithObjDep.json['task'])['depKeys'], [depTask['key']]);
  const patchedTarget = record((await req('POST', '/tasks', { project: 'CLM', title: 'Obj dep patch' })).json['task']);
  const patchedWithObjDep = await req('PATCH', `/tasks/${string(patchedTarget['key'])}`, { dep: [{ id: depTask['id'] }] });
  assert.equal(patchedWithObjDep.status, 200);
  assert.deepEqual(record(patchedWithObjDep.json['task'])['depKeys'], [depTask['key']]);
});

await test('batch POST /api/tasks rejects non-object elements with 400', async t => {
  const { base } = await withServer(t);
  await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Batch', key: 'BAT' }),
  });
  for (const item of [null, 'bad', 42, []]) {
    const res = await fetch(base + '/api/tasks', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'BAT', tasks: [item] }),
    });
    assert.equal(res.status, 400);
  }
});

await test('domain API rejects string booleans, non-string read-all filters, bad query ints, and unsafe prototype keys with 400', async t => {
  const { base } = await withServer(t);
  /** @param {string} method @param {string} p @param {string | Record<string, unknown>} [body] */
  const req = (method, p, body) =>
    fetch(base + p, {
      method,
      headers: { ...auth, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    });
  assert.equal((await req('POST', '/api/projects', { key: 'VAL', name: 'Validation' })).status, 201);
  assert.equal((await req('POST', '/api/tasks', { project: 'VAL', title: 'Bool check', needsOwner: 'false' })).status, 400);
  const created = await jsonBody(await req('POST', '/api/tasks', { project: 'VAL', title: 'Valid task', needsOwner: true }));
  const key = string(record(created['task'])['key']);
  assert.equal((await req('POST', `/api/tasks/${key}/claim`, { force: 'false' })).status, 400);
  assert.equal((await req('POST', `/api/tasks/${key}/comments`, { text: 'Hi', needsOwner: 'false' })).status, 400);
  // POST /api/inbox/read-all must reject non-string filter values instead of marking all notifications read.
  const inboxBefore = await jsonBody(await req('GET', '/api/inbox'));
  const unreadBefore = numeric(inboxBefore['unreadCount']);
  assert.ok(unreadBefore > 0);
  for (const badFilter of [{ project: 123 }, { task: ['VAL-201'] }, { type: null }]) {
    assert.equal((await req('POST', '/api/inbox/read-all', badFilter)).status, 400);
  }
  const inboxAfter = await jsonBody(await req('GET', '/api/inbox'));
  assert.equal(inboxAfter['unreadCount'], unreadBefore);
  // Invalid query integers and unsafe JSON keys are rejected with 400.
  assert.equal((await req('GET', '/api/activity?limit=-1')).status, 400);
  assert.equal((await req('GET', '/api/activity?offset=1.5')).status, 400);
  assert.equal((await req('GET', '/api/inbox?limit=0')).status, 400);
  assert.equal((await req('POST', '/api/tasks', '{"project":"VAL","title":"x","__proto__":{"polluted":true}}')).status, 400);
  assert.equal('polluted' in {}, false);
});
