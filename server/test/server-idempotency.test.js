import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { setImmediate } from 'node:timers';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { SqliteWorkspaceStore } from '../store-sqlite.js';
import { numeric, parse, record, required, rows, string } from './json-helpers.js';
import { apiJson, auth, jsonBody, keyedWrite, openDb, openServer, openStore, storedState, withServer } from './server-harness.js';

const newTask = { project: 'PID', title: 'Persist once' };

/** @param {string} base @param {string} key @param {unknown} body */
function replayTask(base, key, body) {
  return keyedWrite(base, 'idempotency/replay', { method: 'POST', path: '/api/tasks', body: JSON.stringify(body) }, key);
}

/**
 * Release both request bodies in the same turn, in order, before either handler can commit.
 * @param {http.Server} server
 * @param {() => ReturnType<typeof keyedWrite>} first
 * @param {() => ReturnType<typeof keyedWrite>} second
 */
async function concurrentWrites(server, first, second) {
  const arrived = once(server, 'request');
  server.once('request', req => {
    req.pause();
    server.once('request', next => {
      next.pause();
      setImmediate(() => {
        req.resume();
        next.resume();
      });
    });
  });
  const pending = first();
  await arrived;
  return Promise.all([pending, second()]);
}

/** @param {AsyncDisposableStack} stack */
async function openProject(stack) {
  const server = await openServer(stack);
  assert.equal((await keyedWrite(server.base, 'projects', { name: 'Pi Durable', key: 'PID' }, 'project')).status, 201);
  return server;
}

await test('Idempotency-Key replays a task across restart without another write or revision', async () => {
  await using stack = new AsyncDisposableStack();
  const server = await openProject(stack);
  const first = await keyedWrite(server.base, 'tasks', newTask, 'new-task');
  assert.equal(first.status, 201);
  assert.equal(first.replay, null);
  assert.equal(first.json['rev'], 2);
  const replay = { ...first, replay: 'true' };
  assert.deepEqual(await keyedWrite(server.base, 'tasks', newTask, 'new-task'), replay);
  await server.close();

  const reopened = await openServer(stack, { dataFile: server.dataFile, distDir: server.tmp });
  assert.deepEqual(await keyedWrite(reopened.base, 'tasks', newTask, 'new-task'), replay);
  const list = (await apiJson(reopened.base, 'GET', 'tasks?project=PID')).json;
  assert.equal(list['rev'], 2);
  assert.deepEqual(
    rows(list['tasks']).map(task => task['id']),
    [record(first.json['task'])['id']],
  );
});

await test('Idempotency-Key rejects mismatched bodies, paths, methods, queries, actor headers, and invalid keys', async t => {
  const { base } = await withServer(t);
  assert.equal((await keyedWrite(base, 'projects', { name: 'Pi Durable', key: 'PID' }, 'project')).status, 201);

  // Invalid keys are rejected with 400 before executing.
  for (const key of ['   ', 'two words', 'a\tb', 'x'.repeat(201)]) {
    const response = await keyedWrite(base, 'tasks', newTask, key);
    assert.equal(response.status, 400);
    assert.deepEqual(response.json, { error: 'Invalid Idempotency-Key header' });
  }
  assert.equal((await apiJson(base, 'GET', 'status')).json['rev'], 1);

  // Mismatched body, path, and method conflict with 409.
  assert.equal((await keyedWrite(base, 'tasks', newTask, 'create')).status, 201);
  for (const attempt of [
    await keyedWrite(base, 'tasks', { ...newTask, title: 'Different' }, 'create'),
    await keyedWrite(base, 'inbox', newTask, 'create'),
    await keyedWrite(base, 'tasks', newTask, 'create', 'PATCH'),
  ]) {
    assert.equal(attempt.status, 409);
    assert.deepEqual(attempt.json, { error: 'Idempotency-Key already used with a different request' });
  }
  assert.equal((await apiJson(base, 'GET', 'status')).json['rev'], 2);

  // Claims bind to normalized agent and session headers.
  /** @param {string} agent @param {string} session */
  const claim = (agent, session) => keyedWrite(base, 'tasks/PID-201/claim', {}, 'claim', 'POST', { 'x-gr8r-agent': agent, 'x-gr8r-session': session });
  const firstClaim = await claim('pi:Alice', 'session-1');
  assert.equal(firstClaim.status, 200);
  assert.deepEqual(await claim('pi%3AAlice', 'session-1'), { ...firstClaim, replay: 'true' });
  for (const attempt of [await claim('pi:Bob', 'session-1'), await claim('pi:Alice', 'session-2')]) {
    assert.equal(attempt.status, 409);
    assert.deepEqual(attempt.json, { error: 'Idempotency-Key already used with a different request' });
  }

  // Project query string is part of request scope when deleting same-slug docs.
  for (const project of ['AA', 'BB']) {
    assert.equal((await keyedWrite(base, 'projects', { key: project, name: project }, `proj-${project}`)).status, 201);
    assert.equal((await keyedWrite(base, 'docs', { project, title: 'Same' }, `doc-${project}`)).status, 201);
  }
  assert.equal((await keyedWrite(base, 'docs/same?project=AA', {}, 'delete-doc', 'DELETE')).status, 200);
  assert.equal((await keyedWrite(base, 'docs/same?project=BB', {}, 'delete-doc', 'DELETE')).status, 409);
  assert.equal((await fetch(`${base}/api/docs/same?project=BB`, { headers: auth })).status, 200);
});

