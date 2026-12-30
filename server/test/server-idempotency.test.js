import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buffer } from 'node:stream/consumers';
import { setImmediate } from 'node:timers';
import { createDefaultState } from '../../src/core/domain/base.js';
import { createTask } from '../../src/core/domain/tasks.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { IdempotencyConflictError, StaleRevisionError } from '../sqlite-deltas.js';
import { SqliteWorkspaceStore } from '../store-sqlite.js';
import { numeric, parse, record, required, rows, string } from './json-helpers.js';
import { auth, jsonBody, keyedWrite, sqliteDir, storedState, withServer, workspaceData } from './server-harness.js';

/** @typedef {import('node:test').TestContext} TestContext */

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

/** @param {TestContext} t */
async function withProject(t) {
  const server = await withServer(t);
  assert.equal((await keyedWrite(server.base, 'projects', { name: 'Pi Durable', key: 'PID' }, 'project')).status, 201);
  return server;
}

await test('Idempotency-Key replays a task across restart without another write or revision', async t => {
  const server = await withProject(t);
  const first = await keyedWrite(server.base, 'tasks', newTask, 'new-task');
  assert.equal(first.status, 201);
  assert.equal(first.replay, null);
  assert.equal(first.json['rev'], 2);
  const replay = { ...first, replay: 'true' };
  assert.deepEqual(await keyedWrite(server.base, 'tasks', newTask, 'new-task'), replay);
  await server.close();
  const reopened = await withServer(t, { dataFile: server.dataFile });
  assert.deepEqual(await keyedWrite(reopened.base, 'tasks', newTask, 'new-task'), replay);
  const list = await jsonBody(await fetch(reopened.base + '/api/tasks?project=PID', { headers: auth }));
  assert.equal(list['rev'], 2);
  assert.deepEqual(
    rows(list['tasks']).map(task => task['id']),
    [record(first.json['task'])['id']],
  );
  await reopened.close();
});

await test('Idempotency-Key rejects mismatched bodies, paths, and methods before executing the write', async t => {
  const { base } = await withProject(t);
  assert.equal((await keyedWrite(base, 'tasks', newTask, 'create')).status, 201);
  for (const attempt of [
    await keyedWrite(base, 'tasks', { ...newTask, title: 'Different' }, 'create'),
    await keyedWrite(base, 'inbox', newTask, 'create'),
    await keyedWrite(base, 'tasks', newTask, 'create', 'PATCH'),
  ]) {
    assert.equal(attempt.status, 409);
    assert.deepEqual(attempt.json, { error: 'Idempotency-Key already used with a different request' });
  }
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth })))['rev'], 2);
});

await test('Idempotency-Key distinguishes the project query when deleting same-slug docs', async t => {
  const { base } = await withServer(t);
  for (const project of ['AA', 'BB']) {
    assert.equal((await keyedWrite(base, 'projects', { key: project, name: project }, project)).status, 201);
    assert.equal((await keyedWrite(base, 'docs', { project, title: 'Same' }, `doc-${project}`)).status, 201);
  }
  assert.equal((await keyedWrite(base, 'docs/same?project=AA', {}, 'delete', 'DELETE')).status, 200);
  assert.equal((await keyedWrite(base, 'docs/same?project=BB', {}, 'delete', 'DELETE')).status, 409);
  assert.equal((await fetch(base + '/api/docs/same?project=BB', { headers: auth })).status, 200);
});

await test('Idempotency-Key binds claims to the normalized agent and session headers', async t => {
  const { base } = await withProject(t);
  await keyedWrite(base, 'tasks', newTask, 'new-task');
  /** @param {string} agent @param {string} session */
  const claim = (agent, session) => keyedWrite(base, 'tasks/PID-201/claim', {}, 'claim', 'POST', { 'x-gr8r-agent': agent, 'x-gr8r-session': session });
  const first = await claim('pi:Alice', 'session-1');
  assert.equal(first.status, 200);
  assert.deepEqual(await claim('pi%3AAlice', 'session-1'), { ...first, replay: 'true' });
  for (const attempt of [await claim('pi:Bob', 'session-1'), await claim('pi:Alice', 'session-2')]) {
    assert.equal(attempt.status, 409);
    assert.deepEqual(attempt.json, { error: 'Idempotency-Key already used with a different request' });
  }
});

