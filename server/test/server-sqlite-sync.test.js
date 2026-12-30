import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buffer } from 'node:stream/consumers';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { createDefaultState } from '../../src/core/domain/base.js';
import { createProject } from '../../src/core/domain/projects.js';
import { createTask } from '../../src/core/domain/tasks.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { readAllInboxPages } from '../../src/core/inbox-pages.js';
import { applyDeltas } from '../../src/core/store.js';
import { writeFileAtomic } from '../atomic-file.js';
import { startServer } from '../server.js';
import { liteState } from '../sqlite-deltas.js';
import { SqliteWorkspaceStore } from '../store-sqlite.js';
import { editWorkspace } from '../workspace-draft.js';
import { numeric, parse, record, required, rows, string } from './json-helpers.js';
import { auth, checkedWorkspace, deltasSince, jsonBody, sqliteDir, withServer, workspaceData } from './server-harness.js';

/** @typedef {import('../../types/fork-domain.js').WorkspaceState} WorkspaceState */

await test('failed edits isolate nested data, and successful edits preserve untouched rows and SQLite deltas', t => {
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
  const dir = sqliteDir(t);
  /** @param {string} name @param {WorkspaceState} next */
  function commit(name, next) {
    const db = new SqliteWorkspaceStore(path.join(dir, name));
    try {
      const prev = db.commit(initial, { rev: 0, state: null });
      db.commit(next, prev);
      return { snapshot: db.read(), changes: db.changes(1, 2) };
    } finally {
      db.close();
    }
  }
  assert.deepEqual(commit('shared.sqlite', state), commit('clone.sqlite', cloned));
  assert.deepEqual(initial, before);
});

await test('SQLite commits only changed rows, rolls back failed writes, and provides a restorable online backup', async t => {
  const dir = sqliteDir(t),
    file = path.join(dir, 'state.sqlite');
  const full = createDefaultState();
  full.data.notifs.push({ id: 'n', snippet: 'a'.repeat(290), read: false, at: 3 });
  full.data.comments.push({ id: 'c', task: 't1', text: 'a'.repeat(290) });
  const opts = { token: 'secret', dataFile: file, distDir: dir };
  let srv = await startServer(opts);
  try {
    let base = `http://127.0.0.1:${String(srv.port)}/api`;
    assert.equal((await fetch(base + '/status')).status, 401);
    assert.equal((await fetch(base + '/backup/sqlite')).status, 401);
    /** @param {string} route */
    const get = async route => jsonBody(await fetch(base + route, { headers: auth }));
    const { blobId } = await jsonBody(
      await fetch(base + '/blobs', { method: 'POST', headers: { ...auth, 'content-type': 'image/png' }, body: Buffer.from('blob') }),
    );
    assert.ok(typeof blobId === 'string');
    full.data.files.push({ id: 'f', blobId });
    assert.equal(
      (
        await fetch(base + '/sync', {
          method: 'POST',
          headers: { ...auth, 'content-type': 'application/json' },
          body: JSON.stringify({ baseRev: 0, state: full }),
        })
      ).status,
      200,
    );
    assert.deepEqual(await get('/status'), {
      rev: 1,
      initialized: true,
      storage: 'sqlite',
      idempotencyKeys: true,
      idempotencyReplayOnly: true,
      blobIds: [blobId],
    });
    const notice = required(full.data.notifs[0]);
    notice.snippet = string(notice.snippet).slice(0, 240);
    assert.deepEqual(await get('/state'), { rev: 1, state: full });
    const db = new DatabaseSync(file);
    try {
      assert.equal(required(db.prepare('PRAGMA journal_mode').get())['journal_mode'], 'wal');
      // Any rewrite of an unrelated task fails the transaction, even if its JSON was unchanged.
      for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
        db.exec(
          `CREATE TRIGGER untouched_${op} BEFORE ${op} ON tasks WHEN ${op === 'DELETE' ? 'OLD' : 'NEW'}.id='t2' BEGIN SELECT RAISE(ABORT,'untouched row'); END`,
        );
      }
      /** @param {string} title */
      const patch = title =>
        fetch(base + '/tasks/t1', {
          method: 'PATCH',
          headers: auth,
          body: JSON.stringify({ title }),
        });
      assert.equal((await patch('One changed row')).status, 200);
      const before = await get('/state');
      db.exec("CREATE TRIGGER fail_log BEFORE INSERT ON rev_log BEGIN SELECT RAISE(ABORT,'disk write failed'); END");
      assert.equal((await patch('Rolled back')).status, 500);
      assert.deepEqual(await get('/state'), before);
      db.exec('DROP TRIGGER fail_log');
    } finally {
      db.close();
    }
    const expected = await get('/state');
    const response = await fetch(base + '/backup/sqlite', { headers: auth });
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.headers.get('content-type'), 'application/vnd.sqlite3');
    assert.equal(response.headers.get('x-gr8r-sha256'), createHash('sha256').update(bytes).digest('hex'));
    assert.equal(Number(required(response.headers.get('content-length'))), bytes.length);
    assert.equal(Number(required(response.headers.get('x-gr8r-rev'))), expected['rev']);
    await srv.close();
    srv = await startServer(opts);
    base = `http://127.0.0.1:${String(srv.port)}/api`;
    assert.deepEqual(await get('/state'), expected);
    const copy = path.join(dir, 'restored.db');
    fs.writeFileSync(copy, bytes);
    await srv.close();
    srv = await startServer({ ...opts, dataFile: copy });
    base = `http://127.0.0.1:${String(srv.port)}/api`;
    assert.deepEqual(await get('/state'), expected);
  } finally {
    await srv.close();
  }
});

