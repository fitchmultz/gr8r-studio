import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { buffer } from 'node:stream/consumers';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { createDefaultState } from '../../src/core/domain/base.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { createProject } from '../../src/core/domain/projects.js';
import { readAllInboxPages } from '../../src/core/inbox-pages.js';
import { applyDeltas } from '../../src/core/store.js';
import { writeFileAtomic } from '../atomic-file.js';
import { liteState } from '../sqlite-deltas.js';
import { SqliteWorkspaceStore } from '../store-sqlite.js';
import { editWorkspace } from '../workspace-draft.js';
import { numeric, parse, record, required, rows, string } from './json-helpers.js';
import { apiJson, auth, checkedWorkspace, deltasSince, jsonBody, openDb, openServer, openStore, tempDir, withServer } from './server-harness.js';

/** @typedef {import('../../types/fork-domain.js').WorkspaceState} WorkspaceState */

await test('editWorkspace isolates failed drafts, preserves structural sharing, handles cycles/built-ins, and matches cloned SQLite deltas', () => {
  using stack = new DisposableStack();
  const initial = createDefaultState();
  required(initial.data.tasks[0]).subtasks = [{ id: 's', title: 'Review', done: false }];
  initial.data.notifs = Array.from({ length: 403 }, (_, i) => ({ id: `n${String(i)}`, at: i % 7, read: i % 2 === 0 }));
  initial.data.activity = Array.from({ length: 210 }, (_, i) => ({ id: `a${String(i)}`, at: i % 3 }));
  const before = structuredClone(initial);
  /** @param {WorkspaceState} draft */
  const edit = ({ data }) => {
    const task = required(data.tasks[0]);
    required(task.subtasks[0]).done = true;
    data.activity.unshift({ id: 'new', at: 2 });
    data.notifs.unshift({ id: 'notice', at: 6, read: false });
    required(data.notifs[2]).read = true;
    return task;
  };
  assert.throws(
    () =>
      editWorkspace(initial, draft => {
        edit(draft);
        draft.data.tasks.reverse();
        required(draft.data.tasks[0]).labels.push('test');
        throw new Error('rollback');
      }),
    /rollback/,
  );
  assert.deepEqual(initial, before);

  const { state, result } = editWorkspace(initial, edit);
  assert.equal(result, state.data.tasks[0]);
  assert.equal(state.data.projects, initial.data.projects);
  assert.equal(state.data.tasks[1], initial.data.tasks[1]);
  assert.equal(state.data.activity[1], initial.data.activity[0]);
  assert.equal(state.data.notifs[1], initial.data.notifs[0]);

  const cloned = structuredClone(initial);
  edit(cloned);
  assert.deepEqual(structuredClone(state), cloned);

  const dir = tempDir(stack);
  /** @param {string} name @param {WorkspaceState} next */
  function commit(name, next) {
    const db = openStore(stack, path.join(dir, name));
    const prev = db.commit(initial, { rev: 0, state: null });
    db.commit(next, prev);
    return { snapshot: db.read(), changes: db.changes(1, 2) };
  }
  assert.deepEqual(commit('shared.sqlite', state), commit('clone.sqlite', cloned));
  assert.deepEqual(initial, before);

  // Cycles in finish() and non-plain built-ins (Date) are preserved without crashing.
  const stamp = new Date('2026-01-01T00:00:00.000Z');
  /** @type {Record<string, unknown>} */
  const builtInState = { stamp, nested: { count: 1 } };
  const cyclicOut = editWorkspace(builtInState, () => {
    /** @type {Record<string, unknown>} */
    const cyclic = { name: 'loop' };
    cyclic['self'] = cyclic;
    return cyclic;
  });
  assert.equal(cyclicOut.state, builtInState);
  assert.equal(cyclicOut.state['stamp'], stamp);
  assert.equal(cyclicOut.result['self'], cyclicOut.result);
});

