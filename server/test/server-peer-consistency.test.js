import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { createDefaultState } from '../../src/core/domain/base.js';
import { createTask } from '../../src/core/domain/tasks.js';
import { IdempotencyConflictError, StaleRevisionError } from '../sqlite-deltas.js';
import { SqliteWorkspaceStore } from '../store-sqlite.js';
import { record, required, rows } from './json-helpers.js';
import { apiJson, keyedWrite, openDb, openServer, openStore, tempDir, workspaceData } from './server-harness.js';

const peerTask = { project: 'AA', title: 'Peer write', needsOwner: true, agent: 'pi:peer' };

/** @param {string} base @param {string} key @param {unknown} body */
function replayTask(base, key, body) {
  return keyedWrite(base, 'idempotency/replay', { method: 'POST', path: '/api/tasks', body: JSON.stringify(body) }, key);
}

/** @param {AsyncDisposableStack} stack */
async function openPeerFixture(stack) {
  const local = await openServer(stack);
  assert.equal((await keyedWrite(local.base, 'projects', { key: 'AA', name: 'Alpha' }, 'alpha')).status, 201);
  const peer = await openServer(stack, { dataFile: local.dataFile, distDir: local.tmp });
  /** @param {string} key @param {typeof peerTask} input */
  const writePeer = async (key, input) => {
    const response = await keyedWrite(peer.base, 'tasks', input, key);
    assert.equal(response.status, 201);
    return response;
  };
  const receipt = await writePeer('peer', peerTask);
  assert.equal(record(receipt.json['task'])['key'], 'AA-201');
  return { ...local, receipt, writePeer, peer };
}

/** @param {string} base @param {number} expectedRev @param {string[]} expectedKeys */
async function verifyPeerRefresh(base, expectedRev, expectedKeys) {
  assert.equal((await apiJson(base, 'GET', 'status')).json['rev'], expectedRev);
  const inbox = (await apiJson(base, 'GET', 'inbox')).json;
  assert.equal(inbox['inboxRev'], expectedRev);
  assert.equal(rows(inbox['notifications'])[0]?.['type'], 'blocker');
  const next = await keyedWrite(base, 'tasks', { ...peerTask, title: 'Local write' }, `local-${String(expectedRev)}`);
  assert.equal(next.status, 201);
  assert.equal(next.json['rev'], expectedRev + 1);
  const list = (await apiJson(base, 'GET', 'tasks?project=AA')).json;
  assert.deepEqual(new Set(rows(list['tasks']).map(task => task['key'])), new Set(expectedKeys));
}