await test('new SQLite files and blob directories are private without replacing existing installs', { skip: process.platform === 'win32' }, async t => {
  const { base, dataFile, tmp, close } = await withServer(t);
  const upload = await fetch(base + '/api/blobs', { method: 'POST', headers: auth, body: 'contents' });
  assert.equal(upload.ok, true);
  const { blobId } = await jsonBody(upload);
  assert.ok(typeof blobId === 'string');
  const blobs = path.join(tmp, 'blobs');
  /** @param {string} file */
  const mode = file => fs.statSync(file).mode & 0o777;
  assert.deepEqual([mode(dataFile), mode(blobs), mode(path.join(blobs, blobId))], [0o600, 0o700, 0o600]);
  await close();
  fs.chmodSync(dataFile, 0o640);
  fs.chmodSync(blobs, 0o750);
  const reopened = await startServer({ token: 'secret', dataFile });
  try {
    assert.equal(fs.readFileSync(path.join(blobs, blobId), 'utf8'), 'contents');
    assert.deepEqual([mode(dataFile), mode(blobs)], [0o640, 0o750]);
  } finally {
    await reopened.close();
  }
});

await test('blob metadata starts private and retains existing shared permissions on update', { skip: process.platform === 'win32' }, async t => {
  const { base, tmp } = await withServer(t);
  const upload = async () => {
    const response = await fetch(base + '/api/blobs', { method: 'POST', headers: auth, body: 'shared attachment' });
    assert.equal(response.ok, true);
    return string((await jsonBody(response))['blobId']);
  };
  const id = await upload();
  const file = path.join(tmp, 'blobs', `${id}.json`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.chmodSync(file, 0o644);
  assert.equal(await upload(), id);
  const leases = parse(fs.readFileSync(file, 'utf8'))['leases'];
  assert.ok(Array.isArray(leases));
  assert.equal(leases.length, 2);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
});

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
    const r = await fetch(base + '/api/backup/sqlite', { headers: auth });
    assert.equal(r.status, 200);
    const bytes = Buffer.from(await r.arrayBuffer());
    assert.equal(createHash('sha256').update(bytes).digest('hex'), r.headers.get('x-gr8r-sha256'));
    return bytes;
  };
  const [a, b] = await Promise.all([download(), download()]);
  assert.deepEqual(a, b);
  assert.equal(observed.mock.callCount(), 1);
  await fetch(base + '/api/sync', { method: 'POST', headers: auth, body: JSON.stringify({ baseRev: 0, state: createDefaultState() }) });
  assert.equal(a.equals(await download()), false);
  assert.equal(observed.mock.callCount(), 2);
});

await test('dynamic Brotli JSON responses use quality 4', async t => {
  const { base } = await withServer(t);
  await fetch(base + '/api/sync', { method: 'POST', headers: auth, body: JSON.stringify({ baseRev: 0, state: createDefaultState() }) });
  /** @type {unknown} */
  const res = (await once(http.get(base + '/api/state', { headers: { ...auth, 'accept-encoding': 'br' } }), 'response'))[0];
  assert.ok(res instanceof http.IncomingMessage);
  assert.equal(res.headers['content-encoding'], 'br');
  const bytes = await buffer(res);
  const expected = brotliCompressSync(brotliDecompressSync(bytes), { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } });
  assert.equal(bytes.equals(expected), true);
});