await test('Idempotency-Key deduplicates concurrent comments, records unchanged claims, and rejects conflicting concurrent bodies', async t => {
  await using stack = new AsyncDisposableStack();
  const { base, server } = await openProject(stack);
  await keyedWrite(base, 'tasks', newTask, 'new-task');

  const comment = () => keyedWrite(base, 'tasks/PID-201/comments', { text: 'Once' }, 'comment');
  const [a, b] = await concurrentWrites(server, comment, comment);
  assert.equal(a.status, 201);
  assert.equal(a.replay, null);
  assert.deepEqual(b, { ...a, replay: 'true' });

  const claim = { agent: 'pi:claimer' };
  const route = 'tasks/PID-201/claim';
  const first = await keyedWrite(base, route, claim, 'first');
  assert.equal(first.status, 200);
  assert.equal(first.json['rev'], 4);

  const saves = t.mock.method(SqliteWorkspaceStore.prototype, 'saveIdempotency');
  const repeat = () => keyedWrite(base, route, claim, 'same');
  const [unchanged, replay] = await concurrentWrites(server, repeat, repeat);
  assert.equal(saves.mock.callCount(), 1);
  assert.equal(unchanged.status, 200);
  assert.equal(unchanged.json['rev'], first.json['rev']);
  assert.equal(unchanged.replay, null);
  assert.deepEqual(replay, { ...unchanged, replay: 'true' });

  const commit = t.mock.method(SqliteWorkspaceStore.prototype, 'commit');
  const [winner, conflict] = await concurrentWrites(
    server,
    () => keyedWrite(base, 'tasks', { ...newTask, title: 'Concurrent winner' }, 'race'),
    () => keyedWrite(base, 'tasks', { ...newTask, title: 'Concurrent different' }, 'race'),
  );
  assert.equal(winner.status, 201);
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json, { error: 'Idempotency-Key already used with a different request' });
  assert.equal(commit.mock.callCount(), 1);

  const task = (await apiJson(base, 'GET', 'tasks/PID-201')).json;
  assert.equal(task['rev'], 5);
  assert.equal(rows(task['comments']).length, 1);
});