await test('SQLite commits only changed rows, rolls back failed writes with retry, and provides a restorable online backup', async () => {
  await using stack = new AsyncDisposableStack();
  const dir = tempDir(stack);
  const file = path.join(dir, 'state.sqlite');
  const full = createDefaultState();
  full.data.notifs.push({ id: 'n', snippet: 'a'.repeat(290), read: false, at: 3 });
  full.data.comments.push({ id: 'c', task: 't1', text: 'a'.repeat(290) });

  const srv1 = await openServer(stack, { dataFile: file, distDir: dir });
  assert.equal((await fetch(`${srv1.base}/api/status`)).status, 401);
  assert.equal((await fetch(`${srv1.base}/api/backup/sqlite`)).status, 401);

  const { blobId } = await jsonBody(
    await fetch(`${srv1.base}/api/blobs`, { method: 'POST', headers: { ...auth, 'content-type': 'image/png' }, body: Buffer.from('blob') }),
  );
  assert.ok(typeof blobId === 'string');
  full.data.files.push({ id: 'f', blobId });
  assert.equal((await apiJson(srv1.base, 'POST', 'sync', { baseRev: 0, state: full })).status, 200);
  assert.deepEqual((await apiJson(srv1.base, 'GET', 'status')).json, {
    rev: 1,
    initialized: true,
    storage: 'sqlite',
    idempotencyKeys: true,
    idempotencyReplayOnly: true,
    blobIds: [blobId],
  });
  const notice = required(full.data.notifs[0]);
  notice.snippet = string(notice.snippet).slice(0, 240);
  assert.deepEqual((await apiJson(srv1.base, 'GET', 'state')).json, { rev: 1, state: full });

  {
    using dbStack = new DisposableStack();
    const db = openDb(dbStack, file);
    assert.equal(required(db.prepare('PRAGMA journal_mode').get())['journal_mode'], 'wal');
    // Any rewrite of an unrelated task fails the transaction, even if its JSON was unchanged.
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(
        `CREATE TRIGGER untouched_${op} BEFORE ${op} ON tasks WHEN ${op === 'DELETE' ? 'OLD' : 'NEW'}.id='t2' BEGIN SELECT RAISE(ABORT,'untouched row'); END`,
      );
    }
    assert.equal((await apiJson(srv1.base, 'PATCH', 'tasks/t1', { title: 'One changed row' })).status, 200);
    const before = (await apiJson(srv1.base, 'GET', 'state')).json;
    db.exec("CREATE TRIGGER fail_log BEFORE INSERT ON rev_log BEGIN SELECT RAISE(ABORT,'disk write failed'); END");
    assert.equal((await apiJson(srv1.base, 'PATCH', 'tasks/t1', { title: 'Rolled back' })).status, 500);
    assert.deepEqual((await apiJson(srv1.base, 'GET', 'state')).json, before);
    db.exec('DROP TRIGGER fail_log');
    assert.equal((await apiJson(srv1.base, 'PATCH', 'tasks/t1', { title: 'Retried after rollback' })).status, 200);
  }

  const expected = (await apiJson(srv1.base, 'GET', 'state')).json;
  const response = await fetch(`${srv1.base}/api/backup/sqlite`, { headers: auth });
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.headers.get('content-type'), 'application/vnd.sqlite3');
  assert.equal(response.headers.get('x-gr8r-sha256'), createHash('sha256').update(bytes).digest('hex'));
  assert.equal(Number(required(response.headers.get('content-length'))), bytes.length);
  assert.equal(Number(required(response.headers.get('x-gr8r-rev'))), expected['rev']);
  await srv1.close();

  const srv2 = await openServer(stack, { dataFile: file, distDir: dir });
  assert.deepEqual((await apiJson(srv2.base, 'GET', 'state')).json, expected);
  await srv2.close();

  const copy = path.join(dir, 'restored.db');
  fs.writeFileSync(copy, bytes);
  const srv3 = await openServer(stack, { dataFile: copy, distDir: dir });
  assert.deepEqual((await apiJson(srv3.base, 'GET', 'state')).json, expected);
});