await test('commit and save recheck stale misses under the SQLite write lock before changing any rows', t => {
  using stack = new DisposableStack();
  const file = path.join(tempDir(stack), 'race.sqlite');
  const a = openStore(stack, file);
  const b = openStore(stack, file);
  const request = { key: 'race', method: 'POST', path: '/api/tasks', bodyHash: 'hash' };
  const initial = a.read();
  assert.ok('write' in a.resolveIdempotency(request) && 'write' in b.resolveIdempotency(request));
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

await test('stale SQLite commits cannot overwrite a peer revision, rows, or receipt', () => {
  using stack = new DisposableStack();
  const store = openStore(stack, ':memory:');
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

await test('a receipt committed by another writer after lookup supersedes the pending HTTP response', async t => {
  await using stack = new AsyncDisposableStack();
  const startup = t.mock.method(SqliteWorkspaceStore.prototype, 'read', { times: 1 });
  const { base, dataFile } = await openServer(stack);
  const store = required(startup.mock.calls[0]).this;
  assert.ok(store instanceof SqliteWorkspaceStore);
  assert.equal((await keyedWrite(base, 'projects', { name: 'Pi Durable', key: 'PID' }, 'project')).status, 201);
  const peer = openStore(stack, dataFile);
  const newTask = { project: 'PID', title: 'Persist once' };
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
  assert.equal((await apiJson(base, 'GET', 'status')).json['rev'], first.json['rev']);
  assert.equal(peer.read().rev, first.json['rev']);
});

await test('immediate write replay and receipt probe conflict refresh local workspace and inbox from peer commits', async () => {
  await using stack = new AsyncDisposableStack();
  const { base, writePeer, receipt } = await openPeerFixture(stack);

  // Immediate write replay refreshes stale local cache from rev 1 -> rev 2.
  assert.deepEqual(await keyedWrite(base, 'tasks', peerTask, 'peer'), { ...receipt, replay: 'true' });
  assert.equal((await apiJson(base, 'GET', 'status')).json['rev'], 2);
  assert.equal((await apiJson(base, 'GET', 'inbox')).json['inboxRev'], 2);

  // Immediate receipt probe conflict refreshes stale local cache from rev 2 -> rev 3.
  await writePeer('peer-2', { ...peerTask, title: 'Peer write 2' });
  const conflict = await replayTask(base, 'peer-2', { ...peerTask, title: 'Mismatch' });
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json, { error: 'Idempotency-Key already used with a different request' });
  await verifyPeerRefresh(base, 3, ['AA-201', 'AA-202', 'AA-203']);
});

await test('a peer winning the commit race, save race, or race conflict refreshes local workspace and inbox', async t => {
  await using stack = new AsyncDisposableStack();
  const startup = t.mock.method(SqliteWorkspaceStore.prototype, 'read', { times: 1 });
  const { base, dataFile } = await openServer(stack);
  const store = required(startup.mock.calls[0]).this;
  assert.ok(store instanceof SqliteWorkspaceStore);
  assert.equal((await keyedWrite(base, 'projects', { key: 'AA', name: 'Alpha' }, 'alpha')).status, 201);
  const peer = openStore(stack, dataFile);
  const resolve = store.resolveIdempotency.bind(store);

  /** @param {boolean} conflict */
  const interceptOnce = conflict => {
    t.mock.method(
      store,
      'resolveIdempotency',
      (/** @type {import('../sqlite-deltas.js').IdempotencyRequest} */ request) => {
        const result = resolve(request);
        const previous = peer.read();
        const state = structuredClone(required(previous.state));
        const task = createTask(state.data, peerTask, { agent: peerTask.agent, needsOwner: true });
        const responseJson = JSON.stringify({ rev: previous.rev + 1, task });
        const bodyHash = conflict ? 'different' : request.bodyHash;
        peer.commit(state, previous, { idempotency: { ...request, bodyHash, status: 201, responseJson, createdAt: Date.now() } });
        return result;
      },
      { times: 1 },
    );
  };

  // Commit-race replay (rev 1 -> 2).
  interceptOnce(false);
  const commitReplay = await keyedWrite(base, 'tasks', peerTask, 'race-commit');
  assert.equal(commitReplay.replay, 'true');
  assert.equal(record(commitReplay.json['task'])['key'], 'AA-201');
  assert.equal((await apiJson(base, 'GET', 'inbox')).json['inboxRev'], 2);

  // Save-race replay on unchanged PATCH /api/workspace (rev 2 -> 3).
  interceptOnce(false);
  const saveReplay = await keyedWrite(base, 'workspace', { patch: {} }, 'race-save', 'PATCH');
  assert.equal(saveReplay.replay, 'true');
  assert.equal(record(saveReplay.json['task'])['key'], 'AA-202');
  assert.equal((await apiJson(base, 'GET', 'inbox')).json['inboxRev'], 3);

  // Race conflict (rev 3 -> 4).
  interceptOnce(true);
  const raceConflict = await keyedWrite(base, 'tasks', peerTask, 'race-conflict');
  assert.equal(raceConflict.status, 409);
  assert.deepEqual(raceConflict.json, { error: 'Idempotency-Key already used with a different request' });
  await verifyPeerRefresh(base, 4, ['AA-201', 'AA-202', 'AA-203', 'AA-204']);
});

await test('reads, unkeyed claim-next, and empty unkeyed workspace patches see peer commits', async () => {
  await using stack = new AsyncDisposableStack();
  const { base, writePeer, peer } = await openPeerFixture(stack);

  // Reads see peer commits without a local write or replay.
  const changes = (await apiJson(base, 'GET', 'changes?since=1')).json;
  assert.equal(changes['rev'], 2);
  assert.equal(rows(changes['deltas']).length, 1);

  // Empty unkeyed workspace patch returns the newer peer revision without committing.
  await writePeer('peer-2', { ...peerTask, title: 'Peer write 2' });
  const emptyPatch = (await apiJson(base, 'PATCH', 'workspace', { baseRev: 2, patch: {} })).json;
  assert.equal(emptyPatch['rev'], 3);
  assert.equal(emptyPatch['merged'], true);
  assert.ok(rows(workspaceData(emptyPatch['state'])['tasks']).some(task => task['key'] === 'AA-202'));

  // Unkeyed claim-next sees a peer-added task in an empty project instead of returning empty.
  assert.equal((await keyedWrite(base, 'projects', { key: 'BB', name: 'Beta' }, 'beta')).status, 201);
  assert.equal((await apiJson(peer.base, 'GET', 'status')).json['rev'], 4);
  await writePeer('peer-3', { ...peerTask, project: 'BB', title: 'Peer beta task' });
  const claim = (await apiJson(base, 'POST', 'tasks/claim-next', { project: 'BB', agent: 'pi:claimer' })).json;
  assert.equal(record(claim['task'])['key'], 'BB-201');
  assert.equal(claim['rev'], 6);
});

await test('unguarded task create rebuilds over peer writes without replacing peer rev_log, and keyed claim-next retries empty drafts', async t => {
  await using stack = new AsyncDisposableStack();
  const { base, dataFile } = await openPeerFixture(stack);
  const db = openDb(stack, dataFile);
  const revision = db.prepare('SELECT * FROM rev_log WHERE rev = 2');
  const before = revision.get();

  const created = await keyedWrite(base, 'tasks', { ...peerTask, title: 'Local write' }, 'new');
  assert.equal(created.status, 201);
  assert.equal(created.json['rev'], 3);
  assert.equal(record(created.json['task'])['key'], 'AA-202');
  assert.deepEqual(revision.get(), before);

  // Separate empty-queue server where local thinks no tasks exist until peer adds AA-201.
  const emptyLocal = await openPeerFixture(stack);
  const saves = t.mock.method(SqliteWorkspaceStore.prototype, 'saveIdempotency');
  const claim = () => keyedWrite(emptyLocal.base, 'tasks/claim-next', { project: 'AA', agent: 'pi:claimer' }, 'claim');
  const claimed = await claim();
  assert.equal(claimed.status, 200);
  assert.equal(claimed.json['rev'], 3);
  assert.equal(record(claimed.json['task'])['key'], 'AA-201');
  assert.ok(required(saves.mock.calls[0]).error instanceof StaleRevisionError);
  assert.deepEqual(await claim(), { ...claimed, replay: 'true' });
  assert.equal((await apiJson(emptyLocal.base, 'GET', 'status')).json['rev'], 3);
});

await test('guarded stale drafts recheck ifRev without saving receipts, cap retries at 409, and stale /api/sync returns 409', async t => {
  await using stack = new AsyncDisposableStack();
  const { base, writePeer } = await openPeerFixture(stack);

  // Guarded empty claim-next rejects stale revision without saving a receipt.
  const claimBody = { project: 'AA', agent: 'pi:claimer', ifRev: 1 };
  const guardedClaim = await keyedWrite(base, 'tasks/claim-next', claimBody, 'guarded');
  assert.equal(guardedClaim.status, 409);
  assert.deepEqual(guardedClaim.json, { error: 'conflict', rev: 2 });
  const miss = await keyedWrite(base, 'idempotency/replay', { method: 'POST', path: '/api/tasks/claim-next', body: JSON.stringify(claimBody) }, 'guarded');
  assert.equal(miss.status, 404);
  assert.equal(miss.json['code'], 'idempotency_miss');

  // Stale guarded task create rechecks ifRev against the peer revision.
  await writePeer('peer-2', { ...peerTask, title: 'Peer 2' });
  const staleTask = await keyedWrite(base, 'tasks', { ...peerTask, ifRev: 2 }, 'stale');
  assert.equal(staleTask.status, 409);
  assert.deepEqual(staleTask.json, { error: 'conflict', rev: 3 });

  // Stale full sync returns 409 without retrying over the peer revision.
  await writePeer('peer-3', { ...peerTask, title: 'Peer 3' });
  const sync = await apiJson(base, 'POST', 'sync', { baseRev: 3, state: createDefaultState() });
  assert.equal(sync.status, 409);
  assert.equal(sync.json['rev'], 4);
  assert.ok(rows(workspaceData(sync.json['state'])['tasks']).some(task => task['key'] === 'AA-203'));

  // A second consecutive stale draft stops with 409 and a fresh cache instead of retrying indefinitely.
  const startup = t.mock.method(SqliteWorkspaceStore.prototype, 'read', { times: 1 });
  const capped = await openPeerFixture(stack);
  const store = required(startup.mock.calls[0]).this;
  assert.ok(store instanceof SqliteWorkspaceStore);
  const peer = openStore(stack, capped.dataFile);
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
  const result = await keyedWrite(capped.base, 'tasks', { ...peerTask, title: 'Local' }, 'local-cap');
  assert.equal(result.status, 409);
  assert.deepEqual(result.json, { error: 'Workspace changed concurrently; retry' });
  assert.equal((await apiJson(capped.base, 'GET', 'status')).json['rev'], 3);
  assert.equal(peer.getIdempotency('local-cap'), undefined);
});