await test('lite state, ETags, gzip, paged activity and contiguous changes preserve full history', async t => {
  const dir = sqliteDir(t),
    srv = await startServer({ token: 'secret', dataFile: path.join(dir, 'state.sqlite') });
  try {
    const base = `http://127.0.0.1:${String(srv.port)}/api`;
    /** @param {string} route @param {Record<string,string>} [h] */
    const get = (route, h = {}) => fetch(base + route, { headers: { ...auth, ...h } });
    /** @param {string} route */
    const json = async route => jsonBody(await get(route));
    /** @param {string} route @param {string} method @param {unknown} body */
    const write = (route, method, body) => fetch(base + route, { method, headers: auth, body: JSON.stringify(body) });
    const full = createDefaultState();
    full.data.activity = Array.from({ length: 250 }, (_, i) => ({ id: 'a' + String(i), agent: i % 2 !== 0 ? 'worker' : 'other', project: 'p1', at: 500 - i }));
    full.data.notifs = Array.from({ length: 550 }, (_, i) => ({ id: 'n' + String(i), at: 550 - i, read: i >= 350 }));
    required(full.data.tasks[0]).descMd = 'Full description';
    const data = { ...full.data, activityTotal: 0, notifTotal: 0, unreadInboxCount: 0 };
    assert.equal((await write('/sync', 'POST', { baseRev: 0, state: { ...full, data } })).status, 200);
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
    assert.deepEqual((await json('/state'))['state'], full);
    assert.deepEqual(await json('/changes?since=1'), { rev: 1, noop: true });
    assert.deepEqual(await json('/changes?since=0'), { rev: 1, reset: true });
    const filteredAct = await json('/activity?project=p1&agent=worker&offset=2&limit=2');
    assert.equal(filteredAct['total'], 125);
    assert.deepEqual(
      rows(filteredAct['activity']).map(r => r['id']),
      ['a5', 'a7'],
    );
    const first = await json('/inbox');
    assert.equal(rows(first['notifications']).length, 200);
    assert.equal(first['total'], 550);
    assert.equal(first['unreadCount'], 350);
    assert.deepEqual(first, await json('/inbox?offset=0&limit=200'));
    const second = await json('/inbox?offset=200');
    const inboxPage = await json('/inbox?offset=400&limit=200');
    assert.deepEqual(
      [first, second, inboxPage].flatMap(page => rows(page['notifications']).map(n => n['id'])),
      full.data.notifs.map(n => n.id),
    );
    assert.equal(inboxPage['total'], 550);
    assert.equal(inboxPage['unreadCount'], 350);
    assert.equal(rows(inboxPage['notifications']).length, 150);
    const summary = required(rows((await json('/tasks?view=summary'))['tasks'])[0]);
    assert.ok(!('desc' in summary) && !('descMarkdown' in summary) && !('descMd' in summary));
    assert.ok('descMarkdown' in required(rows((await json('/tasks'))['tasks'])[0]));
    assert.equal((await write('/tasks/t1', 'PATCH', { title: 'One new title' })).status, 200);
    assert.equal((await write('/inbox/n0', 'PATCH', { read: true })).status, 200);
    assert.equal((await jsonBody(await write('/inbox/n0', 'PATCH', { read: true })))['rev'], 3);
    const changes = await json('/changes?since=1');
    const deltas = rows(changes['deltas']);
    assert.equal(deltas.length, 2);
    assert.deepEqual(
      rows(record(required(deltas[0])['upserts'])['tasks']).map(task => task['id']),
      ['t1'],
    );
    assert.deepEqual(applyDeltas(lite['state'], changes['deltas']), (await json('/state?lite=1'))['state']);
    const beforeEdit = await json('/state');
    const original = checkedWorkspace(beforeEdit['state'], required(applyDeltas(full, changes['deltas'])));
    const editedFromBrowser = structuredClone(original);
    const browserTask = required(editedFromBrowser.data.tasks[0]);
    const nextUpdated = Date.now() + 60_000;
    browserTask.title = 'Browser task delta edit';
    browserTask.updated = nextUpdated;
    const patchResp = await jsonBody(
      await write('/workspace?lite=1', 'PATCH', {
        baseRev: beforeEdit['rev'],
        patch: diffWorkspacePatch(original, editedFromBrowser),
      }),
    );
    assert.equal(patchResp['merged'], false);
    const patchDeltas = rows(patchResp['deltas']);
    assert.equal(patchDeltas.length, 1);
    assert.ok(rows(record(required(patchDeltas[0])['upserts'])['projects']).some(p => p['id'] === 'p1' && p['last'] === nextUpdated));
    await write('/sync', 'POST', { baseRev: 4, state: full });
    assert.deepEqual(await json('/changes?since=2'), { rev: 5, reset: true });
  } finally {
    await srv.close();
  }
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
  assert.equal((await fetch(base + '/api/sync', { method: 'POST', headers: auth, body: JSON.stringify({ baseRev: 0, state: full }) })).status, 200);
  for (const limit of [2, 1]) {
    const matches = await jsonBody(await fetch(base + `/api/search?q=needle&limit=${String(limit)}`, { headers: auth }));
    const keys = ['tasks', 'people', 'projects', 'docs', 'files', 'comments'];
    assert.deepEqual(
      keys.map(k => rows(matches[k]).length),
      keys.map(() => limit),
    );
  }
});