await test(
  'SQLite files, blob directories, and blob metadata start private and retain existing shared permissions',
  { skip: process.platform === 'win32' },
  async () => {
    await using stack = new AsyncDisposableStack();
    const dir = tempDir(stack);
    const dataFile = path.join(dir, 'state.sqlite');
    const first = await openServer(stack, { dataFile, distDir: dir });
    /** @param {string} base */
    const upload = async base => {
      const res = await fetch(`${base}/api/blobs`, { method: 'POST', headers: auth, body: 'contents' });
      assert.equal(res.ok, true);
      return string((await jsonBody(res))['blobId']);
    };
    const blobId = await upload(first.base);
    const blobs = path.join(dir, 'blobs');
    const metaFile = path.join(blobs, `${blobId}.json`);
    /** @param {string} file */
    const mode = file => fs.statSync(file).mode & 0o777;
    assert.deepEqual([mode(dataFile), mode(blobs), mode(path.join(blobs, blobId)), mode(metaFile)], [0o600, 0o700, 0o600, 0o600]);

    fs.chmodSync(metaFile, 0o644);
    assert.equal(await upload(first.base), blobId);
    const leases = parse(fs.readFileSync(metaFile, 'utf8'))['leases'];
    assert.ok(Array.isArray(leases));
    assert.equal(leases.length, 2);
    assert.equal(mode(metaFile), 0o644);

    await first.close();
    fs.chmodSync(dataFile, 0o640);
    fs.chmodSync(blobs, 0o750);
    await openServer(stack, { dataFile, distDir: dir });
    assert.equal(fs.readFileSync(path.join(blobs, blobId), 'utf8'), 'contents');
    assert.deepEqual([mode(dataFile), mode(blobs)], [0o640, 0o750]);
  },
);

await test('concurrent backup downloads share one snapshot and later requests make a fresh copy', async t => {
  const startupRead = t.mock.method(SqliteWorkspaceStore.prototype, 'read', { times: 1 });
  const { base, server } = await withServer(t);
  const store = required(startupRead.mock.calls[0]).this;
  assert.ok(store instanceof SqliteWorkspaceStore);
  const origBackupTo = store.backupTo.bind(store);
  /** @type {PromiseWithResolvers<void>} */
  const gate = Promise.withResolvers();
  const observed = t.mock.method(store, 'backupTo', async (/** @type {string} */ file) => {
    await gate.promise;
    return origBackupTo(file);
  });
  let requests = 0;
  server.on('request', () => {
    if (++requests === 2) {
      gate.resolve();
    }
  });
  const download = async () => {
    const r = await fetch(`${base}/api/backup/sqlite`, { headers: auth });
    assert.equal(r.status, 200);
    const bytes = Buffer.from(await r.arrayBuffer());
    assert.equal(createHash('sha256').update(bytes).digest('hex'), r.headers.get('x-gr8r-sha256'));
    return bytes;
  };
  const [a, b] = await Promise.all([download(), download()]);
  assert.deepEqual(a, b);
  assert.equal(observed.mock.callCount(), 1);
  assert.equal((await apiJson(base, 'POST', 'sync', { baseRev: 0, state: createDefaultState() })).status, 200);
  assert.equal(a.equals(await download()), false);
  assert.equal(observed.mock.callCount(), 2);
});