await test('Idempotency-Key rejects blank, embedded whitespace, control characters, and oversized values', async t => {
  const { base } = await withProject(t);
  for (const key of ['   ', 'two words', 'a\tb', 'x'.repeat(201)]) {
    const response = await keyedWrite(base, 'tasks', newTask, key);
    assert.equal(response.status, 400);
    assert.deepEqual(response.json, { error: 'Invalid Idempotency-Key header' });
  }
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth })))['rev'], 1);
});

await test('Idempotency-Key deduplicates concurrent comments and records unchanged claims', async t => {
  const { base, server } = await withProject(t);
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
  const task = await jsonBody(await fetch(base + '/api/tasks/PID-201', { headers: auth }));
  assert.equal(task['rev'], 4);
  assert.equal(rows(task['comments']).length, 1);
});

await test('concurrent writes with different bodies conflict before the second executes', async t => {
  const { base, server } = await withProject(t);
  const commit = t.mock.method(SqliteWorkspaceStore.prototype, 'commit');
  const [first, conflict] = await concurrentWrites(
    server,
    () => keyedWrite(base, 'tasks', newTask, 'race'),
    () => keyedWrite(base, 'tasks', { ...newTask, title: 'Different' }, 'race'),
  );
  assert.equal(first.status, 201);
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json, { error: 'Idempotency-Key already used with a different request' });
  assert.equal(commit.mock.callCount(), 1);
});

await test('replay-only waits for the original commit and rejects a conflicting probe', async t => {
  const { base, server } = await withProject(t);
  const [first, probe] = await concurrentWrites(
    server,
    () => keyedWrite(base, 'tasks', newTask, 'probe'),
    () => replayTask(base, 'probe', newTask),
  );
  assert.equal(first.status, 201);
  assert.equal(first.replay, null);
  assert.deepEqual(probe, { ...first, replay: 'true' });
  const conflict = await replayTask(base, 'probe', {});
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json, { error: 'Idempotency-Key already used with a different request' });
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth })))['rev'], 2);
});

await test('replay-only waits for a first keyed request whose body is still streaming', { timeout: 5000 }, async t => {
  const { base, server } = await withProject(t);
  const body = JSON.stringify(newTask);
  const req = http.request(base + '/api/tasks', {
    method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'stream', Expect: '100-continue', 'Content-Type': 'application/json' },
  });
  t.after(() => {
    req.destroy();
  });
  const response = once(req, 'response');
  req.write(body.slice(0, 1));
  await once(req, 'continue');
  /** @type {PromiseWithResolvers<void>} */
  const drained = Promise.withResolvers();
  server.once('request', incoming => incoming.once('end', drained.resolve));
  const probe = replayTask(base, 'stream', newTask);
  await drained.promise;
  req.end(body.slice(1));
  /** @type {unknown} */
  const first = (await response)[0];
  assert.ok(first instanceof http.IncomingMessage);
  assert.equal(first.statusCode, 201);
  assert.deepEqual(await probe, { status: 201, replay: 'true', json: parse((await buffer(first)).toString()) });
});

await test('replay-only misses never execute a mutation or create a receipt', async t => {
  const { base } = await withProject(t);
  const miss = await fetch(base + '/api/idempotency/replay', {
    method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'missing' },
    body: JSON.stringify({ method: 'POST', path: '/api/tasks', body: JSON.stringify(newTask) }),
  });
  assert.equal(miss.status, 404);
  assert.equal(miss.headers.get('x-gr8r-idempotency'), '1');
  assert.deepEqual(await jsonBody(miss), { error: 'Idempotency-Key receipt not found', code: 'idempotency_miss' });
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth })))['rev'], 1);
  const first = await keyedWrite(base, 'tasks', newTask, 'missing');
  assert.equal(first.status, 201);
  assert.equal(first.replay, null);
});