await test('replay-only waits for in-flight commits and streaming bodies, rejects conflicts, and returns 404 on misses', { timeout: 5000 }, async () => {
  await using stack = new AsyncDisposableStack();
  const { base, server } = await openProject(stack);

  // Misses never execute a mutation or create a receipt.
  const miss = await fetch(`${base}/api/idempotency/replay`, {
    method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'missing' },
    body: JSON.stringify({ method: 'POST', path: '/api/tasks', body: JSON.stringify(newTask) }),
  });
  assert.equal(miss.status, 404);
  assert.equal(miss.headers.get('x-gr8r-idempotency'), '1');
  assert.deepEqual(await jsonBody(miss), { error: 'Idempotency-Key receipt not found', code: 'idempotency_miss' });
  assert.equal((await apiJson(base, 'GET', 'status')).json['rev'], 1);

  // Concurrent replay-only waits for the original commit and rejects conflicting probes.
  const [first, probe] = await concurrentWrites(
    server,
    () => keyedWrite(base, 'tasks', newTask, 'missing'),
    () => replayTask(base, 'missing', newTask),
  );
  assert.equal(first.status, 201);
  assert.equal(first.replay, null);
  assert.deepEqual(probe, { ...first, replay: 'true' });
  const conflict = await replayTask(base, 'missing', {});
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json, { error: 'Idempotency-Key already used with a different request' });

  // Replay-only also waits while the original request body is still streaming.
  const streamTask = { project: 'PID', title: 'Streaming once' };
  const body = JSON.stringify(streamTask);
  const req = http.request(`${base}/api/tasks`, {
    method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'stream', Expect: '100-continue', 'Content-Type': 'application/json' },
  });
  stack.defer(() => {
    req.destroy();
  });
  const response = once(req, 'response');
  req.write(body.slice(0, 1));
  await once(req, 'continue');
  /** @type {PromiseWithResolvers<void>} */
  const drained = Promise.withResolvers();
  server.once('request', incoming => incoming.once('end', drained.resolve));
  const streamProbe = replayTask(base, 'stream', streamTask);
  await drained.promise;
  req.end(body.slice(1));
  /** @type {unknown} */
  const streamed = (await response)[0];
  assert.ok(streamed instanceof http.IncomingMessage);
  assert.equal(streamed.statusCode, 201);
  assert.deepEqual(await streamProbe, { status: 201, replay: 'true', json: parse((await buffer(streamed)).toString()) });
});

await test('receipt probes validate auth, keys, request envelopes, and match method, query, raw body, and actor headers', async () => {
  await using stack = new AsyncDisposableStack();
  const { base } = await openProject(stack);
  const url = `${base}/api/idempotency/replay`;
  const method = 'POST';
  const request = { method, path: '/api/tasks' };
  const body = JSON.stringify(request);

  assert.equal((await fetch(url, { method, body })).status, 401);
  const missing = await fetch(url, { method, headers: auth, body });
  assert.equal(missing.status, 400);
  assert.deepEqual(await jsonBody(missing), { error: 'Idempotency-Key header is required' });
  const invalid = await keyedWrite(base, 'idempotency/replay', request, 'bad key');
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.json, { error: 'Invalid Idempotency-Key header' });

  const headers = { ...auth, 'Idempotency-Key': 'invalid' };
  const ineligiblePaths = [
    '/api/sync?test',
    '/api/blobs',
    '/api/blobs/id',
    '/api/idempotency/replay',
    '/api/config',
    '/api/auth',
    '/api/webhooks/github',
    '/tasks',
    '/api/t a',
    '/api/x\u0001',
  ];
  for (const raw of [
    '{',
    'null',
    '[]',
    '{}',
    '{"method":"GET","path":"/api/tasks"}',
    JSON.stringify({ ...request, body: {} }),
    ...ineligiblePaths.map(p => JSON.stringify({ method, path: p })),
  ]) {
    const response = await fetch(url, { method, headers, body: raw });
    assert.equal(response.status, 400, raw);
    assert.deepEqual(await jsonBody(response), { error: 'Invalid replay request body' });
  }
  assert.equal((await keyedWrite(base, 'idempotency/replay', request, 'empty')).status, 404);

  // Probes match the exact original method, query, raw body, and actor headers.
  const actorHeaders = { 'x-gr8r-agent': 'pi:Alice', 'x-gr8r-session': 's1' };
  const docBody = { project: 'PID', title: 'Doc' };
  const first = await keyedWrite(base, 'docs?project=PID', docBody, 'put', 'PUT', actorHeaders);
  assert.equal(first.status, 201);
  const probeReq = { method: 'PUT', path: '/api/docs?project=PID', body: JSON.stringify(docBody) };
  assert.deepEqual(await keyedWrite(base, 'idempotency/replay', probeReq, 'put', 'POST', actorHeaders), { ...first, replay: 'true' });
  assert.equal((await keyedWrite(base, 'idempotency/replay', probeReq, 'put')).status, 409);
  for (const change of [{ method: 'POST' }, { path: '/api/docs' }, { body: `${probeReq.body} ` }]) {
    assert.equal((await keyedWrite(base, 'idempotency/replay', { ...probeReq, ...change }, 'put', 'POST', actorHeaders)).status, 409);
  }
});