await test('lite state, ETags, gzip, Brotli quality 4, paged activity/inbox, and contiguous changes preserve full history', async t => {
  const { base } = await withServer(t);
  /** @param {string} route @param {Record<string, string>} [h] */
  const get = (route, h = {}) => fetch(`${base}/api${route}`, { headers: { ...auth, ...h } });

  const full = createDefaultState();
  full.data.activity = Array.from({ length: 250 }, (_, i) => ({ id: `a${String(i)}`, agent: i % 2 !== 0 ? 'worker' : 'other', project: 'p1', at: 500 - i }));
  full.data.notifs = Array.from({ length: 550 }, (_, i) => ({ id: `n${String(i)}`, at: 550 - i, read: i >= 350 }));
  required(full.data.tasks[0]).descMd = 'Full description';
  const data = { ...full.data, activityTotal: 0, notifTotal: 0, unreadInboxCount: 0 };
  assert.equal((await apiJson(base, 'POST', 'sync', { baseRev: 0, state: { ...full, data } })).status, 200);

  // Dynamic Brotli JSON responses use quality 4.
  /** @type {unknown} */
  const brRes = (await once(http.get(`${base}/api/state`, { headers: { ...auth, 'accept-encoding': 'br' } }), 'response'))[0];
  assert.ok(brRes instanceof http.IncomingMessage);
  assert.equal(brRes.headers['content-encoding'], 'br');
  const brBytes = await buffer(brRes);
  assert.equal(brBytes.equals(brotliCompressSync(brotliDecompressSync(brBytes), { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })), true);

  const response = await get('/state?lite=1', { 'accept-encoding': 'gzip' });
  assert.equal(response.headers.get('content-encoding'), 'gzip');
  assert.equal(response.headers.get('etag'), '"rev-1-lite"');
  const lite = await jsonBody(response);
  assert.deepEqual(lite['state'], liteState(full));
  assert.deepEqual(
    [
      lite['state'].data.activity.length,
      lite['state'].data.activityTotal,
      lite['state'].data.notifs.length,
      lite['state'].data.notifTotal,
      lite['state'].data.unreadInboxCount,
    ],
    [200, 250, 400, 550, 350],
  );
  assert.equal((await get('/state', { 'if-none-match': '"rev-1"' })).status, 304);
  assert.equal((await get('/state?lite=1', { 'if-none-match': 'W/"rev-1-lite"' })).status, 304);
  assert.deepEqual((await apiJson(base, 'GET', 'state')).json['state'], full);
  assert.deepEqual((await apiJson(base, 'GET', 'changes?since=1')).json, { rev: 1, noop: true });
  assert.deepEqual((await apiJson(base, 'GET', 'changes?since=0')).json, { rev: 1, reset: true });

  const filteredAct = (await apiJson(base, 'GET', 'activity?project=p1&agent=worker&offset=2&limit=2')).json;
  assert.equal(filteredAct['total'], 125);
  assert.deepEqual(
    rows(filteredAct['activity']).map(r => r['id']),
    ['a5', 'a7'],
  );

  const first = (await apiJson(base, 'GET', 'inbox')).json;
  assert.equal(rows(first['notifications']).length, 200);
  assert.equal(first['total'], 550);
  assert.equal(first['unreadCount'], 350);
  assert.deepEqual(first, (await apiJson(base, 'GET', 'inbox?offset=0&limit=200')).json);
  const second = (await apiJson(base, 'GET', 'inbox?offset=200')).json;
  const inboxPage = (await apiJson(base, 'GET', 'inbox?offset=400&limit=200')).json;
  assert.deepEqual(
    [first, second, inboxPage].flatMap(page => rows(page['notifications']).map(n => n['id'])),
    full.data.notifs.map(n => n.id),
  );
  assert.equal(rows(inboxPage['notifications']).length, 150);

  const summary = required(rows((await apiJson(base, 'GET', 'tasks?view=summary')).json['tasks'])[0]);
  assert.ok(!('desc' in summary) && !('descMarkdown' in summary) && !('descMd' in summary));
  assert.ok('descMarkdown' in required(rows((await apiJson(base, 'GET', 'tasks')).json['tasks'])[0]));

  assert.equal((await apiJson(base, 'PATCH', 'tasks/t1', { title: 'One new title' })).status, 200);
  assert.equal((await apiJson(base, 'PATCH', 'inbox/n0', { read: true })).status, 200);
  assert.equal((await apiJson(base, 'PATCH', 'inbox/n0', { read: true })).json['rev'], 3);

  const changes = (await apiJson(base, 'GET', 'changes?since=1')).json;
  const deltas = rows(changes['deltas']);
  assert.equal(deltas.length, 2);
  assert.deepEqual(
    rows(record(required(deltas[0])['upserts'])['tasks']).map(task => task['id']),
    ['t1'],
  );
  assert.deepEqual(applyDeltas(lite['state'], changes['deltas']), (await apiJson(base, 'GET', 'state?lite=1')).json['state']);

  const beforeEdit = (await apiJson(base, 'GET', 'state')).json;
  const original = checkedWorkspace(beforeEdit['state'], required(applyDeltas(full, changes['deltas'])));
  const editedFromBrowser = structuredClone(original);
  const browserTask = required(editedFromBrowser.data.tasks[0]);
  const nextUpdated = Date.now() + 60_000;
  browserTask.title = 'Browser task delta edit';
  browserTask.updated = nextUpdated;
  const patchResp = (
    await apiJson(base, 'PATCH', 'workspace?lite=1', {
      baseRev: beforeEdit['rev'],
      patch: diffWorkspacePatch(original, editedFromBrowser),
    })
  ).json;
  assert.equal(patchResp['merged'], false);
  const patchDeltas = rows(patchResp['deltas']);
  assert.equal(patchDeltas.length, 1);
  assert.ok(rows(record(required(patchDeltas[0])['upserts'])['projects']).some(p => p['id'] === 'p1' && p['last'] === nextUpdated));

  await apiJson(base, 'POST', 'sync', { baseRev: 4, state: full });
  assert.deepEqual((await apiJson(base, 'GET', 'changes?since=2')).json, { rev: 5, reset: true });
});