await test('receipt probes require authorization, a valid key, and an eligible request envelope', async t => {
  const { base } = await withProject(t);
  const url = base + '/api/idempotency/replay';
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
  const paths = [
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
    ...paths.map(p => JSON.stringify({ method, path: p })),
  ]) {
    const response = await fetch(url, { method, headers, body: raw });
    assert.equal(response.status, 400, raw);
    assert.deepEqual(await jsonBody(response), { error: 'Invalid replay request body' });
  }
  assert.equal((await keyedWrite(base, 'idempotency/replay', request, 'empty')).status, 404);
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth })))['rev'], 1);
});

await test('receipt probes allow JSON envelope escaping but enforce the original body limit', async t => {
  const { base } = await withProject(t);
  const limit = 10 * 1024 * 1024;
  const raw = JSON.stringify(newTask).padStart(limit, '\t');
  const headers = { ...auth, 'Idempotency-Key': 'large', 'content-type': 'application/json' };
  const first = await fetch(base + '/api/tasks', { method: 'POST', headers, body: raw });
  assert.equal(first.status, 201);
  /** @param {string} body */
  const probe = body => keyedWrite(base, 'idempotency/replay', { method: 'POST', path: '/api/tasks', body }, 'large');
  assert.deepEqual(await probe(raw), { status: 201, replay: 'true', json: await jsonBody(first) });
  const oversized = await probe(raw + ' ');
  assert.equal(oversized.status, 413);
  assert.deepEqual(oversized.json, { error: 'Body exceeds 10 MB limit' });
  const envelope = await probe(raw + '\t'.repeat(64 * 1024));
  assert.equal(envelope.status, 413);
  assert.deepEqual(envelope.json, { error: 'Body exceeds 21037056 bytes limit' });
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth })))['rev'], 2);
});

await test('receipt probes match the original method, query, raw body, and actor headers', async t => {
  const { base } = await withProject(t);
  const headers = { 'x-gr8r-agent': 'pi:Alice', 'x-gr8r-session': 's1' };
  const body = { project: 'PID', title: 'Doc' };
  const first = await keyedWrite(base, 'docs?project=PID', body, 'put', 'PUT', headers);
  assert.equal(first.status, 201);
  const request = { method: 'PUT', path: '/api/docs?project=PID', body: JSON.stringify(body) };
  const route = 'idempotency/replay';
  assert.deepEqual(await keyedWrite(base, route, request, 'put', 'POST', headers), { ...first, replay: 'true' });
  assert.equal((await keyedWrite(base, route, request, 'put')).status, 409);
  for (const change of [{ method: 'POST' }, { path: '/api/docs' }, { body: request.body + ' ' }]) {
    assert.equal((await keyedWrite(base, route, { ...request, ...change }, 'put', 'POST', headers)).status, 409);
  }
});

await test('keyed doc writes replay their original status and payload even after deletion', async t => {
  const { base } = await withProject(t);
  const put = () => keyedWrite(base, 'docs', { project: 'PID', title: 'Notes' }, 'put', 'PUT');
  const created = await put();
  assert.equal(created.status, 201);
  const remove = () => keyedWrite(base, `docs/${string(record(created.json['doc'])['id'])}`, {}, 'delete', 'DELETE');
  const deleted = await remove();
  assert.equal(deleted.status, 200);
  assert.deepEqual(await remove(), { ...deleted, replay: 'true' });
  assert.deepEqual(await put(), { ...created, replay: 'true' });
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth })))['rev'], 3);
});

await test('keyed lite workspace patches replay the delta generated by their own transaction', async t => {
  const { base, dataFile } = await withProject(t);
  const created = await keyedWrite(base, 'tasks', newTask, 'new-task');
  const baseRev = numeric(created.json['rev']);
  const id = string(record(created.json['task'])['id']);
  const before = storedState(dataFile);
  const after = structuredClone(before);
  const task = required(after.data.tasks.find(item => item.id === id));
  task.title = 'Changed once';
  task.updated = Date.now() + 60_000;
  const body = { baseRev, patch: diffWorkspacePatch(before, after) };
  const patch = () => keyedWrite(base, 'workspace?lite=1', body, 'patch', 'PATCH');
  const first = await patch();
  assert.equal(first.status, 200);
  assert.equal(first.json['rev'], baseRev + 1);
  assert.equal(rows(first.json['deltas']).length, 1);
  assert.deepEqual(await patch(), { ...first, replay: 'true' });
});