await test('receipt probes allow JSON envelope escaping but enforce the original body limit', async () => {
  await using stack = new AsyncDisposableStack();
  const { base } = await openProject(stack);
  const limit = 10 * 1024 * 1024;
  const raw = JSON.stringify(newTask).padStart(limit, '\t');
  const headers = { ...auth, 'Idempotency-Key': 'large', 'content-type': 'application/json' };
  const first = await fetch(`${base}/api/tasks`, { method: 'POST', headers, body: raw });
  assert.equal(first.status, 201);
  /** @param {string} body */
  const probe = body => keyedWrite(base, 'idempotency/replay', { method: 'POST', path: '/api/tasks', body }, 'large');
  assert.deepEqual(await probe(raw), { status: 201, replay: 'true', json: await jsonBody(first) });
  const oversized = await probe(`${raw} `);
  assert.equal(oversized.status, 413);
  assert.deepEqual(oversized.json, { error: 'Body exceeds 10 MB limit' });
  const envelope = await probe(raw + '\t'.repeat(64 * 1024));
  assert.equal(envelope.status, 413);
  assert.deepEqual(envelope.json, { error: 'Body exceeds 21037056 bytes limit' });
  assert.equal((await apiJson(base, 'GET', 'status')).json['rev'], 2);
});

await test('keyed doc writes replay across deletion and keyed lite workspace patches replay their transaction delta', async () => {
  await using stack = new AsyncDisposableStack();
  const { base, dataFile } = await openProject(stack);

  const put = () => keyedWrite(base, 'docs', { project: 'PID', title: 'Notes' }, 'put', 'PUT');
  const createdDoc = await put();
  assert.equal(createdDoc.status, 201);
  const remove = () => keyedWrite(base, `docs/${string(record(createdDoc.json['doc'])['id'])}`, {}, 'delete', 'DELETE');
  const deleted = await remove();
  assert.equal(deleted.status, 200);
  assert.deepEqual(await remove(), { ...deleted, replay: 'true' });
  assert.deepEqual(await put(), { ...createdDoc, replay: 'true' });
  assert.equal((await apiJson(base, 'GET', 'status')).json['rev'], 3);

  const createdTask = await keyedWrite(base, 'tasks', newTask, 'new-task');
  const baseRev = numeric(createdTask.json['rev']);
  const id = string(record(createdTask.json['task'])['id']);
  const before = storedState(dataFile);
  const after = structuredClone(before);
  const task = required(after.data.tasks.find(item => item.id === id));
  task.title = 'Changed once';
  task.updated = Date.now() + 60_000;
  const patch = () => keyedWrite(base, 'workspace?lite=1', { baseRev, patch: diffWorkspacePatch(before, after) }, 'patch', 'PATCH');
  const firstPatch = await patch();
  assert.equal(firstPatch.status, 200);
  assert.equal(firstPatch.json['rev'], baseRev + 1);
  assert.equal(rows(firstPatch.json['deltas']).length, 1);
  assert.deepEqual(await patch(), { ...firstPatch, replay: 'true' });
});

