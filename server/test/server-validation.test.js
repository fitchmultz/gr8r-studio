import assert from 'node:assert/strict';
import { test } from 'node:test';
import { record, string } from './json-helpers.js';
import { auth, jsonBody, withServer, workspaceData } from './server-harness.js';

/** @param {string} base @param {string} method @param {string} route @param {unknown} [body] */
async function request(base, method, route, body) {
  const response = await fetch(`${base}/api/${route}`, {
    method,
    headers: { ...auth, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, json: await jsonBody(response) };
}

await test('resource writes reject malformed fields and conflicting IDs without changing the snapshot', async t => {
  const { base } = await withServer(t);
  const project = await request(base, 'POST', 'projects', { id: 'p_validation', key: 'VALID', name: 'Validation' });
  assert.equal(project.status, 201);
  const task = await request(base, 'POST', 'tasks', { id: 't_validation', project: 'VALID', title: 'Task' });
  assert.equal(task.status, 201);
  const doc = await request(base, 'POST', 'docs', { id: 'doc_validation', project: 'VALID', title: 'Doc' });
  assert.equal(doc.status, 201);
  const subtask = await request(base, 'POST', 'tasks/t_validation/subtasks', { title: 'Subtask' });
  assert.equal(subtask.status, 201);
  const subtaskId = string(record(subtask.json['subtask'])['id']);
  const before = await request(base, 'GET', 'state');
  const duplicates = [
    { id: 's', title: 'First' },
    { id: 's', title: 'Second' },
  ];

  /** @type {[string, string, Record<string, unknown>, number][]} */
  const cases = [
    ['POST', 'docs', { project: 'VALID', title: 'Bad pinned value', pinned: 'yes' }, 400],
    ['PATCH', 'docs/doc_validation', { pinned: 'yes' }, 400],
    ['PUT', 'docs', { project: 'VALID', title: 'Bad pinned value', pinned: 'yes' }, 400],
    ['PATCH', 'projects/p_validation', { archived: 'false' }, 400],
    ['POST', 'projects', { name: 'Bad team value', team: 42 }, 400],
    ['PATCH', 'projects/p_validation', { team: 42 }, 400],
    ['POST', 'tasks', { project: 'VALID', title: 'Bad order', order: 'abc' }, 400],
    ['POST', 'tasks', { project: 'VALID', title: 'Bad key', key: 'VALID has spaces' }, 400],
    ['POST', 'tasks', { id: 't_validation', project: 'VALID', title: 'Duplicate' }, 409],
    ['POST', 'docs', { id: 'doc_validation', project: 'VALID', title: 'Duplicate' }, 409],
    ['POST', 'projects', { id: 'p_validation', name: 'Duplicate' }, 409],
    ['POST', 'tasks', { project: 'VALID', title: 'Missing blob', attachments: [{ id: 'f_missing', blobId: 'a'.repeat(64) }] }, 409],
    ['POST', 'tasks/t_validation/subtasks', { title: 'Malformed subtask', done: 1 }, 400],
    ['POST', 'tasks', { project: 'VALID', title: 'Duplicate siblings', subtasks: duplicates }, 409],
    ['PATCH', 'tasks/t_validation', { subtasks: duplicates }, 409],
    ['POST', 'tasks/t_validation/subtasks', { id: subtaskId, title: 'Conflict' }, 409],
    ['POST', 'tasks/t_validation/subtasks', { id: 'constructor', title: 'Reserved' }, 400],
    ['PATCH', `tasks/t_validation/subtasks/${subtaskId}`, { done: 1 }, 400],
  ];
  for (const [method, route, body, status] of cases) {
    await t.test(`${method} ${route} ${Object.keys(body).join(', ')}`, async () => {
      const response = await request(base, method, route, body);
      assert.equal(response.status, status, JSON.stringify(response.json));
      assert.deepEqual(await request(base, 'GET', 'state'), before);
    });
  }
  const upload = await fetch(`${base}/api/blobs`, { method: 'POST', headers: { ...auth, 'content-type': 'text/plain' }, body: 'Attachment contents' });
  assert.equal(upload.status, 201);
  const blobId = string((await jsonBody(upload))['blobId']);
  const attached = await request(base, 'POST', 'tasks', {
    project: 'VALID',
    title: 'With uploaded attachment',
    order: 0.5,
    attachments: [{ id: 'f_uploaded', blobId: blobId.toUpperCase() }],
  });
  assert.equal(attached.status, 201);
  assert.deepEqual(record(attached.json['task'])['attachments'], [{ id: 'f_uploaded', blobId }]);
});

await test('workspace patch validates incoming rows and field deltas before applying them', async t => {
  const { base } = await withServer(t);
  const state = {
    data: { tasks: [{ id: 't', title: 'Task', key: 'VAL-1', project: 'p' }], projects: [{ id: 'p', name: 'Validation', key: 'VAL' }] },
  };
  assert.equal((await request(base, 'POST', 'sync', { baseRev: 0, state })).status, 200);
  const before = await request(base, 'GET', 'state');
  const cases = {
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
  for (const [name, patch] of Object.entries(cases)) {
    await t.test(name, async () => {
      const response = await request(base, 'PATCH', 'workspace', { patch });
      assert.equal(response.status, 400, JSON.stringify(response.json));
      assert.deepEqual(await request(base, 'GET', 'state'), before);
    });
  }
  const valid = await request(base, 'PATCH', 'workspace', { patch: { tasks: { updated: { t: { fields: { set: { order: 0.5 } } } } } } });
  assert.equal(valid.status, 200);
  await t.test('comment creation from a browser with no stored comments', async () => {
    const comment = { id: 'c_validation', task: 't', text: 'Comment after sparse sync' };
    const result = await request(base, 'PATCH', 'workspace', { patch: { comments: { created: [comment] } } });
    assert.equal(result.status, 200);
    assert.deepEqual(workspaceData((await request(base, 'GET', 'state')).json['state'])['comments'], [comment]);
  });
});

await test('sparse sync snapshots remain usable by subsequent project and task mutations', async t => {
  const { base } = await withServer(t);
  const empty = { data: { tasks: [] } };
  assert.equal((await request(base, 'POST', 'sync', { baseRev: 0, state: empty })).status, 200);
  const sparseData = workspaceData((await request(base, 'GET', 'state')).json['state']);
  assert.deepEqual(sparseData['tasks'], []);
  assert.equal(sparseData['projects'], undefined);
  await t.test('project creation with no stored project collection', async () => {
    assert.equal((await request(base, 'POST', 'projects', { name: 'After empty sync' })).status, 201);
  });

  const current = await request(base, 'GET', 'state');
  const emptyAgain = await request(base, 'POST', 'sync', { baseRev: current.json['rev'], state: empty });
  assert.equal(emptyAgain.status, 200);
  await t.test('project creation from a browser with no stored project collection', async () => {
    assert.equal((await request(base, 'PATCH', 'workspace', { patch: { projOrder: [] } })).status, 200);
    const project = { id: 'p_from_browser', name: 'Created in browser', key: 'BROWSER' };
    const result = await request(base, 'PATCH', 'workspace', { patch: { projects: { created: [project] }, projOrder: [project.id] } });
    assert.equal(result.status, 200);
    assert.deepEqual(workspaceData((await request(base, 'GET', 'state')).json['state'])['projects'], [project]);
  });

  const state = {
    data: {
      tasks: [
        { id: 't', title: 'Task', key: 'VAL-1', project: 'p' },
        { id: 't_recurring', title: 'Recurring', key: 'VAL-2', project: 'p', status: 'todo', recur: 'Weekly', due: '2026-12-10' },
      ],
      projects: [{ id: 'p', name: 'Validation', key: 'VAL' }],
    },
  };
  const snapshot = await request(base, 'GET', 'state');
  assert.equal((await request(base, 'POST', 'sync', { baseRev: snapshot.json['rev'], state })).status, 200);
  await t.test('an absent subtask returns not found with no stored subtasks', async () => {
    assert.equal((await request(base, 'PATCH', 'tasks/t/subtasks/unknown', { done: true })).status, 404);
  });
  await t.test('subtask creation with no stored subtasks', async () => {
    assert.equal((await request(base, 'POST', 'tasks/t/subtasks', { title: 'First subtask' })).status, 201);
  });
  await t.test('label addition with no stored task labels', async () => {
    const result = await request(base, 'PATCH', 'tasks/t', { addLabels: ['design'] });
    assert.equal(result.status, 200);
    assert.deepEqual(record(result.json['task'])['labels'], ['design']);
  });
  await t.test('recurrence spawns a follow-up with no stored subtasks', async () => {
    const result = await request(base, 'PATCH', 'tasks/t_recurring', { status: 'done' });
    assert.equal(result.status, 200);
    assert.equal(record(result.json['spawned'])['title'], 'Recurring');
  });
});