await test('keyed task batches discard failed drafts, then commit and replay all edits in one revision', async t => {
  const { base } = await withProject(t);
  await keyedWrite(base, 'tasks', { tasks: [newTask, { ...newTask, title: 'Second' }] }, 'tasks');
  /** @param {string} second */
  const batch = second => keyedWrite(base, 'tasks', { refs: ['PID-201', second], patch: { status: 'done', comment: 'Done', ifRev: 2 } }, 'batch', 'PATCH');
  const failure = await batch('missing');
  assert.equal(failure.status, 404);
  assert.equal(failure.json['failedRef'], 'missing');
  assert.deepEqual(failure.json['results'], []);
  const before = await jsonBody(await fetch(base + '/api/tasks/PID-201', { headers: auth }));
  assert.equal(before['rev'], 2);
  assert.equal(record(before['task'])['status'], 'todo');
  assert.deepEqual(before['comments'], []);
  const success = await batch('PID-202');
  assert.equal(success.status, 200);
  assert.equal(success.json['rev'], 3);
  assert.deepEqual(
    rows(success.json['results']).map(item => item['rev']),
    [3, 3],
  );
  assert.deepEqual(await batch('PID-202'), { ...success, replay: 'true' });
  for (const ref of ['PID-201', 'PID-202']) {
    const after = await jsonBody(await fetch(base + '/api/tasks/' + ref, { headers: auth }));
    assert.equal(after['rev'], 3);
    assert.equal(record(after['task'])['status'], 'done');
    assert.equal(rows(after['comments']).length, 1);
  }
});

await test('keyed task batches format parent and child from the same final revision', async t => {
  const { base } = await withProject(t);
  await keyedWrite(base, 'tasks', newTask, 'parent');
  assert.equal((await keyedWrite(base, 'tasks', { ...newTask, title: 'Child', parent: 'PID-201' }, 'child')).status, 201);
  const refs = ['PID-201', 'PID-202'];
  const close = () => keyedWrite(base, 'tasks', { refs, patch: { status: 'done', comment: 'Closed together' } }, 'close', 'PATCH');
  const batch = await close();
  assert.equal(batch.status, 200);
  assert.equal(batch.json['rev'], 4);
  const items = rows(batch.json['results']);
  assert.equal(record(required(items[0])['task'])['childDoneCount'], 1);
  for (const [index, ref] of refs.entries()) {
    const after = await jsonBody(await fetch(base + '/api/tasks/' + ref, { headers: auth }));
    const item = required(items[index]);
    assert.equal(after['rev'], batch.json['rev']);
    assert.equal(item['rev'], batch.json['rev']);
    assert.deepEqual(item['task'], after['task']);
    assert.deepEqual(item['comment'], required(rows(after['comments'])[0]));
  }
  assert.deepEqual(await close(), { ...batch, replay: 'true' });
});

await test('a failed idempotency receipt insert rolls back the workspace and permits retry', async t => {
  const { base, dataFile } = await withProject(t);
  const db = new DatabaseSync(dataFile);
  try {
    const before = db.prepare('SELECT count(*) AS n FROM tasks').get();
    db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON idempotency_keys BEGIN SELECT RAISE(ABORT,'disk write failed'); END");
    assert.equal((await keyedWrite(base, 'tasks', newTask, 'retry')).status, 500);
    assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth })))['rev'], 1);
    assert.deepEqual(db.prepare('SELECT count(*) AS n FROM tasks').get(), before);
    db.exec('DROP TRIGGER fail_receipt');
    const retry = await keyedWrite(base, 'tasks', newTask, 'retry');
    assert.equal(retry.status, 201);
    assert.equal(retry.json['rev'], 2);
  } finally {
    db.close();
  }
});

