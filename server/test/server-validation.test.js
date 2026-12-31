import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { createDefaultState } from '../../src/core/domain/base.js';
import { numeric, parse, record, rows, string } from './json-helpers.js';
import { apiJson, auth, jsonBody, openServer, tempDir, withServer, workspaceData } from './server-harness.js';

await test('domain API rejects malformed inputs, conflicting IDs, bad filters, query ints, and unsafe prototype keys without mutating state', async t => {
  const { base } = await withServer(t);
  assert.equal((await apiJson(base, 'POST', 'projects', { id: 'p_validation', key: 'VALID', name: 'Validation' })).status, 201);
  const task = await apiJson(base, 'POST', 'tasks', { id: 't_validation', project: 'VALID', title: 'Task', needsOwner: true });
  assert.equal(task.status, 201);
  assert.equal((await apiJson(base, 'POST', 'docs', { id: 'doc_validation', project: 'VALID', title: 'Doc' })).status, 201);
  const subtask = await apiJson(base, 'POST', 'tasks/t_validation/subtasks', { title: 'Subtask' });
  assert.equal(subtask.status, 201);
  const subtaskId = string(record(subtask.json['subtask'])['id']);

  const before = (await apiJson(base, 'GET', 'state')).json;
  const unreadBefore = numeric((await apiJson(base, 'GET', 'inbox')).json['unreadCount']);
  assert.ok(unreadBefore > 0);

  const duplicates = [
    { id: 's', title: 'First' },
    { id: 's', title: 'Second' },
  ];

  /** @type {[string, string, Record<string, unknown> | undefined, number][]} */
  const cases = [
    ['POST', 'docs', { project: 'VALID', title: 'Bad pinned', pinned: 'yes' }, 400],
    ['PATCH', 'docs/doc_validation', { pinned: 'yes' }, 400],
    ['PUT', 'docs', { project: 'VALID', title: 'Bad pinned', pinned: 'yes' }, 400],
    ['PATCH', 'projects/p_validation', { archived: 'false' }, 400],
    ['POST', 'projects', { name: 'Bad team', team: 42 }, 400],
    ['PATCH', 'projects/p_validation', { team: 42 }, 400],
    ['POST', 'tasks', { project: 'VALID', title: 'Bad order', order: 'abc' }, 400],
    ['POST', 'tasks', { project: 'VALID', title: 'Bad key', key: 'VALID has spaces' }, 400],
    ['POST', 'tasks', { project: 'VALID', title: 'Bool check', needsOwner: 'false' }, 400],
    ['POST', 'tasks', { project: 'VALID', tasks: [null] }, 400],
    ['POST', 'tasks', { project: 'VALID', tasks: ['bad'] }, 400],
    ['POST', 'tasks', { project: 'VALID', tasks: [[]] }, 400],
    ['POST', 'tasks/t_validation/claim', { force: 'false' }, 400],
    ['POST', 'tasks/t_validation/comments', { text: 'Hi', needsOwner: 'false' }, 400],
    ['POST', 'tasks/t_validation/subtasks', { title: 'Malformed subtask', done: 1 }, 400],
    ['POST', 'tasks/t_validation/subtasks', { id: 'constructor', title: 'Reserved' }, 400],
    ['PATCH', `tasks/t_validation/subtasks/${subtaskId}`, { done: 1 }, 400],
    ['POST', 'tasks', { id: 't_validation', project: 'VALID', title: 'Duplicate' }, 409],
    ['POST', 'docs', { id: 'doc_validation', project: 'VALID', title: 'Duplicate' }, 409],
    ['POST', 'projects', { id: 'p_validation', name: 'Duplicate' }, 409],
    ['POST', 'tasks', { project: 'VALID', title: 'Missing blob', attachments: [{ id: 'f_missing', blobId: 'a'.repeat(64) }] }, 409],
    ['POST', 'tasks', { project: 'VALID', title: 'Duplicate siblings', subtasks: duplicates }, 409],
    ['PATCH', 'tasks/t_validation', { subtasks: duplicates }, 409],
    ['POST', 'tasks/t_validation/subtasks', { id: subtaskId, title: 'Conflict' }, 409],
    ['POST', 'inbox/read-all', { project: 123 }, 400],
    ['POST', 'inbox/read-all', { task: ['VALID-201'] }, 400],
    ['POST', 'inbox/read-all', { type: null }, 400],
    ['GET', 'activity?limit=-1', undefined, 400],
    ['GET', 'activity?offset=1.5', undefined, 400],
    ['GET', 'inbox?limit=0', undefined, 400],
  ];

  for (const [method, route, body, status] of cases) {
    const response = await apiJson(base, method, route, body);
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.json)}`);
  }

  const protoRes = await fetch(`${base}/api/tasks`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: '{"project":"VALID","title":"x","__proto__":{"polluted":true}}',
  });
  assert.equal(protoRes.status, 400);
  assert.equal('polluted' in {}, false);
  assert.equal((await apiJson(base, 'GET', 'inbox')).json['unreadCount'], unreadBefore);
  assert.deepEqual((await apiJson(base, 'GET', 'state')).json, before);

  // Valid decimal order and uppercase uploaded blobId succeed and normalize.
  const upload = await fetch(`${base}/api/blobs`, { method: 'POST', headers: { ...auth, 'content-type': 'text/plain' }, body: 'Attachment contents' });
  assert.equal(upload.status, 201);
  const blobId = string((await jsonBody(upload))['blobId']);
  const attached = await apiJson(base, 'POST', 'tasks', {
    project: 'VALID',
    title: 'With uploaded attachment',
    order: 0.5,
    attachments: [{ id: 'f_uploaded', blobId: blobId.toUpperCase() }],
  });
  assert.equal(attached.status, 201);
  assert.deepEqual(record(attached.json['task'])['attachments'], [{ id: 'f_uploaded', blobId }]);
});

await test('POST /api/sync and PATCH /api/workspace validate schemas strictly and preserve existing state across restart', async () => {
  await using stack = new AsyncDisposableStack();
  const dir = tempDir(stack);
  const dataFile = path.join(dir, 'state.sqlite');
  const first = await openServer(stack, { dataFile, distDir: dir });

  // Unseeded invalid snapshot is rejected.
  assert.equal((await apiJson(first.base, 'POST', 'sync', { baseRev: 0, state: { data: {} } })).status, 400);

  const seed = { data: { tasks: [{ id: 't', title: 'Task', key: 'VAL-1', project: 'p' }], projects: [{ id: 'p', name: 'Validation', key: 'VAL' }] } };
  assert.equal((await apiJson(first.base, 'POST', 'sync', { baseRev: 0, state: seed })).status, 200);
  const before = (await apiJson(first.base, 'GET', 'state')).json;

  for (const baseRev of [-1, 1.5, '1', null]) {
    assert.equal((await apiJson(first.base, 'POST', 'sync', { baseRev, state: seed })).status, 400);
  }

  /** @type {unknown[]} */
  const invalidStates = [
    null,
    [],
    { ...seed, prefs: [] },
    { ...seed, prefs: 'bad' },
    { ...seed, views: [] },
    { ...seed, views: { v1: 'bad' } },
    { ...seed, views: parse('{"__proto__":{}}') },
    { ...seed, collapsed: 'yes' },
    { ...seed, data: { ...seed.data, projects: {} } },
    { ...seed, data: { ...seed.data, files: 'not-an-array' } },
    { ...seed, data: { ...seed.data, tasks: [null] } },
    { ...seed, data: { ...seed.data, tasks: [{ title: 'No id' }] } },
    { ...seed, data: { ...seed.data, tasks: [{ id: '  ', title: 'Blank id' }] } },
    { ...seed, data: { ...seed.data, tasks: [{ id: 't_bad', title: 'Bad container', attachments: {} }] } },
    { ...seed, data: { ...seed.data, members: [{ id: 'm_bad', name: 'Bad last', last: 'yesterday' }] } },
    { ...seed, data: { ...seed.data, labels: [{ id: 123 }] } },
    { ...seed, data: { ...seed.data, projOrder: [42] } },
    {
      ...seed,
      data: {
        ...seed.data,
        tasks: [
          { id: 'dup', title: 'a' },
          { id: 'dup', title: 'b' },
        ],
      },
    },
  ];
  for (const bad of invalidStates) {
    assert.equal((await apiJson(first.base, 'POST', 'sync', { baseRev: before['rev'], state: bad })).status, 400);
  }

  /** @type {Record<string, Record<string, unknown>>} */
  const invalidPatches = {
    'invalid start of week': { prefs: { set: { weekStart: 99 } } },
    'invalid view': { views: { set: { sidebar: { idleOpen: 1 } } } },
    'invalid workspace': { ws: { set: { name: 42 } } },
    'invalid notification preferences': { notifPrefs: { set: { update: 'true' } } },
    'invalid sidebar state': { collapsed: 1 },
    'invalid search': { recentSearches: [null] },
    'invalid task order': { tasks: { updated: { t: { fields: { set: { order: 'abc' } } } } } },
    'deleted task title': { tasks: { updated: { t: { fields: { deleted: ['title'] } } } } },
    'invalid task key': { tasks: { updated: { t: { fields: { set: { key: 'VAL bad key' } } } } } },
    'invalid doc row': { docs: { created: [{ id: 'doc', project: 'p', title: 'Doc', pinned: 'yes' }] } },
    'duplicate incoming IDs': {
      labels: {
        created: [
          { id: 'custom', name: 'One' },
          { id: 'custom', name: 'Two' },
        ],
      },
    },
    'invalid nested subtask': { tasks: { updated: { t: { subtasks: { created: [{ id: 'sub', title: 'Sub', done: 1 }] } } } } },
  };
  for (const [name, patch] of Object.entries(invalidPatches)) {
    const response = await apiJson(first.base, 'PATCH', 'workspace', { patch });
    assert.equal(response.status, 400, `${name}: ${JSON.stringify(response.json)}`);
  }

  assert.deepEqual((await apiJson(first.base, 'GET', 'state')).json, before);
  await first.close();

  const restarted = await openServer(stack, { dataFile, distDir: dir });
  assert.deepEqual((await apiJson(restarted.base, 'GET', 'state')).json, before);
  const validOrder = await apiJson(restarted.base, 'PATCH', 'workspace', { patch: { tasks: { updated: { t: { fields: { set: { order: 0.5 } } } } } } });
  assert.equal(validOrder.status, 200);
});

await test('sparse sync snapshots and invited members remain usable by subsequent mutations', async t => {
  const { base } = await withServer(t);

  // Invited member with last: null is accepted.
  const invited = createDefaultState();
  invited.data.members.push({ id: 'm_inv', name: 'Invited User', status: 'invited', last: null });
  assert.equal((await apiJson(base, 'POST', 'sync', { baseRev: 0, state: invited })).status, 200);
  const afterInvited = (await apiJson(base, 'GET', 'state')).json;
  assert.equal(rows(workspaceData(afterInvited['state'])['members']).find(m => m['id'] === 'm_inv')?.['last'], null);

  // Sparse snapshot with only tasks: [] allows project creation via both REST and PATCH /api/workspace.
  const empty = { data: { tasks: [] } };
  assert.equal((await apiJson(base, 'POST', 'sync', { baseRev: afterInvited['rev'], state: empty })).status, 200);
  const sparseData = workspaceData((await apiJson(base, 'GET', 'state')).json['state']);
  assert.deepEqual(sparseData['tasks'], []);
  assert.equal(sparseData['projects'], undefined);
  assert.equal((await apiJson(base, 'POST', 'projects', { name: 'After empty sync' })).status, 201);

  const curRev = (await apiJson(base, 'GET', 'state')).json['rev'];
  assert.equal((await apiJson(base, 'POST', 'sync', { baseRev: curRev, state: empty })).status, 200);
  assert.equal((await apiJson(base, 'PATCH', 'workspace', { patch: { projOrder: [] } })).status, 200);
  const browserProj = { id: 'p_from_browser', name: 'Created in browser', key: 'BROWSER' };
  assert.equal((await apiJson(base, 'PATCH', 'workspace', { patch: { projects: { created: [browserProj] }, projOrder: [browserProj.id] } })).status, 200);
  assert.deepEqual(workspaceData((await apiJson(base, 'GET', 'state')).json['state'])['projects'], [browserProj]);

  // Sparse snapshot without comments, subtasks, or labels supports comments, subtasks, labels, and recurrence.
  const sparse = {
    data: {
      tasks: [
        { id: 't', title: 'Task', key: 'VAL-1', project: 'p' },
        { id: 't_recurring', title: 'Recurring', key: 'VAL-2', project: 'p', status: 'todo', recur: 'Weekly', due: '2026-12-10' },
      ],
      projects: [{ id: 'p', name: 'Validation', key: 'VAL' }],
    },
  };
  const snapRev = (await apiJson(base, 'GET', 'state')).json['rev'];
  assert.equal((await apiJson(base, 'POST', 'sync', { baseRev: snapRev, state: sparse })).status, 200);

  const taskDetail = await apiJson(base, 'GET', 'tasks/VAL-1');
  assert.equal(taskDetail.status, 200);
  assert.deepEqual(taskDetail.json['comments'], []);
  const comment = { id: 'c_validation', task: 't', text: 'Comment after sparse sync' };
  assert.equal((await apiJson(base, 'PATCH', 'workspace', { patch: { comments: { created: [comment] } } })).status, 200);
  assert.deepEqual(workspaceData((await apiJson(base, 'GET', 'state')).json['state'])['comments'], [comment]);
  assert.equal((await apiJson(base, 'POST', 'tasks/VAL-1/comments', { text: 'REST comment after sparse sync' })).status, 201);

  assert.equal((await apiJson(base, 'PATCH', 'tasks/t/subtasks/unknown', { done: true })).status, 404);
  assert.equal((await apiJson(base, 'POST', 'tasks/t/subtasks', { title: 'First subtask' })).status, 201);

  const labeled = await apiJson(base, 'PATCH', 'tasks/t', { addLabels: ['design'] });
  assert.equal(labeled.status, 200);
  assert.deepEqual(record(labeled.json['task'])['labels'], ['design']);

  const spawned = await apiJson(base, 'PATCH', 'tasks/t_recurring', { status: 'done' });
  assert.equal(spawned.status, 200);
  assert.equal(record(spawned.json['spawned'])['title'], 'Recurring');
});