await test('inbox pages stay stable across unrelated task edits but detect notification changes', async t => {
  const { base } = await withServer(t);
  const full = createDefaultState();
  full.data.notifs = Array.from({ length: 5 }, (_, i) => ({ id: `n${String(i)}`, at: 5 - i, read: false }));
  let rev = numeric((await apiJson(base, 'POST', 'sync', { baseRev: 0, state: full })).json['rev']);
  /** @type {number[]} */
  const offsets = [];
  const all = await readAllInboxPages(async offset => {
    offsets.push(offset);
    if (offset !== 0) {
      const id = required(full.data.tasks[0]).id;
      const patch = { tasks: { updated: { [id]: { fields: { set: { title: `Edit ${String(rev)}` } } } } } };
      const edited = (await apiJson(base, 'PATCH', 'workspace', { baseRev: rev, patch })).json;
      assert.ok(typeof edited['rev'] === 'number' && edited['rev'] > rev);
      rev = edited['rev'];
    }
    const page = (await apiJson(base, 'GET', `inbox?limit=2&offset=${String(offset)}`)).json;
    return { rev: numeric(page['rev']), inboxRev: numeric(page['inboxRev']), total: numeric(page['total']), notifications: rows(page['notifications']) };
  });
  assert.deepEqual(offsets, [0, 2, 4]);
  assert.deepEqual(
    all.notifications.map(n => n['id']),
    full.data.notifs.map(n => n.id),
  );
  assert.equal((await apiJson(base, 'PATCH', 'inbox/n0', { read: true })).status, 200);
  assert.notEqual((await apiJson(base, 'GET', 'inbox')).json['inboxRev'], all.inboxRev);
});

await test('SqliteWorkspaceStore diffs plain-object metadata keys into compact metaPatched deltas', () => {
  using stack = new DisposableStack();
  const store = openStore(stack, path.join(tempDir(stack, 'gr8r-meta-patch-'), 'state.sqlite'));
  const watermarks = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`fitchmultz/repo#${String(i)}`, 1_700_000_000_000 + i]));
  const initial = createDefaultState();
  initial.data.prWatermarks = watermarks;
  const rev1 = store.commit(initial, { rev: 0, state: null });

  const beforeUpdate = structuredClone(rev1.state);
  const updated = structuredClone(rev1.state);
  required(updated.data.prWatermarks)['fitchmultz/repo#2000'] = 1_700_000_009_999;
  required(updated.data.prWatermarks)['fitchmultz/repo#0'] = 1_700_000_010_000;
  const rev2 = store.commit(updated, rev1);

  const row2 = store.db.prepare('SELECT delta_json FROM rev_log WHERE rev=?').get(rev2.rev);
  const deltaJson = string(required(row2)['delta_json']);
  assert.ok(deltaJson.length < 512, `expected compact delta, got ${String(deltaJson.length)} bytes`);
  const changes2 = deltasSince(store, rev1.rev, rev2.rev);
  assert.equal(required(changes2[0]).metaChanged, undefined);
  assert.deepEqual(required(changes2[0]).metaPatched, {
    'data.prWatermarks': { set: { 'fitchmultz/repo#0': 1_700_000_010_000, 'fitchmultz/repo#2000': 1_700_000_009_999 } },
  });
  assert.deepEqual(applyDeltas(beforeUpdate, changes2), rev2.state);
  assert.equal(required(beforeUpdate.data.prWatermarks)['fitchmultz/repo#2000'], undefined);

  const removed = structuredClone(rev2.state);
  delete required(removed.data.prWatermarks)['fitchmultz/repo#1'];
  removed.data['nestedMeta'] = { a: { x: 1 }, b: 2 };
  const rev3 = store.commit(removed, rev2);

  const nestedUpdated = structuredClone(rev3.state);
  record(nestedUpdated.data['nestedMeta'])['a'] = { x: 2 };
  const rev4 = store.commit(nestedUpdated, rev3);

  const reordered = structuredClone(rev4.state);
  reordered.data['nestedMeta'] = { b: 2, a: { x: 2 } };
  const rev5 = store.commit(reordered, rev4);

  const changes2to5 = deltasSince(store, rev2.rev, rev5.rev);
  assert.deepEqual(required(changes2to5[0]).metaPatched, { 'data.prWatermarks': { unset: ['fitchmultz/repo#1'] } });
  assert.deepEqual(required(changes2to5[0]).metaChanged, { 'data.nestedMeta': { a: { x: 1 }, b: 2 } });
  assert.deepEqual(required(changes2to5[1]).metaPatched, { 'data.nestedMeta': { set: { a: { x: 2 } } } });
  assert.equal(required(changes2to5[2]).metaPatched, undefined);
  assert.equal(required(changes2to5[2]).metaChanged, undefined);
  assert.deepEqual(applyDeltas(rev2.state, changes2to5), rev4.state);
  assert.deepEqual(store.read().state, rev5.state);

  const withProto = structuredClone(rev5.state);
  Object.defineProperty(record(withProto.data['nestedMeta']), '__proto__', { value: 42, enumerable: true, writable: true, configurable: true });
  const rev6 = store.commit(withProto, rev5);
  const changes6 = deltasSince(store, rev5.rev, rev6.rev);
  assert.deepEqual(required(changes6[0]).metaPatched, { 'data.nestedMeta': { set: { ['__proto__']: 42 } } });
  assert.deepEqual(applyDeltas(rev5.state, changes6), store.read().state);
  assert.equal(Object.hasOwn(record(required(applyDeltas(rev5.state, changes6)).data['nestedMeta']), '__proto__'), true);
  assert.equal('polluted' in {}, false);
});