await test('commit and save recheck stale misses under the SQLite write lock before changing any rows', t => {
  const file = path.join(sqliteDir(t), 'race.sqlite');
  const a = new SqliteWorkspaceStore(file);
  const b = new SqliteWorkspaceStore(file);
  t.after(() => {
    a.close();
    b.close();
  });
  const request = { key: 'race', method: 'POST', path: '/api/tasks', bodyHash: 'hash' };
  const initial = a.read();
  const first = a.resolveIdempotency(request);
  const second = b.resolveIdempotency(request);
  assert.ok('write' in first && 'write' in second);
  const entry = { ...request, status: 201, responseJson: '{"rev":1}', createdAt: Date.now() };
  const committed = a.commit(createDefaultState(), initial, { idempotency: entry });
  assert.ok('rev' in committed);
  const stale = { ...entry, responseJson: '{"rev":2}', status: 200 };
  const conflict = { ...stale, bodyHash: 'different' };
  const before = b.db.prepare('SELECT total_changes() AS n').get();
  const lookup = b.getIdempotency.bind(b);
  const checks = t.mock.method(b, 'getIdempotency', (/** @type {string} */ key) => {
    assert.ok(b.db.isTransaction);
    return lookup(key);
  });
  assert.deepEqual(b.commit(createDefaultState(), committed, { idempotency: stale }), { replay: entry });
  assert.deepEqual(b.saveIdempotency(stale), { replay: entry });
  assert.throws(() => b.commit(createDefaultState(), committed, { idempotency: conflict }), IdempotencyConflictError);
  assert.throws(() => b.saveIdempotency(conflict), IdempotencyConflictError);
  assert.equal(checks.mock.callCount(), 4);
  checks.mock.restore();
  assert.deepEqual(b.db.prepare('SELECT total_changes() AS n').get(), before);
  assert.equal(b.read().rev, 1);
  assert.deepEqual(b.getIdempotency(request.key), entry);
});

await test('a receipt committed by another writer after lookup supersedes the pending HTTP response', async t => {
  const startup = t.mock.method(SqliteWorkspaceStore.prototype, 'read', { times: 1 });
  const { base, dataFile } = await withProject(t);
  const store = required(startup.mock.calls[0]).this;
  assert.ok(store instanceof SqliteWorkspaceStore);
  const peer = new SqliteWorkspaceStore(dataFile);
  t.after(() => peer.close());
  await keyedWrite(base, 'tasks', newTask, 'task');
  const claim = { agent: 'pi:claimer' };
  const route = 'tasks/PID-201/claim';
  const first = await keyedWrite(base, route, claim, 'claim');
  const resolve = store.resolveIdempotency.bind(store);
  t.mock.method(store, 'resolveIdempotency', (/** @type {import('../sqlite-deltas.js').IdempotencyRequest} */ request) => {
    const result = resolve(request);
    const bodyHash = request.key === 'conflict' ? 'different' : request.bodyHash;
    peer.saveIdempotency({ ...request, bodyHash, status: 202, responseJson: '{"peer":true}', createdAt: Date.now() });
    return result;
  });
  const replay = { status: 202, replay: 'true', json: { peer: true } };
  assert.deepEqual(await keyedWrite(base, 'tasks', newTask, 'commit'), replay);
  assert.deepEqual(await keyedWrite(base, route, claim, 'unchanged'), replay);
  const conflict = await keyedWrite(base, 'tasks', { refs: ['PID-201'], patch: { title: 'Changed' } }, 'conflict', 'PATCH');
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json, { error: 'Idempotency-Key already used with a different request' });
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth })))['rev'], first.json['rev']);
  assert.equal(peer.read().rev, first.json['rev']);
});

const peerTask = { project: 'AA', title: 'Peer write', needsOwner: true, agent: 'pi:peer' };

/** @param {TestContext} t */
async function withPeer(t) {
  const local = await withServer(t);
  assert.equal((await keyedWrite(local.base, 'projects', { key: 'AA', name: 'Alpha' }, 'alpha')).status, 201);
  const peer = await withServer(t, { dataFile: local.dataFile });
  const receipt = await keyedWrite(peer.base, 'tasks', peerTask, 'peer');
  assert.equal(receipt.status, 201);
  assert.equal(record(receipt.json['task'])['key'], 'AA-201');
  await peer.close();
  return { ...local, receipt };
}