await test('inbox pages stay stable across unrelated task edits but detect notification changes', async t => {
  const { base } = await withServer(t);
  /** @param {string} route @param {string} [method] @param {unknown} [body] */
  const api = async (route, method = 'GET', body) => {
    const response = await fetch(base + '/api' + route, { method, headers: auth, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return jsonBody(response);
  };
  const full = createDefaultState();
  full.data.notifs = Array.from({ length: 15 }, (_, i) => ({ id: `n${String(i)}`, at: 15 - i, read: false }));
  let rev = numeric((await api('/sync', 'POST', { baseRev: 0, state: full }))['rev']);
  /** @type {number[]} */
  const offsets = [];
  const all = await readAllInboxPages(async offset => {
    offsets.push(offset);
    if (offset !== 0) {
      const id = required(full.data.tasks[0]).id;
      const patch = { tasks: { updated: { [id]: { fields: { set: { title: `Edit ${String(rev)}` } } } } } };
      const edited = await api('/workspace', 'PATCH', { baseRev: rev, patch });
      assert.ok(typeof edited['rev'] === 'number' && edited['rev'] > rev);
      rev = edited['rev'];
    }
    const page = await api(`/inbox?limit=1&offset=${String(offset)}`);
    return { rev: numeric(page['rev']), inboxRev: numeric(page['inboxRev']), total: numeric(page['total']), notifications: rows(page['notifications']) };
  });
  assert.deepEqual(
    offsets,
    full.data.notifs.map((_, i) => i),
  );
  assert.deepEqual(
    all.notifications.map(n => n['id']),
    full.data.notifs.map(n => n.id),
  );
  await api('/inbox/n0', 'PATCH', { read: true });
  assert.notEqual((await api('/inbox'))['inboxRev'], all.inboxRev);
});

await test('SqliteWorkspaceStore diffs plain-object metadata keys into compact metaPatched deltas', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-meta-patch-'));
  const store = new SqliteWorkspaceStore(path.join(dir, 'state.sqlite'));
  try {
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
      'data.prWatermarks': {
        set: { 'fitchmultz/repo#0': 1_700_000_010_000, 'fitchmultz/repo#2000': 1_700_000_009_999 },
      },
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
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('POST /api/sync validates baseRev, workspace collections, prefs, views, and collapsed strictly', async t => {
  const { base } = await withServer(t);
  /** @param {unknown} body */
  const postSync = body => fetch(base + '/api/sync', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const seed = createDefaultState();
  assert.equal((await postSync({ baseRev: 0, state: seed })).status, 200);
  const before = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
  for (const baseRev of [-1, 1.5, '1', null]) {
    assert.equal((await postSync({ baseRev, state: seed })).status, 400);
  }
  const invalidStates = [
    null,
    [],
    { ...seed, prefs: [] },
    { ...seed, prefs: 'bad' },
    { ...seed, views: [] },
    { ...seed, views: { v1: 'bad' } },
    { ...seed, views: parse('{"__proto__":{}}') },
    { ...seed, collapsed: 'yes' },
    { ...seed, data: { ...seed.data, members: [null] } },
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
    assert.equal((await postSync({ baseRev: before['rev'], state: bad })).status, 400);
  }
  assert.deepEqual(await jsonBody(await fetch(base + '/api/state', { headers: auth })), before);
});

await test('POST /api/sync accepts invited members with last: null and sparse snapshots without comments', async t => {
  const { base } = await withServer(t);
  /** @param {unknown} body */
  const postSync = body => fetch(base + '/api/sync', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const invited = createDefaultState();
  invited.data.members.push({ id: 'm_inv', name: 'Invited User', status: 'invited', last: null });
  const okInvited = await postSync({ baseRev: 0, state: invited });
  assert.equal(okInvited.status, 200);
  const afterInvited = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
  assert.equal(required(rows(workspaceData(afterInvited['state'])['members']).find(m => m['id'] === 'm_inv'))['last'], null);

  const badLast = structuredClone(invited);
  const badMember = badLast.data.members.find(m => m.id === 'm_inv');
  assert.ok(badMember);
  Reflect.set(badMember, 'last', 'yesterday');
  assert.equal((await postSync({ baseRev: afterInvited['rev'], state: badLast })).status, 400);

  const sparse = createDefaultState();
  assert.ok(Reflect.deleteProperty(sparse.data, 'comments'));
  const firstTask = required(sparse.data.tasks[0]);
  const okSparse = await postSync({ baseRev: afterInvited['rev'], state: sparse });
  assert.equal(okSparse.status, 200);
  const taskRes = await fetch(base + `/api/tasks/${firstTask.key}`, { headers: auth });
  assert.equal(taskRes.status, 200);
  assert.deepEqual((await jsonBody(taskRes))['comments'], []);
  const commentRes = await fetch(base + `/api/tasks/${firstTask.key}/comments`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'First comment after sparse sync' }),
  });
  assert.equal(commentRes.status, 201);
});

await test('writeFileAtomic fsyncs both the temp file descriptor and parent directory', t => {
  const dir = sqliteDir(t);
  const target = path.join(dir, 'state.json');
  const fsyncSpy = t.mock.method(fs, 'fsyncSync');
  writeFileAtomic(target, '{"ok":true}', { mode: 0o600 });
  assert.equal(fs.readFileSync(target, 'utf8'), '{"ok":true}');
  assert.ok(fsyncSpy.mock.callCount() >= 2, 'expected fsync on both file and parent directory');
});

await test('writeFileAtomic tolerates EINVAL on directory fsync without masking write success', t => {
  const dir = sqliteDir(t);
  const target = path.join(dir, 'state-einval.json');
  const realFsync = fs.fsyncSync;
  let calls = 0;
  t.mock.method(fs, 'fsyncSync', (/** @type {number} */ fd) => {
    calls++;
    if (calls === 2) {
      throw Object.assign(new Error('invalid'), { code: 'EINVAL' });
    }
    realFsync(fd);
  });
  writeFileAtomic(target, 'hello');
  assert.equal(fs.readFileSync(target, 'utf8'), 'hello');
  assert.equal(calls, 2);
});

await test('SqliteWorkspaceStore sets PRAGMA user_version = 1 and resets cleanly on corrupt rev_log deltas', t => {
  const store = new SqliteWorkspaceStore(path.join(sqliteDir(t), 'migrate.sqlite'));
  t.after(() => store.close());
  const ver = store.db.prepare('PRAGMA user_version').get();
  assert.equal(ver?.['user_version'], 1);
  const s1 = createDefaultState();
  const c1 = store.commit(s1, { rev: 0, state: null });
  const s2 = structuredClone(c1.state);
  createProject(s2.data, { key: 'MIG', name: 'Migrated' });
  const c2 = store.commit(s2, c1);
  assert.ok('deltas' in store.changes(1, c2.rev));
  // Corrupt delta_json with unknown table key must reset cleanly instead of returning partial deltas.
  store.db.prepare('UPDATE rev_log SET delta_json = ? WHERE rev = ?').run(JSON.stringify({ upserts: { evil_table: [{ id: 'x' }] } }), c2.rev);
  assert.deepEqual(store.changes(1, c2.rev), { rev: c2.rev, reset: true });
  // Corrupt JSON syntax in rev_log also resets cleanly.
  store.db.prepare('UPDATE rev_log SET delta_json = ? WHERE rev = ?').run('{broken json', c2.rev);
  assert.deepEqual(store.changes(1, c2.rev), { rev: c2.rev, reset: true });
});

await test('editWorkspace handles cycles in finish() and preserves non-plain built-in values', () => {
  const stamp = new Date('2026-01-01T00:00:00.000Z');
  /** @type {Record<string, unknown>} */
  const initial = { stamp, nested: { count: 1 } };
  const { state, result } = editWorkspace(initial, () => {
    /** @type {Record<string, unknown>} */
    const cyclic = { name: 'loop' };
    cyclic['self'] = cyclic;
    return cyclic;
  });
  assert.equal(state, initial);
  assert.equal(state['stamp'], stamp);
  assert.equal(result['self'], result);
});