await test('writeFileAtomic fsyncs both temp file and parent directory and tolerates directory EINVAL', t => {
  using stack = new DisposableStack();
  const dir = tempDir(stack);
  const target = path.join(dir, 'state.json');
  const fsyncSpy = t.mock.method(fs, 'fsyncSync');
  writeFileAtomic(target, '{"ok":true}', { mode: 0o600 });
  assert.equal(fs.readFileSync(target, 'utf8'), '{"ok":true}');
  assert.ok(fsyncSpy.mock.callCount() >= 2, 'expected fsync on both file and parent directory');
  fsyncSpy.mock.restore();

  const einvalTarget = path.join(dir, 'state-einval.json');
  const realFsync = fs.fsyncSync;
  let calls = 0;
  t.mock.method(fs, 'fsyncSync', (/** @type {number} */ fd) => {
    calls++;
    if (calls === 2) {
      throw Object.assign(new Error('invalid'), { code: 'EINVAL' });
    }
    realFsync(fd);
  });
  writeFileAtomic(einvalTarget, 'hello');
  assert.equal(fs.readFileSync(einvalTarget, 'utf8'), 'hello');
  assert.equal(calls, 2);
});

await test('SqliteWorkspaceStore sets PRAGMA user_version = 1 and resets cleanly on corrupt rev_log deltas', () => {
  using stack = new DisposableStack();
  const store = openStore(stack, path.join(tempDir(stack), 'migrate.sqlite'));
  assert.equal(store.db.prepare('PRAGMA user_version').get()?.['user_version'], 1);
  const c1 = store.commit(createDefaultState(), { rev: 0, state: null });
  const s2 = structuredClone(c1.state);
  createProject(s2.data, { key: 'MIG', name: 'Migrated' });
  const c2 = store.commit(s2, c1);
  assert.ok('deltas' in store.changes(1, c2.rev));
  store.db.prepare('UPDATE rev_log SET delta_json = ? WHERE rev = ?').run(JSON.stringify({ upserts: { evil_table: [{ id: 'x' }] } }), c2.rev);
  assert.deepEqual(store.changes(1, c2.rev), { rev: c2.rev, reset: true });
  store.db.prepare('UPDATE rev_log SET delta_json = ? WHERE rev = ?').run('{broken json', c2.rev);
  assert.deepEqual(store.changes(1, c2.rev), { rev: c2.rev, reset: true });
});