/** @param {string} base */
async function verifyPeerRefresh(base) {
  const status = await jsonBody(await fetch(base + '/api/status', { headers: auth }));
  assert.equal(status['rev'], 2);
  const inbox = await jsonBody(await fetch(base + '/api/inbox', { headers: auth }));
  assert.equal(inbox['inboxRev'], 2);
  assert.equal(rows(inbox['notifications'])[0]?.['type'], 'blocker');
  const next = await keyedWrite(base, 'tasks', { ...peerTask, title: 'Local write' }, 'local');
  assert.equal(next.status, 201);
  assert.equal(next.json['rev'], 3);
  assert.equal(record(next.json['task'])['key'], 'AA-202');
  const list = await jsonBody(await fetch(base + '/api/tasks?project=AA', { headers: auth }));
  assert.deepEqual(new Set(rows(list['tasks']).map(task => task['key'])), new Set(['AA-201', 'AA-202']));
}

for (const probe of [true, false]) {
  for (const conflict of [true, false]) {
    await test(`immediate ${probe ? 'receipt probe' : 'write'} ${conflict ? 'conflict' : 'replay'} refreshes the peer workspace and inbox`, async t => {
      const { base, receipt } = await withPeer(t);
      const input = conflict ? { ...peerTask, title: 'Mismatch' } : peerTask;
      const result = probe ? await replayTask(base, 'peer', input) : await keyedWrite(base, 'tasks', input, 'peer');
      if (conflict) {
        assert.equal(result.status, 409);
        assert.deepEqual(result.json, { error: 'Idempotency-Key already used with a different request' });
      } else {
        assert.deepEqual(result, { ...receipt, replay: 'true' });
      }
      await verifyPeerRefresh(base);
    });
  }
}

for (const saveOnly of [true, false]) {
  for (const conflict of [true, false]) {
    await test(`a peer winning the ${saveOnly ? 'save' : 'commit'} race refreshes the workspace on ${conflict ? 'conflict' : 'replay'}`, async t => {
      const startup = t.mock.method(SqliteWorkspaceStore.prototype, 'read', { times: 1 });
      const { base, dataFile } = await withServer(t);
      const store = required(startup.mock.calls[0]).this;
      assert.ok(store instanceof SqliteWorkspaceStore);
      assert.equal((await keyedWrite(base, 'projects', { key: 'AA', name: 'Alpha' }, 'alpha')).status, 201);
      const peer = new SqliteWorkspaceStore(dataFile);
      t.after(() => peer.close());
      const resolve = store.resolveIdempotency.bind(store);
      t.mock.method(
        store,
        'resolveIdempotency',
        (/** @type {import('../sqlite-deltas.js').IdempotencyRequest} */ request) => {
          const result = resolve(request);
          const previous = peer.read();
          const state = structuredClone(required(previous.state));
          const task = createTask(state.data, peerTask, { agent: peerTask.agent, needsOwner: true });
          const responseJson = JSON.stringify({ rev: 2, task });
          const bodyHash = conflict ? 'different' : request.bodyHash;
          peer.commit(state, previous, { idempotency: { ...request, bodyHash, status: 201, responseJson, createdAt: Date.now() } });
          return result;
        },
        { times: 1 },
      );
      const result = saveOnly ? await keyedWrite(base, 'workspace', { patch: {} }, 'peer', 'PATCH') : await keyedWrite(base, 'tasks', peerTask, 'peer');
      if (conflict) {
        assert.equal(result.status, 409);
        assert.deepEqual(result.json, { error: 'Idempotency-Key already used with a different request' });
      } else {
        assert.equal(result.replay, 'true');
        assert.equal(record(result.json['task'])['key'], 'AA-201');
      }
      await verifyPeerRefresh(base);
    });
  }
}