await test('keyed task batches discard failed drafts, commit atomically, format parent/child from final rev, and replay', async () => {
  await using stack = new AsyncDisposableStack();
  const { base } = await openProject(stack);
  await keyedWrite(base, 'tasks', newTask, 'parent');
  assert.equal((await keyedWrite(base, 'tasks', { ...newTask, title: 'Child', parent: 'PID-201' }, 'child')).status, 201);

  /** @param {string} second */
  const batch = second =>
    keyedWrite(base, 'tasks', { refs: ['PID-201', second], patch: { status: 'done', comment: 'Closed together', ifRev: 3 } }, 'batch', 'PATCH');
  const failure = await batch('missing');
  assert.equal(failure.status, 404);
  assert.equal(failure.json['failedRef'], 'missing');
  assert.deepEqual(failure.json['results'], []);
  const before = (await apiJson(base, 'GET', 'tasks/PID-201')).json;
  assert.equal(before['rev'], 3);
  assert.equal(record(before['task'])['status'], 'todo');
  assert.deepEqual(before['comments'], []);

  const success = await batch('PID-202');
  assert.equal(success.status, 200);
  assert.equal(success.json['rev'], 4);
  const items = rows(success.json['results']);
  assert.equal(record(required(items[0])['task'])['childDoneCount'], 1);
  for (const [index, ref] of ['PID-201', 'PID-202'].entries()) {
    const after = (await apiJson(base, 'GET', `tasks/${ref}`)).json;
    const item = required(items[index]);
    assert.equal(after['rev'], 4);
    assert.equal(item['rev'], 4);
    assert.deepEqual(item['task'], after['task']);
    assert.deepEqual(item['comment'], required(rows(after['comments'])[0]));
  }
  assert.deepEqual(await batch('PID-202'), { ...success, replay: 'true' });
});

await test('a failed idempotency receipt insert rolls back the workspace and permits retry', async () => {
  await using stack = new AsyncDisposableStack();
  const { base, dataFile } = await openProject(stack);
  const db = openDb(stack, dataFile);
  const before = db.prepare('SELECT count(*) AS n FROM tasks').get();
  db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON idempotency_keys BEGIN SELECT RAISE(ABORT,'disk write failed'); END");
  assert.equal((await keyedWrite(base, 'tasks', newTask, 'retry')).status, 500);
  assert.equal((await apiJson(base, 'GET', 'status')).json['rev'], 1);
  assert.deepEqual(db.prepare('SELECT count(*) AS n FROM tasks').get(), before);
  db.exec('DROP TRIGGER fail_receipt');
  const retry = await keyedWrite(base, 'tasks', newTask, 'retry');
  assert.equal(retry.status, 201);
  assert.equal(retry.json['rev'], 2);
});

await test('receipts remain readable after 14 idle days and prune to 4,000 writes even when the clock steps backward', async t => {
  await using stack = new AsyncDisposableStack();
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  stack.defer(() => t.mock.timers.reset());

  const mem = openStore(stack, ':memory:');
  const request = { key: 'idle', method: 'POST', path: '/api/tasks', bodyHash: 'hash' };
  const entry = { ...request, status: 201, responseJson: '{}', createdAt: now };
  mem.saveIdempotency(entry);
  t.mock.timers.tick(14 * 86_400_000);
  assert.deepEqual(mem.getIdempotency(request.key), entry);
  mem.saveIdempotency({ ...entry, key: 'next', createdAt: Date.now() });
  assert.deepEqual(mem.resolveIdempotency(request), { replay: entry });

  const { base, dataFile } = await openProject(stack);
  const store = openStore(stack, dataFile);
  // One receipt already exists for project creation.
  store.db
    .prepare(`WITH RECURSIVE keys(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM keys WHERE n < 3999)
    INSERT INTO idempotency_keys SELECT n, 'POST', '/api/tasks', 'hash', 201, '{}', ? FROM keys`)
    .run(Date.now());
  t.mock.timers.setTime(now - 1000);
  const first = await keyedWrite(base, 'tasks', newTask, 'new');
  assert.equal(first.status, 201);
  assert.equal(first.replay, null);
  assert.deepEqual(await keyedWrite(base, 'tasks', newTask, 'new'), { ...first, replay: 'true' });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM idempotency_keys').get()?.['n'], 4000);
  assert.equal(store.getIdempotency('project'), undefined);
  assert.ok(store.getIdempotency('1'));
  const list = (await apiJson(base, 'GET', 'tasks?project=PID')).json;
  assert.equal(list['rev'], 2);
  assert.equal(rows(list['tasks']).length, 1);
});