await test('reads see peer commits without a local write or replay', async t => {
  const { base } = await withPeer(t);
  const changes = await jsonBody(await fetch(base + '/api/changes?since=1', { headers: auth }));
  assert.equal(changes['rev'], 2);
  assert.equal(rows(changes['deltas']).length, 1);
  await verifyPeerRefresh(base);
});

await test('unkeyed claim-next sees a peer-added task instead of returning an empty result', async t => {
  const { base } = await withPeer(t);
  const body = JSON.stringify({ project: 'AA', agent: 'pi:claimer' });
  const claim = await jsonBody(await fetch(base + '/api/tasks/claim-next', { method: 'POST', headers: auth, body }));
  assert.equal(record(claim['task'])['key'], 'AA-201');
  assert.equal(claim['rev'], 3);
});

await test('an empty unkeyed workspace patch returns the peer revision without committing', async t => {
  const { base } = await withPeer(t);
  const body = JSON.stringify({ baseRev: 1, patch: {} });
  const result = await jsonBody(await fetch(base + '/api/workspace', { method: 'PATCH', headers: auth, body }));
  assert.equal(result['rev'], 2);
  assert.equal(result['merged'], true);
  assert.ok(rows(workspaceData(result['state'])['tasks']).some(task => task['key'] === 'AA-201'));
});

await test('stale SQLite commits cannot overwrite a peer revision, rows, or receipt', t => {
  const store = new SqliteWorkspaceStore(':memory:');
  t.after(() => store.close());
  const previous = store.read();
  const first = store.commit(createDefaultState(), previous);
  const before = store.db.prepare('SELECT total_changes() AS n').get();
  const revision = store.db.prepare('SELECT * FROM rev_log WHERE rev = 1');
  const log = revision.get();
  const idempotency = { key: 'stale', method: 'POST', path: '/api/tasks', bodyHash: 'hash', status: 201, responseJson: '{}', createdAt: Date.now() };
  assert.throws(() => store.commit(createDefaultState(), previous, { idempotency }), StaleRevisionError);
  assert.deepEqual(store.db.prepare('SELECT total_changes() AS n').get(), before);
  assert.deepEqual(revision.get(), log);
  assert.equal(store.currentRev(), first.rev);
  assert.equal(store.getIdempotency('stale'), undefined);
});

await test('an unguarded task create rebuilds its draft after a peer write without replacing the peer log', async t => {
  const { base, dataFile } = await withPeer(t);
  const db = new DatabaseSync(dataFile);
  t.after(() => db.close());
  const revision = db.prepare('SELECT * FROM rev_log WHERE rev = 2');
  const before = revision.get();
  const created = await keyedWrite(base, 'tasks', { ...peerTask, title: 'Local write' }, 'new');
  assert.equal(created.status, 201);
  assert.equal(created.json['rev'], 3);
  assert.equal(record(created.json['task'])['key'], 'AA-202');
  assert.deepEqual(revision.get(), before);
});

await test('a keyed claim-next retries an empty draft and replays the peer-added task', async t => {
  const { base } = await withPeer(t);
  const saves = t.mock.method(SqliteWorkspaceStore.prototype, 'saveIdempotency');
  const claim = () => keyedWrite(base, 'tasks/claim-next', { project: 'AA', agent: 'pi:claimer' }, 'claim');
  const claimed = await claim();
  assert.equal(claimed.status, 200);
  assert.equal(claimed.json['rev'], 3);
  assert.equal(record(claimed.json['task'])['key'], 'AA-201');
  assert.ok(required(saves.mock.calls[0]).error instanceof StaleRevisionError);
  assert.deepEqual(await claim(), { ...claimed, replay: 'true' });
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth })))['rev'], 3);
});

await test('a guarded empty claim-next rejects a stale revision without saving a receipt', async t => {
  const { base } = await withPeer(t);
  const body = { project: 'AA', agent: 'pi:claimer', ifRev: 1 };
  const guarded = await keyedWrite(base, 'tasks/claim-next', body, 'guarded');
  assert.equal(guarded.status, 409);
  assert.deepEqual(guarded.json, { error: 'conflict', rev: 2 });
  const request = { method: 'POST', path: '/api/tasks/claim-next', body: JSON.stringify(body) };
  const miss = await keyedWrite(base, 'idempotency/replay', request, 'guarded');
  assert.equal(miss.status, 404);
  assert.equal(miss.json['code'], 'idempotency_miss');
  await verifyPeerRefresh(base);
});

await test('a stale guarded draft rechecks ifRev against the peer revision', async t => {
  const { base } = await withPeer(t);
  const stale = await keyedWrite(base, 'tasks', { ...peerTask, ifRev: 1 }, 'stale');
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.json, { error: 'conflict', rev: 2 });
  await verifyPeerRefresh(base);
});

await test('a second stale draft stops with 409 and a fresh cache instead of retrying indefinitely', async t => {
  const startup = t.mock.method(SqliteWorkspaceStore.prototype, 'read', { times: 1 });
  const { base, dataFile } = await withPeer(t);
  const store = required(startup.mock.calls[0]).this;
  assert.ok(store instanceof SqliteWorkspaceStore);
  const peer = new SqliteWorkspaceStore(dataFile);
  t.after(() => peer.close());
  const read = store.read.bind(store);
  t.mock.method(
    store,
    'read',
    () => {
      const fresh = read();
      const state = structuredClone(required(fresh.state));
      createTask(state.data, { ...peerTask, title: 'Second peer write' });
      peer.commit(state, fresh);
      return fresh;
    },
    { times: 1 },
  );
  const result = await keyedWrite(base, 'tasks', { ...peerTask, title: 'Local' }, 'local');
  assert.equal(result.status, 409);
  assert.deepEqual(result.json, { error: 'Workspace changed concurrently; retry' });
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth })))['rev'], 3);
  assert.equal(peer.getIdempotency('local'), undefined);
});

await test('a stale full sync returns 409 without retrying over the remote revision', async t => {
  const { base } = await withPeer(t);
  const sync = await fetch(base + '/api/sync', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ baseRev: 1, state: createDefaultState() }),
  });
  assert.equal(sync.status, 409);
  const conflict = await jsonBody(sync);
  assert.equal(conflict['rev'], 2);
  assert.ok(rows(workspaceData(conflict['state'])['tasks']).some(task => task['key'] === 'AA-201'));
  await verifyPeerRefresh(base);
});

await test('receipts remain readable after 14 idle days', t => {
  const store = new SqliteWorkspaceStore(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const request = { key: 'idle', method: 'POST', path: '/api/tasks', bodyHash: 'hash' };
  const entry = { ...request, status: 201, responseJson: '{}', createdAt: now };
  store.saveIdempotency(entry);
  t.mock.timers.tick(14 * 86_400_000);
  assert.deepEqual(store.getIdempotency(request.key), entry);
  store.saveIdempotency({ ...entry, key: 'next', createdAt: Date.now() });
  assert.deepEqual(store.resolveIdempotency(request), { replay: entry });
});

await test('receipt pruning retains the last 4,000 writes even when the clock steps backward', async t => {
  const { base, dataFile } = await withProject(t);
  const store = new SqliteWorkspaceStore(dataFile);
  t.after(() => store.close());
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  // One receipt already exists for project creation.
  store.db
    .prepare(`WITH RECURSIVE keys(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM keys WHERE n < 3999)
    INSERT INTO idempotency_keys SELECT n, 'POST', '/api/tasks', 'hash', 201, '{}', ? FROM keys`)
    .run(now);
  t.mock.timers.setTime(now - 1000);
  const first = await keyedWrite(base, 'tasks', newTask, 'new');
  assert.equal(first.status, 201);
  assert.equal(first.replay, null);
  assert.deepEqual(await keyedWrite(base, 'tasks', newTask, 'new'), { ...first, replay: 'true' });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM idempotency_keys').get()?.['n'], 4000);
  assert.equal(store.getIdempotency('project'), undefined);
  assert.ok(store.getIdempotency('1'));
  const list = await jsonBody(await fetch(base + '/api/tasks?project=PID', { headers: auth }));
  assert.equal(list['rev'], 2);
  assert.equal(rows(list['tasks']).length, 1);
});
