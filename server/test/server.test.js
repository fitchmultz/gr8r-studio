import { test } from 'node:test';
import assert from 'node:assert/strict';
import { numeric, parse, record, required, rows, string } from './json-helpers.js';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { setImmediate } from 'node:timers';
import { handleDomainApi } from '../api.js';
import { startServer } from '../server.js';
import { createHash, createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { buffer } from 'node:stream/consumers';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import {
  addComment,
  applyWorkspacePatch,
  createDefaultState,
  createProject,
  deleteTasks,
  diffWorkspacePatch,
  applyTaskPatch,
  createTask,
} from '../../src/core/domain.js';
import { IdempotencyConflictError, SqliteWorkspaceStore, StaleRevisionError, WORKSPACE_TABLES, liteState } from '../store-sqlite.js';
import { editWorkspace } from '../workspace-draft.js';
import { readAllInboxPages } from '../../src/core/inbox-pages.js';
import {
  S,
  adoptDeltas,
  adoptSyncedState,
  appendFeedPage,
  applyDeltas,
  captureTaskRemoval,
  getEditBase,
  getPendingSave,
  getSyncedBase,
  hydrate,
  rebasePendingSave,
  save,
  setColdWorkspace,
  unreadNotifCount,
} from '../../src/core/store.js';

/** @typedef {import('../../types/fork-domain.js').WorkspaceState} WorkspaceState */
/** @typedef {import('node:test').TestContext} TestContext */

/** @param {Response} response */
async function jsonBody(response) {
  return record(await response.json());
}

/** @param {string} dataFile */
function storedState(dataFile) {
  const store = new SqliteWorkspaceStore(dataFile);
  try {
    return required(store.read().state);
  } finally {
    store.close();
  }
}

/** @param {unknown} actual @param {WorkspaceState} expected */
function checkedWorkspace(actual, expected) {
  assert.deepEqual(actual, expected);
  return actual;
}

/** @param {unknown} state */
function workspaceData(state) {
  return record(record(state).data);
}

/** @param {net.Server} server */
function boundPort(server) {
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return address.port;
}

/** @param {SqliteWorkspaceStore} store @param {number} since @param {number} rev */
function deltasSince(store, since, rev) {
  const changes = store.changes(since, rev);
  assert.ok('deltas' in changes);
  return changes.deltas;
}

/** @param {string} marker */
const markedState = marker => ({ data: { tasks: [{ id: 't1', title: marker }] }, prefs: {}, views: {}, collapsed: false });

/** @param {TestContext} t @param {Partial<Parameters<typeof startServer>[0]>} [opts] */
async function withServer(t, opts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-test-'));
  const srv = await startServer({ token: 'secret', dataFile: path.join(tmp, 'state.sqlite'), distDir: tmp, ...opts });
  t.after(async () => {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { ...srv, tmp, base: `http://127.0.0.1:${String(srv.port)}` };
}
const auth = { authorization: 'Bearer secret' };

/** @param {TestContext} t */
function sqliteDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-sqlite-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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
      assert.equal(required(db.prepare('PRAGMA journal_mode').get()).journal_mode, 'wal');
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
    assert.equal(Number(required(response.headers.get('x-gr8r-rev'))), expected.rev);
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
    return string((await jsonBody(response)).blobId);
  };
  const id = await upload();
  const file = path.join(tmp, 'blobs', `${id}.json`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.chmodSync(file, 0o644);
  assert.equal(await upload(), id);
  const leases = parse(fs.readFileSync(file, 'utf8')).leases;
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
    assert.deepEqual(lite.state, liteState(full));
    assert.deepEqual(
      [
        lite.state.data.activity.length,
        lite.state.data.activityTotal,
        lite.state.data.notifs.length,
        lite.state.data.notifTotal,
        lite.state.data.unreadInboxCount,
      ],
      [200, 250, 400, 550, 350],
    );
    assert.equal((await get('/state', { 'if-none-match': '"rev-1"' })).status, 304);
    assert.equal((await get('/state?lite=1', { 'if-none-match': 'W/"rev-1-lite"' })).status, 304);
    assert.deepEqual((await json('/state')).state, full);
    assert.deepEqual(await json('/changes?since=1'), { rev: 1, noop: true });
    assert.deepEqual(await json('/changes?since=0'), { rev: 1, reset: true });
    const filteredAct = await json('/activity?project=p1&agent=worker&offset=2&limit=2');
    assert.equal(filteredAct.total, 125);
    assert.deepEqual(
      rows(filteredAct.activity).map(r => r.id),
      ['a5', 'a7'],
    );
    const first = await json('/inbox');
    assert.equal(rows(first.notifications).length, 200);
    assert.equal(first.total, 550);
    assert.equal(first.unreadCount, 350);
    assert.deepEqual(first, await json('/inbox?offset=0&limit=200'));
    const second = await json('/inbox?offset=200');
    const inboxPage = await json('/inbox?offset=400&limit=200');
    assert.deepEqual(
      [first, second, inboxPage].flatMap(page => rows(page.notifications).map(n => n.id)),
      full.data.notifs.map(n => n.id),
    );
    assert.equal(inboxPage.total, 550);
    assert.equal(inboxPage.unreadCount, 350);
    assert.equal(rows(inboxPage.notifications).length, 150);
    const summary = required(rows((await json('/tasks?view=summary')).tasks)[0]);
    assert.ok(!('desc' in summary) && !('descMarkdown' in summary) && !('descMd' in summary));
    assert.ok('descMarkdown' in required(rows((await json('/tasks')).tasks)[0]));
    assert.equal((await write('/tasks/t1', 'PATCH', { title: 'One new title' })).status, 200);
    assert.equal((await write('/inbox/n0', 'PATCH', { read: true })).status, 200);
    assert.equal((await jsonBody(await write('/inbox/n0', 'PATCH', { read: true }))).rev, 3);
    const changes = await json('/changes?since=1');
    const deltas = rows(changes.deltas);
    assert.equal(deltas.length, 2);
    assert.deepEqual(
      rows(record(required(deltas[0]).upserts).tasks).map(task => task.id),
      ['t1'],
    );
    assert.deepEqual(applyDeltas(lite.state, changes.deltas), (await json('/state?lite=1')).state);
    const beforeEdit = await json('/state');
    const original = checkedWorkspace(beforeEdit.state, required(applyDeltas(full, changes.deltas)));
    const editedFromBrowser = structuredClone(original);
    const browserTask = required(editedFromBrowser.data.tasks[0]);
    const nextUpdated = Date.now() + 60_000;
    browserTask.title = 'Browser task delta edit';
    browserTask.updated = nextUpdated;
    const patchResp = await jsonBody(
      await write('/workspace?lite=1', 'PATCH', {
        baseRev: beforeEdit.rev,
        patch: diffWorkspacePatch(original, editedFromBrowser),
      }),
    );
    assert.equal(patchResp.merged, false);
    const patchDeltas = rows(patchResp.deltas);
    assert.equal(patchDeltas.length, 1);
    assert.ok(rows(record(required(patchDeltas[0]).upserts).projects).some(p => p.id === 'p1' && p.last === nextUpdated));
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
  let rev = numeric((await api('/sync', 'POST', { baseRev: 0, state: full })).rev);
  /** @type {number[]} */
  const offsets = [];
  const all = await readAllInboxPages(async offset => {
    offsets.push(offset);
    if (offset !== 0) {
      const id = required(full.data.tasks[0]).id;
      const patch = { tasks: { updated: { [id]: { fields: { set: { title: `Edit ${String(rev)}` } } } } } };
      const edited = await api('/workspace', 'PATCH', { baseRev: rev, patch });
      assert.ok(typeof edited.rev === 'number' && edited.rev > rev);
      rev = edited.rev;
    }
    const page = await api(`/inbox?limit=1&offset=${String(offset)}`);
    return { rev: numeric(page.rev), inboxRev: numeric(page.inboxRev), total: numeric(page.total), notifications: rows(page.notifications) };
  });
  assert.deepEqual(
    offsets,
    full.data.notifs.map((_, i) => i),
  );
  assert.deepEqual(
    all.notifications.map(n => n.id),
    full.data.notifs.map(n => n.id),
  );
  await api('/inbox/n0', 'PATCH', { read: true });
  assert.notEqual((await api('/inbox')).inboxRev, all.inboxRev);
});

await test('blob GET and HEAD share size and ETag; conditional GET skips the body', async t => {
  const { base } = await withServer(t);
  const bytes = Buffer.alloc(100_000, 21);
  const { blobId } = await jsonBody(await fetch(base + '/api/blobs', { method: 'POST', headers: { ...auth, 'content-type': 'image/png' }, body: bytes }));
  assert.ok(typeof blobId === 'string');
  const url = base + '/api/blobs/' + blobId;
  const head = await fetch(url, { method: 'HEAD', headers: auth });
  assert.equal(head.headers.get('etag'), `"${blobId}"`);
  assert.equal(Number(required(head.headers.get('content-length'))), bytes.length);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const get = await fetch(url, { headers: auth });
  assert.equal(get.headers.get('content-encoding'), null);
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes);
  const cached = await fetch(url, { headers: { ...auth, 'if-none-match': required(head.headers.get('etag')) } });
  assert.equal(cached.status, 304);
  assert.equal((await cached.arrayBuffer()).byteLength, 0);
});

await test('undoing a task deletion restores its comment and dependency without reverting concurrent tasks', () => {
  hydrate(createDefaultState());
  const d = S.data,
    a = required(d.tasks[0]),
    b = required(d.tasks[1]);
  b.deps = [a.id];
  d.comments.push({ id: 'comment', task: a.id, text: 'Keep this' });
  const finish = captureTaskRemoval([a.id]);
  deleteTasks(d, [a.id]);
  const undo = finish();
  applyTaskPatch(d, b, { status: 'done' });
  const c = createTask(d, { project: a.project, title: 'Added from another device' });
  undo();
  assert.ok(d.tasks.some(t => t.id === a.id));
  assert.deepEqual(b.deps, [a.id]);
  assert.equal(b.status, 'done');
  assert.ok(d.tasks.some(t => t.id === c.id));
  assert.equal(required(d.comments.find(r => r.id === 'comment')).task, a.id);
});

await test('rebasing a rejected save preserves local edits, later clicks, and the server’s new records', () => {
  const original = createDefaultState();
  adoptSyncedState(7, original);
  required(S.data.tasks[0]).title = 'Offline edit';
  save();
  const base = required(getSyncedBase());
  required(S.data.tasks[1]).fav = true;
  save();
  const remote = structuredClone(original);
  const added = createTask(remote.data, { project: 'p1', title: 'Remote task' });
  rebasePendingSave(8, remote, base);
  const retry = required(getPendingSave());
  assert.equal(retry.rev, 8);
  assert.equal(required(retry.data.tasks.find(t => t.id === 't1')).title, 'Offline edit');
  assert.equal(required(retry.data.tasks.find(t => t.id === 't2')).fav, true);
  assert.ok(retry.data.tasks.some(t => t.id === added.id));
  assert.deepEqual(getSyncedBase(), remote);
});

await test('cold-boot offline edits rebase against editBase without deleting server seed or remote records, and paged feeds backfill cleanly', ctx => {
  hydrate(null);
  setColdWorkspace();
  const localProj = createProject(S.data, { name: 'Offline Ops', key: 'OFF' });
  const localTask = createTask(S.data, { project: localProj.id, title: 'Created before initial pull' });
  save();
  const remote = createDefaultState();
  const remoteTask = createTask(remote.data, { project: 'p1', title: 'Created on another device' });
  rebasePendingSave(8, remote, required(getEditBase()));
  const retry = required(getPendingSave());
  assert.ok(retry.data.projects.some(p => p.id === 'p1'));
  assert.ok(retry.data.projects.some(p => p.id === localProj.id));
  assert.ok(retry.data.tasks.some(t => t.id === remoteTask.id));
  assert.ok(retry.data.tasks.some(t => t.id === localTask.id));

  adoptSyncedState(9, {
    ...remote,
    data: {
      ...remote.data,
      notifs: [{ id: 'n1', at: 20, read: false, text: 'recent', snippet: '' }],
      notifTotal: 2,
      unreadInboxCount: 350,
    },
  });
  assert.equal(unreadNotifCount(), 350);
  appendFeedPage('notifs', [{ id: 'n0', at: 10, read: true, text: 'older', snippet: '' }], { notifTotal: 2, unreadInboxCount: 350 });
  assert.deepEqual(
    S.data.notifs.map(n => n.id),
    ['n1', 'n0'],
  );

  // Backfilling a page while an unsynced pendingSave is queued must also update pendingSave so push() never emits `notifs.deleted`.
  required(S.data.tasks[0]).title = 'Pending local edit during feed load-more';
  save();
  appendFeedPage('notifs', [{ id: 'n_older', at: 5, read: true, text: 'archive', snippet: '' }], { notifTotal: 3, unreadInboxCount: 350 });
  const pendingPatch = diffWorkspacePatch(required(getSyncedBase()), required(getPendingSave()));
  assert.equal(pendingPatch.notifs, undefined);

  // Driving offset paging from a 1,000-row liteState across an intervening SqliteWorkspaceStore delta preserves m399 and terminates cleanly.
  const thousand = createDefaultState();
  thousand.data.notifs = Array.from({ length: 1000 }, (_, i) => ({ id: 'm' + String(i), at: 1000 - i, read: i >= 500, text: 't', snippet: '' }));
  const feedDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-feed-delta-'));
  const loadedCount = () => S.data.notifs.length;
  const feedStore = new SqliteWorkspaceStore(path.join(feedDbDir, 'state.sqlite'));
  try {
    const rev1 = feedStore.commit(thousand, { rev: 0, state: null }, { isFullSync: true });
    adoptSyncedState(rev1.rev, liteState(rev1.state));
    assert.equal(loadedCount(), 400);
    appendFeedPage('notifs', rev1.state.data.notifs.slice(400, 600), { notifTotal: 1000, unreadInboxCount: 500 });
    assert.equal(loadedCount(), 600);
    const nextState = structuredClone(rev1.state);
    nextState.data.notifs.unshift({ id: 'm_new', at: 2000, read: false, text: 'live', snippet: '' });
    const rev2 = feedStore.commit(nextState, rev1);
    adoptDeltas(rev2.rev, deltasSince(feedStore, 1, 2));
    assert.equal(loadedCount(), 601);
    assert.ok(S.data.notifs.some(n => n.id === 'm399'));
    while (loadedCount() < required(S.data.notifTotal)) {
      const offset = loadedCount();
      const page = rev2.state.data.notifs.slice(offset, offset + 200);
      assert.ok(page.length > 0);
      appendFeedPage('notifs', page, { notifTotal: 1001, unreadInboxCount: 501 });
    }
    assert.equal(loadedCount(), 1001);
    assert.ok(S.data.notifs.some(n => n.id === 'm350'));
    assert.ok(S.data.notifs.some(n => n.id === 'm399'));
    assert.ok(S.data.notifs.some(n => n.id === 'm499'));

    // Interleaved fetch: a page fetched at rev 2 before rev 3 evicts the 400th row is rejected as stale, so refetching at rev 3 preserves m398.
    adoptSyncedState(rev2.rev, liteState(rev2.state));
    const staleRev2Page = rev2.state.data.notifs.slice(400, 600);
    const nextState3 = structuredClone(rev2.state);
    nextState3.data.notifs.unshift({ id: 'm_newer', at: 3000, read: false, text: 'live2', snippet: '' });
    const rev3 = feedStore.commit(nextState3, rev2);
    adoptDeltas(rev3.rev, deltasSince(feedStore, 2, 3));
    assert.equal(appendFeedPage('notifs', staleRev2Page, { notifTotal: 1001, unreadInboxCount: 501 }, rev2.rev), false);
    assert.equal(S.data.notifTotal, 1002);
    while (required(getSyncedBase()).data.notifs.length < required(S.data.notifTotal)) {
      const offset = required(getSyncedBase()).data.notifs.length;
      const page = rev3.state.data.notifs.slice(offset, offset + 200);
      assert.equal(appendFeedPage('notifs', page, { notifTotal: 1002, unreadInboxCount: 502 }, rev3.rev), true);
    }
    assert.equal(loadedCount(), 1002);
    assert.ok(S.data.notifs.some(n => n.id === 'm398'));
    assert.ok(S.data.notifs.some(n => n.id === 'm399'));

    // Rebasing a backfilled client with two queued saves onto a truncated liteState leaves no hole and terminates cleanly.
    adoptSyncedState(rev1.rev, liteState(rev1.state));
    appendFeedPage('notifs', rev1.state.data.notifs.slice(400, 600), { notifTotal: 1000, unreadInboxCount: 500 }, rev1.rev);
    S.data.tasks = [createTask(S.data, { project: createProject(S.data, { name: 'P', key: 'PP' }).id, title: 'Save 1' })];
    save();
    const p1 = required(getPendingSave());
    required(S.data.tasks[0]).title = 'Save 2';
    save();
    appendFeedPage('notifs', rev1.state.data.notifs.slice(600, 800), { notifTotal: 1000, unreadInboxCount: 500 }, rev1.rev);
    const serverMerged = structuredClone(rev1.state);
    serverMerged.data.projects = structuredClone(S.data.projects);
    serverMerged.data.tasks = structuredClone(p1.data.tasks);
    rebasePendingSave(2, liteState(serverMerged), p1);
    assert.equal(required(S.data.tasks[0]).title, 'Save 2');
    assert.equal(loadedCount(), 400);
    assert.deepEqual(S.data.notifs, liteState(serverMerged).data.notifs);
    while (required(getSyncedBase()).data.notifs.length < required(S.data.notifTotal)) {
      const offset = required(getSyncedBase()).data.notifs.length;
      const page = serverMerged.data.notifs.slice(offset, offset + 200);
      assert.ok(page.length > 0);
      appendFeedPage('notifs', page, { notifTotal: 1000, unreadInboxCount: 500 }, 2);
    }
    assert.equal(loadedCount(), 1000);
    assert.ok(S.data.notifs.some(n => n.id === 'm400'));
    assert.ok(S.data.notifs.some(n => n.id === 'm599'));

    // PATCH-created notification (`applyWorkspacePatch` `notifs.created`) arrives on a backfilled lite client and paging terminates cleanly.
    adoptSyncedState(rev1.rev, liteState(rev1.state));
    appendFeedPage('notifs', rev1.state.data.notifs.slice(400, 600), { notifTotal: 1000, unreadInboxCount: 500 }, rev1.rev);
    const patchDraft = structuredClone(rev1.state);
    applyWorkspacePatch(patchDraft, { notifs: { created: [{ id: 'n_patch_new', at: 4000, read: false, text: 'assigned you', snippet: '' }] } });
    const patchStore = new SqliteWorkspaceStore(':memory:');
    ctx.after(() => patchStore.close());
    const seed = patchStore.commit(rev1.state, patchStore.read(), { isFullSync: true });
    const revPatch = patchStore.commit(patchDraft, seed);
    adoptDeltas(revPatch.rev, deltasSince(patchStore, seed.rev, revPatch.rev));
    assert.equal(required(S.data.notifs[0]).id, 'n_patch_new');
    assert.equal(loadedCount(), 601);
    const sortedPatchServer = [...revPatch.state.data.notifs].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    while (required(getSyncedBase()).data.notifs.length < required(S.data.notifTotal)) {
      const offset = required(getSyncedBase()).data.notifs.length;
      const page = sortedPatchServer.slice(offset, offset + 200);
      assert.ok(page.length > 0);
      appendFeedPage('notifs', page, { notifTotal: 1001, unreadInboxCount: 501 }, revPatch.rev);
    }
    assert.equal(loadedCount(), 1001);
    assert.ok(S.data.notifs.some(n => n.id === 'n_patch_new'));
    assert.ok(S.data.notifs.some(n => n.id === 'm399'));
  } finally {
    feedStore.close();
    fs.rmSync(feedDbDir, { recursive: true, force: true });
  }
});

await test('rejects requests without a valid token', async t => {
  const { base } = await withServer(t);
  assert.equal((await fetch(base + '/api/state')).status, 401);
  assert.equal((await fetch(base + '/api/state', { headers: { authorization: 'Bearer wrong' } })).status, 401);
});

await test('serves the runtime token to unauthenticated clients', async t => {
  const { base } = await withServer(t);
  const r = await fetch(base + '/api/config');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal((await jsonBody(r)).token, 'secret');
});

await test('a fresh server starts empty', async t => {
  const { base } = await withServer(t);
  const j = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
  assert.deepEqual(j, { rev: 0, state: null });
});

await test('accepts a push at the current revision and returns the next one', async t => {
  const { base } = await withServer(t);
  const push = await fetch(base + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 0, state: markedState('first') }),
  });
  assert.equal(push.status, 200);
  assert.equal((await jsonBody(push)).rev, 1);
  const j = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
  assert.equal(j.rev, 1);
  assert.equal(required(rows(workspaceData(j.state).tasks)[0]).title, 'first');
});

await test('a failed disk write keeps the last saved state and revision', async t => {
  const { base, dataFile } = await withServer(t);
  /** @param {number} baseRev @param {string} title */
  const send = (baseRev, title) =>
    fetch(base + '/api/sync', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRev, state: markedState(title) }),
    });
  assert.equal((await send(0, 'saved')).status, 200);
  const db = new DatabaseSync(dataFile);
  try {
    db.exec("CREATE TRIGGER fail_sync BEFORE INSERT ON rev_log BEGIN SELECT RAISE(ABORT,'disk write failed'); END");
    assert.equal((await send(1, 'not saved')).status, 500);
    const current = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
    assert.deepEqual(current, { rev: 1, state: markedState('saved') });
    db.exec('DROP TRIGGER fail_sync');
  } finally {
    db.close();
  }
  assert.equal((await send(1, 'retried')).status, 200);
  assert.equal((await jsonBody(await fetch(base + '/api/state', { headers: auth }))).rev, 2);
});

await test('an unreadable workspace prevents startup instead of starting empty', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-unreadable-'));
  const dataFile = path.join(tmp, 'state.sqlite');
  const first = await startServer({ token: 'secret', dataFile, distDir: tmp });
  try {
    assert.equal(
      (
        await fetch(`http://127.0.0.1:${String(first.port)}/api/sync`, {
          method: 'POST',
          headers: { ...auth, 'content-type': 'application/json' },
          body: JSON.stringify({ baseRev: 0, state: markedState('kept') }),
        })
      ).status,
      200,
    );
    await first.close();
    fs.chmodSync(dataFile, 0o000);
    await assert.rejects(
      async () => {
        const unexpected = await startServer({ token: 'secret', dataFile, distDir: tmp });
        await unexpected.close();
      },
      { code: 'ERR_SQLITE_ERROR' },
    );
  } finally {
    fs.chmodSync(dataFile, 0o600);
    if (first.server.listening) {
      await first.close();
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('rejects a stale push with the current state', async t => {
  const { base } = await withServer(t);
  /** @param {unknown} body */
  const send = body => fetch(base + '/api/sync', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await send({ baseRev: 0, state: markedState('first') });
  const stale = await send({ baseRev: 0, state: markedState('stale') });
  assert.equal(stale.status, 409);
  const j = await jsonBody(stale);
  assert.equal(j.rev, 1);
  assert.equal(required(rows(workspaceData(j.state).tasks)[0]).title, 'first');
  const ok = await send({ baseRev: 1, state: markedState('second') });
  assert.equal((await jsonBody(ok)).rev, 2);
});

await test('rejects a malformed state and preserves existing rows and revision across restart', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-malformed-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dataFile = path.join(tmp, 'state.sqlite');
  let srv = await startServer({ token: 'secret', dataFile, distDir: tmp });
  try {
    const base = `http://127.0.0.1:${String(srv.port)}`;
    /** @param {unknown} body */
    const postSync = body =>
      fetch(base + '/api/sync', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await postSync({ baseRev: 0, state: { data: {} } })).status, 400);
    const seed = createDefaultState();
    assert.equal((await postSync({ baseRev: 0, state: seed })).status, 200);
    const before = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
    const badProjects = structuredClone(before.state);
    workspaceData(badProjects).projects = {};
    assert.equal((await postSync({ baseRev: before.rev, state: badProjects })).status, 400);
    const badFiles = structuredClone(before.state);
    workspaceData(badFiles).files = 'not-an-array';
    assert.equal((await postSync({ baseRev: before.rev, state: badFiles })).status, 400);
    for (const table of WORKSPACE_TABLES) {
      for (const row of [null, {}, [], { id: 1 }, { id: '' }, { id: '  ' }]) {
        const data = { tasks: [], [table]: [row] };
        assert.equal((await postSync({ baseRev: before.rev, state: { data } })).status, 400, JSON.stringify(data));
      }
    }
    assert.deepEqual(await jsonBody(await fetch(base + '/api/state', { headers: auth })), before);
    await srv.close();
    srv = await startServer({ token: 'secret', dataFile, distDir: tmp });
    assert.deepEqual(await jsonBody(await fetch(`http://127.0.0.1:${String(srv.port)}/api/state`, { headers: auth })), before);
  } finally {
    await srv.close();
  }
});

for (const code of ['ERR_SOCKET_BAD_PORT', 'EADDRINUSE']) {
  await test(`listen failure rejects and closes SQLite on ${code}`, { timeout: 3000 }, async t => {
    const port = code === 'EADDRINUSE' ? (await withServer(t)).port : -1;
    const dataFile = path.join(sqliteDir(t), 'state.sqlite');
    await assert.rejects(startServer({ token: 'secret', port, dataFile }), { code });
    assert.ok(fs.existsSync(dataFile));
    assert.ok(!fs.existsSync(`${dataFile}-wal`));
  });
}

await test('concurrent and repeated close calls share a single SQLite shutdown', async t => {
  const srv = await startServer({ token: 'secret', dataFile: path.join(sqliteDir(t), 'state.sqlite') });
  const closing = srv.close();
  assert.equal(srv.close(), closing);
  await closing;
  assert.equal(srv.close(), closing);
  assert.ok(!fs.existsSync(`${srv.dataFile}-wal`));
});

await test('embedded server shutdown bounds the drain of an unfinished POST', { timeout: 8000 }, async t => {
  const srv = await startServer({ token: 'secret', dataFile: path.join(sqliteDir(t), 'state.sqlite') });
  const req = http.request(`http://127.0.0.1:${String(srv.port)}/api/sync`, {
    method: 'POST',
    headers: { ...auth, Expect: '100-continue', 'Content-Length': 2 },
  });
  t.after(() => {
    req.destroy();
  });
  const disconnected = once(req, 'error');
  req.write('{');
  await once(req, 'continue');
  await srv.close();
  /** @type {unknown} */
  const err = (await disconnected)[0];
  assert.ok(err instanceof Error && 'code' in err);
  assert.equal(err.code, 'ECONNRESET');
  assert.ok(!fs.existsSync(`${srv.dataFile}-wal`));
});

/** @param {TestContext} t */
async function startStandaloneServer(t, requestedPort = 0) {
  const distDir = sqliteDir(t);
  const dataFile = path.join(sqliteDir(t), 'state.sqlite');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], {
    env: { ...process.env, GR8R_TOKEN: 'secret', HOST: '127.0.0.1', PORT: String(requestedPort), GR8R_DATA: dataFile, DIST: distDir },
  });
  /** @type {Promise<unknown[]>} */
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    await exited;
  });
  /** @type {unknown[]} */
  const [ready, signal] = await Promise.race([once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) }), exited]);
  if (!Buffer.isBuffer(ready)) {
    throw new Error(`Server exited before readiness: ${String(signal ?? ready)}`);
  }
  const port = required(/localhost:(\d+)/.exec(String(ready))?.[1]);
  assert.ok(fs.existsSync(`${dataFile}-wal`));
  return { child, exited, dataFile, distDir, base: `http://127.0.0.1:${port}` };
}

await test('standalone server startup rejects when the requested port is occupied', { timeout: 5000 }, async t => {
  await using probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  await assert.rejects(startStandaloneServer(t, boundPort(probe)), /exited before readiness/);
});

for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT'])) {
  await test(`standalone server ends SSE and closes SQLite on ${signal}`, { timeout: 5000, skip: process.platform === 'win32' }, async t => {
    const { child, exited, dataFile, base } = await startStandaloneServer(t);
    const events = await fetch(`${base}/api/events`, { headers: auth });
    assert.equal(events.status, 200);
    child.kill(signal);
    assert.deepEqual(await exited, [0, null]);
    assert.match(await events.text(), /^event: rev/);
    assert.ok(!fs.existsSync(`${dataFile}-wal`));
  });
}

await test('standalone server closes SQLite on SIGTERM despite a stalled POST', { timeout: 9000, skip: process.platform === 'win32' }, async t => {
  const { child, exited, dataFile, base } = await startStandaloneServer(t);
  const req = http.request(`${base}/api/sync`, { method: 'POST', headers: { ...auth, Expect: '100-continue', 'Content-Length': 2 } });
  t.after(() => {
    req.destroy();
  });
  const disconnected = once(req, 'error');
  req.write('{');
  await once(req, 'continue'); // The server has accepted the headers and is waiting for the rest of the body.
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
  /** @type {unknown} */
  const err = (await disconnected)[0];
  assert.ok(err instanceof Error && 'code' in err);
  assert.equal(err.code, 'ECONNRESET');
  assert.ok(!fs.existsSync(`${dataFile}-wal`));
});

await test('late GET /api/events during shutdown returns 503 and lets close() complete', { timeout: 5000 }, async t => {
  const dir = sqliteDir(t);
  const srv = await startServer({ token: 'secret', dataFile: path.join(dir, 'state.sqlite'), distDir: dir });
  const sseSock = net.connect(srv.port, '127.0.0.1');
  t.after(async () => {
    sseSock.destroy();
    if (srv.server.listening) {
      await srv.close();
    }
  });
  await once(sseSock, 'connect');
  // Start GET /api/events headers before close() so the socket is non-idle, then finish headers after shutdown begins.
  sseSock.write('GET /api/events HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  await delay(20);
  const closingPromise = srv.close();
  /** @type {Promise<string>} */
  const sseHeaders = new Promise((resolve, reject) => {
    let raw = '';
    /** @param {Buffer} chunk */
    const onData = chunk => {
      raw += chunk.toString('utf8');
      const idx = raw.indexOf('\r\n\r\n');
      if (idx !== -1) {
        sseSock.off('data', onData);
        resolve(raw.slice(0, idx));
      }
    };
    sseSock.on('data', onData);
    sseSock.once('end', () => resolve(raw));
    sseSock.once('error', reject);
  });
  sseSock.write('Authorization: Bearer secret\r\n\r\n');
  const headers = await sseHeaders;
  assert.match(headers, /^HTTP\/1\.1 503 /);
  assert.match(headers, /connection: close/i);
  await closingPromise;
  assert.equal(srv.server.listening, false);
});

await test('keeps state across a restart', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-restart-'));
  const dataFile = path.join(tmp, 'state.sqlite');
  const first = await startServer({ token: 'secret', dataFile, distDir: tmp });
  await fetch(`http://127.0.0.1:${String(first.port)}/api/sync`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 0, state: markedState('kept') }),
  });
  await first.close();
  const second = await startServer({ token: 'secret', dataFile, distDir: tmp });
  t.after(async () => {
    await second.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const j = await jsonBody(await fetch(`http://127.0.0.1:${String(second.port)}/api/state`, { headers: auth }));
  assert.equal(j.rev, 1);
  assert.equal(required(rows(workspaceData(j.state).tasks)[0]).title, 'kept');
});

await test('serves the built app with a hash-routing fallback', async t => {
  const root = sqliteDir(t);
  const tmp = path.join(root, 'dist');
  fs.mkdirSync(path.join(tmp, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(root, 'dist-evil'));
  fs.writeFileSync(path.join(root, 'dist-evil', 'x.txt'), 'outside');
  fs.writeFileSync(path.join(tmp, 'index.html'), '<!doctype html><title>gr8r</title>');
  fs.writeFileSync(path.join(tmp, 'assets', 'app.js'), 'console.log(1)');
  const { base } = await withServer(t, { distDir: tmp });
  const index = await fetch(base + '/');
  assert.equal(index.status, 200);
  assert.equal(index.headers.get('cache-control'), 'no-store');
  assert.match(await index.text(), /gr8r/);
  const asset = await fetch(base + '/assets/app.js');
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
  const fallback = await fetch(base + '/anything/else');
  assert.match(await fallback.text(), /gr8r/);
  assert.equal((await fetch(base + '/', { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(base + '/assets/app.js', { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(base + '/assets/missing.js')).status, 404);
  assert.equal((await fetch(base + '/missing.js')).status, 404);
  assert.equal((await fetch(base + '/%2e%2e%2fdist-evil/x.txt')).status, 403);
});

await test('a malformed request path gets 400 and the server keeps serving', async t => {
  const tmp = sqliteDir(t);
  fs.writeFileSync(path.join(tmp, 'index.html'), '<!doctype html><title>gr8r</title>');
  const { base } = await withServer(t, { distDir: tmp });
  assert.equal((await fetch(base + '/%')).status, 400);
  /** @type {string} */
  const raw = await new Promise((resolve, reject) => {
    const sock = net.connect(Number(new URL(base).port), '127.0.0.1', () => sock.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    let data = '';
    sock.on('data', (/** @type {Buffer} */ c) => {
      data += c.toString();
    });
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
  });
  assert.match(raw, /^HTTP\/1\.1 400/);
  assert.match(await (await fetch(base + '/')).text(), /gr8r/);
});

await test('the CLI requires a token and honors GR8R_DATA, DIST and PORT', async t => {
  const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');
  const noToken = spawn(process.execPath, [serverPath], { env: { ...process.env, GR8R_TOKEN: '' } });
  assert.equal((await once(noToken, 'exit'))[0], 1);

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = boundPort(probe);
  await probe[Symbol.asyncDispose]();
  const { base, dataFile, distDir } = await startStandaloneServer(t, port);
  assert.equal(new URL(base).port, String(port));
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>cli</title>');
  assert.match(await (await fetch(base + '/')).text(), /cli/);
  const push = await fetch(base + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 0, state: markedState('cli') }),
  });
  assert.equal(push.status, 200);
  assert.ok(fs.existsSync(dataFile), 'state written at GR8R_DATA');
});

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
  assert.equal(ws0.json.rev, 0);
  assert.equal(ws0.json.initialized, false);
  // Reading /api/workspace does not mutate an uninitialized server.
  assert.deepEqual(await jsonBody(await fetch(base + '/api/state', { headers: auth })), { rev: 0, state: null });

  const createdProj = await call('POST', '/api/projects', { name: 'Pi Durable', key: 'PID', status: 'active' });
  assert.equal(createdProj.status, 201);
  assert.equal(createdProj.json.rev, 1);
  assert.equal(record(createdProj.json.project).key, 'PID');
  // A project created without a target date keeps none instead of an invented deadline.
  assert.equal(record(createdProj.json.project).due, null);

  const batch = await call('POST', '/api/tasks', {
    project: 'PID',
    tasks: [
      { title: 'Slice 1', priority: 'high', assignee: 'me', labels: ['backend'], desc: '#### Goal\n\nShip **UsageDoc**.' },
      { title: 'Slice 2', priority: 'medium', deps: ['PID-201'] },
    ],
  });
  assert.equal(batch.status, 201);
  assert.equal(batch.json.rev, 2);
  assert.deepEqual(
    rows(batch.json.tasks).map(x => x.key),
    ['PID-201', 'PID-202'],
  );
  assert.deepEqual(required(rows(batch.json.tasks)[1]).depKeys, ['PID-201']);

  // Optional ifRev guard rejects stale mutations without touching state.
  const stale = await call('PATCH', '/api/tasks/PID-201', { ifRev: 1, status: 'done' });
  assert.equal(stale.status, 409);

  // Subtasks, comments, and task patches advance revision atomically.
  const sub = await call('POST', '/api/tasks/PID-201/subtasks', { title: 'Add projection', note: 'Include child runs' });
  assert.equal(sub.status, 201);
  const sid = string(record(sub.json.subtask).id);

  const doneSub = await call('PATCH', `/api/tasks/PID-201/subtasks/${sid}`, { done: true });
  assert.equal(doneSub.status, 200);
  assert.equal(record(doneSub.json.task).subtaskDoneCount, 1);

  const cmt = await call('POST', '/api/tasks/PID-201/comments', { text: 'PR #42 merged and verified live' });
  assert.equal(cmt.status, 201);

  const detail = await call('GET', '/api/tasks/pid-201');
  assert.equal(detail.status, 200);
  assert.equal(record(detail.json.task).descMarkdown, '#### Goal\n\nShip **UsageDoc**.');
  assert.equal(rows(detail.json.comments).length, 1);
  assert.ok(rows(detail.json.activity).length >= 3);

  const promoted = await call('POST', `/api/tasks/PID-201/subtasks/${sid}/promote`, {});
  assert.equal(promoted.status, 201);
  assert.equal(record(promoted.json.task).key, 'PID-203');
  assert.equal(record(promoted.json.parentTask).subtaskCount, 0);

  // Atomic PATCH /tasks/:ref with comment bumps rev once, records a completion receipt without routine agent inbox noise, and validates empty comments.
  const badComment = await call('PATCH', '/api/tasks/PID-202', { status: 'done', comment: '   ' });
  assert.equal(badComment.status, 400);
  assert.equal(badComment.json.error, 'Comment text cannot be empty');

  const revBeforePatch = (await call('GET', '/api/tasks/PID-202')).json.rev;
  const atomicDone = await fetch(base + '/api/tasks/PID-202', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:atomic-worker' },
    body: JSON.stringify({ status: 'done', comment: 'Merged PR #77 and verified' }),
  });
  assert.equal(atomicDone.status, 200);
  const atomicJson = await jsonBody(atomicDone);
  assert.equal(atomicJson.rev, numeric(revBeforePatch) + 1);
  const atomicTask = record(atomicJson.task);
  const atomicReceipt = record(atomicTask.receipt);
  assert.equal(atomicTask.status, 'done');
  assert.equal(atomicTask.commentCount, 1);
  assert.equal(atomicReceipt.summary, 'Merged PR #77 and verified');
  assert.equal(atomicReceipt.agent, 'pi:atomic-worker');
  assert.equal(record(atomicJson.comment).text, 'Merged PR #77 and verified');
  const pid202Inbox = await call('GET', `/api/inbox?task=PID-202`);
  assert.equal(rows(pid202Inbox.json.notifications).length, 0);

  // needsOwner + comment in one PATCH emits a single blocker notification with the comment snippet.
  const atomicBlocker = await fetch(base + '/api/tasks/PID-203', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:atomic-worker' },
    body: JSON.stringify({ status: 'progress', needsOwner: true, comment: 'Need API key rotation sign-off' }),
  });
  assert.equal(atomicBlocker.status, 200);
  const pid203Inbox = await call('GET', '/api/inbox?task=PID-203');
  const blockers = rows(pid203Inbox.json.notifications);
  assert.equal(blockers.length, 1);
  const blocker = required(blockers[0]);
  assert.equal(blocker.type, 'blocker');
  assert.equal(blocker.snippet, 'Need API key rotation sign-off');

  const wsForMember = await call('GET', '/api/workspace');
  await call('PATCH', '/api/workspace', {
    baseRev: wsForMember.json.rev,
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
    rows(pid204Inbox.json.notifications).map(n => [n.type, n.snippet]),
    [
      ['comment', 'Please review the handoff diff'],
      ['assign', ''],
    ],
  );

  // POST /api/tasks accepts `dep` / `addDeps` (array or CSV string) just like PATCH /api/tasks/:ref.
  const depCreate = await call('POST', '/api/tasks', { project: 'PID', title: 'REST dep alias create', dep: 'PID-204' });
  assert.equal(depCreate.status, 201);
  assert.deepEqual(record(depCreate.json.task).depKeys, ['PID-204']);

  // When a status+comment PATCH's comment will NOT push its own notification (e.g. push_mention === false on an @owner comment,
  // or non-agent member commenting on a task not assigned to owner), the status update notification is preserved with the comment snippet.
  await call('PATCH', '/api/workspace', {
    baseRev: depCreate.json.rev,
    patch: { notifPrefs: { set: { push_mention: false }, deleted: [] } },
  });
  const mentionMutedDone = await fetch(base + `/api/tasks/${string(record(depCreate.json.task).key)}`, {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ by: 'm2', status: 'done', comment: '@Mitch finished and verified' }),
  });
  assert.equal(mentionMutedDone.status, 200);
  const mutedInbox = await call('GET', `/api/inbox?task=${string(record(depCreate.json.task).key)}`);
  assert.deepEqual(
    rows(mutedInbox.json.notifications).map(n => [n.type, n.text, n.snippet]),
    [['update', 'completed', '@Mitch finished and verified']],
  );
  const latestWs = await call('GET', '/api/workspace');
  await call('PATCH', '/api/workspace', {
    baseRev: latestWs.json.rev,
    patch: {
      notifPrefs: { set: { push_mention: true }, deleted: [] },
    },
  });

  const nonAgentOther = await call('POST', '/api/tasks', { project: 'PID', title: 'Other member task', assignee: 'm2' });
  const otherDone = await call('PATCH', `/api/tasks/${string(record(nonAgentOther.json.task).key)}`, {
    by: 'm2',
    status: 'done',
    comment: 'All green from teammate',
  });
  assert.equal(otherDone.status, 200);
  const otherInbox = await call('GET', `/api/inbox?task=${string(record(nonAgentOther.json.task).key)}`);
  assert.deepEqual(
    rows(otherInbox.json.notifications).map(n => [n.type, n.text, n.snippet]),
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
  assert.equal(claimSecondJson.rev, claimFirstJson.rev);
  assert.equal(record(claimSecondJson.task).claimedAt, record(claimFirstJson.task).claimedAt);
  assert.equal(record(claimSecondJson.task).updated, record(claimFirstJson.task).updated);

  const search = await call('GET', '/api/search?q=UsageDoc');
  assert.equal(search.status, 200);
  assert.deepEqual(
    rows(search.json.tasks).map(x => x.key),
    ['PID-201'],
  );

  const act = await call('GET', '/api/activity?project=PID&limit=5');
  assert.equal(act.status, 200);
  assert.equal(rows(act.json.activity).length, 5);

  assert.equal((await call('DELETE', `/api/tasks/PID-201/comments/${string(record(cmt.json.comment).id)}`)).status, 200);
  assert.equal((await call('DELETE', '/api/tasks/PID-201')).status, 200);
  // Deleting PID-201 cascades out of PID-202 deps.
  const t202 = await call('GET', '/api/tasks/PID-202');
  assert.deepEqual(record(t202.json.task).deps, []);
});

/** @param {string} base @param {string} route @param {unknown} body @param {string} key @param {string} [method] @param {Record<string, string>} [headers] */
async function keyedWrite(base, route, body, key, method = 'POST', headers = {}) {
  const response = await fetch(base + '/api/' + route, {
    method,
    headers: { ...auth, 'content-type': 'application/json', 'Idempotency-Key': key, ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, replay: response.headers.get('x-idempotent-replay'), json: await jsonBody(response) };
}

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
  assert.equal(first.json.rev, 2);
  const replay = { ...first, replay: 'true' };
  assert.deepEqual(await keyedWrite(server.base, 'tasks', newTask, 'new-task'), replay);
  await server.close();
  const reopened = await withServer(t, { dataFile: server.dataFile });
  assert.deepEqual(await keyedWrite(reopened.base, 'tasks', newTask, 'new-task'), replay);
  const list = await jsonBody(await fetch(reopened.base + '/api/tasks?project=PID', { headers: auth }));
  assert.equal(list.rev, 2);
  assert.deepEqual(
    rows(list.tasks).map(task => task.id),
    [record(first.json.task).id],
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
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth }))).rev, 2);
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
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth }))).rev, 1);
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
  assert.equal(first.json.rev, 4);
  const saves = t.mock.method(SqliteWorkspaceStore.prototype, 'saveIdempotency');
  const repeat = () => keyedWrite(base, route, claim, 'same');
  const [unchanged, replay] = await concurrentWrites(server, repeat, repeat);
  assert.equal(saves.mock.callCount(), 1);
  assert.equal(unchanged.status, 200);
  assert.equal(unchanged.json.rev, first.json.rev);
  assert.equal(unchanged.replay, null);
  assert.deepEqual(replay, { ...unchanged, replay: 'true' });
  const task = await jsonBody(await fetch(base + '/api/tasks/PID-201', { headers: auth }));
  assert.equal(task.rev, 4);
  assert.equal(rows(task.comments).length, 1);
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
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth }))).rev, 2);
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
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth }))).rev, 1);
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
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth }))).rev, 1);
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
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth }))).rev, 2);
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
  const remove = () => keyedWrite(base, `docs/${string(record(created.json.doc).id)}`, {}, 'delete', 'DELETE');
  const deleted = await remove();
  assert.equal(deleted.status, 200);
  assert.deepEqual(await remove(), { ...deleted, replay: 'true' });
  assert.deepEqual(await put(), { ...created, replay: 'true' });
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth }))).rev, 3);
});

await test('keyed lite workspace patches replay the delta generated by their own transaction', async t => {
  const { base, dataFile } = await withProject(t);
  const created = await keyedWrite(base, 'tasks', newTask, 'new-task');
  const baseRev = numeric(created.json.rev);
  const id = string(record(created.json.task).id);
  const before = storedState(dataFile);
  const after = structuredClone(before);
  const task = required(after.data.tasks.find(item => item.id === id));
  task.title = 'Changed once';
  task.updated = Date.now() + 60_000;
  const body = { baseRev, patch: diffWorkspacePatch(before, after) };
  const patch = () => keyedWrite(base, 'workspace?lite=1', body, 'patch', 'PATCH');
  const first = await patch();
  assert.equal(first.status, 200);
  assert.equal(first.json.rev, baseRev + 1);
  assert.equal(rows(first.json.deltas).length, 1);
  assert.deepEqual(await patch(), { ...first, replay: 'true' });
});

await test('keyed task batches discard failed drafts, then commit and replay all edits in one revision', async t => {
  const { base } = await withProject(t);
  await keyedWrite(base, 'tasks', { tasks: [newTask, { ...newTask, title: 'Second' }] }, 'tasks');
  /** @param {string} second */
  const batch = second => keyedWrite(base, 'tasks', { refs: ['PID-201', second], patch: { status: 'done', comment: 'Done', ifRev: 2 } }, 'batch', 'PATCH');
  const failure = await batch('missing');
  assert.equal(failure.status, 404);
  assert.equal(failure.json.failedRef, 'missing');
  assert.deepEqual(failure.json.results, []);
  const before = await jsonBody(await fetch(base + '/api/tasks/PID-201', { headers: auth }));
  assert.equal(before.rev, 2);
  assert.equal(record(before.task).status, 'todo');
  assert.deepEqual(before.comments, []);
  const success = await batch('PID-202');
  assert.equal(success.status, 200);
  assert.equal(success.json.rev, 3);
  assert.deepEqual(
    rows(success.json.results).map(item => item.rev),
    [3, 3],
  );
  assert.deepEqual(await batch('PID-202'), { ...success, replay: 'true' });
  for (const ref of ['PID-201', 'PID-202']) {
    const after = await jsonBody(await fetch(base + '/api/tasks/' + ref, { headers: auth }));
    assert.equal(after.rev, 3);
    assert.equal(record(after.task).status, 'done');
    assert.equal(rows(after.comments).length, 1);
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
  assert.equal(batch.json.rev, 4);
  const items = rows(batch.json.results);
  assert.equal(record(required(items[0]).task).childDoneCount, 1);
  for (const [index, ref] of refs.entries()) {
    const after = await jsonBody(await fetch(base + '/api/tasks/' + ref, { headers: auth }));
    const item = required(items[index]);
    assert.equal(after.rev, batch.json.rev);
    assert.equal(item.rev, batch.json.rev);
    assert.deepEqual(item.task, after.task);
    assert.deepEqual(item.comment, required(rows(after.comments)[0]));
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
    assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth }))).rev, 1);
    assert.deepEqual(db.prepare('SELECT count(*) AS n FROM tasks').get(), before);
    db.exec('DROP TRIGGER fail_receipt');
    const retry = await keyedWrite(base, 'tasks', newTask, 'retry');
    assert.equal(retry.status, 201);
    assert.equal(retry.json.rev, 2);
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
  t.mock.method(store, 'resolveIdempotency', (/** @type {import('../store-sqlite.js').IdempotencyRequest} */ request) => {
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
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth }))).rev, first.json.rev);
  assert.equal(peer.read().rev, first.json.rev);
});

const peerTask = { project: 'AA', title: 'Peer write', needsOwner: true, agent: 'pi:peer' };

/** @param {TestContext} t */
async function withPeer(t) {
  const local = await withServer(t);
  assert.equal((await keyedWrite(local.base, 'projects', { key: 'AA', name: 'Alpha' }, 'alpha')).status, 201);
  const peer = await withServer(t, { dataFile: local.dataFile });
  const receipt = await keyedWrite(peer.base, 'tasks', peerTask, 'peer');
  assert.equal(receipt.status, 201);
  assert.equal(record(receipt.json.task).key, 'AA-201');
  await peer.close();
  return { ...local, receipt };
}

/** @param {string} base */
async function verifyPeerRefresh(base) {
  const status = await jsonBody(await fetch(base + '/api/status', { headers: auth }));
  assert.equal(status.rev, 2);
  const inbox = await jsonBody(await fetch(base + '/api/inbox', { headers: auth }));
  assert.equal(inbox.inboxRev, 2);
  assert.equal(rows(inbox.notifications)[0]?.type, 'blocker');
  const next = await keyedWrite(base, 'tasks', { ...peerTask, title: 'Local write' }, 'local');
  assert.equal(next.status, 201);
  assert.equal(next.json.rev, 3);
  assert.equal(record(next.json.task).key, 'AA-202');
  const list = await jsonBody(await fetch(base + '/api/tasks?project=AA', { headers: auth }));
  assert.deepEqual(new Set(rows(list.tasks).map(task => task.key)), new Set(['AA-201', 'AA-202']));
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
        (/** @type {import('../store-sqlite.js').IdempotencyRequest} */ request) => {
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
        assert.equal(record(result.json.task).key, 'AA-201');
      }
      await verifyPeerRefresh(base);
    });
  }
}

await test('reads see peer commits without a local write or replay', async t => {
  const { base } = await withPeer(t);
  const changes = await jsonBody(await fetch(base + '/api/changes?since=1', { headers: auth }));
  assert.equal(changes.rev, 2);
  assert.equal(rows(changes.deltas).length, 1);
  await verifyPeerRefresh(base);
});

await test('unkeyed claim-next sees a peer-added task instead of returning an empty result', async t => {
  const { base } = await withPeer(t);
  const body = JSON.stringify({ project: 'AA', agent: 'pi:claimer' });
  const claim = await jsonBody(await fetch(base + '/api/tasks/claim-next', { method: 'POST', headers: auth, body }));
  assert.equal(record(claim.task).key, 'AA-201');
  assert.equal(claim.rev, 3);
});

await test('an empty unkeyed workspace patch returns the peer revision without committing', async t => {
  const { base } = await withPeer(t);
  const body = JSON.stringify({ baseRev: 1, patch: {} });
  const result = await jsonBody(await fetch(base + '/api/workspace', { method: 'PATCH', headers: auth, body }));
  assert.equal(result.rev, 2);
  assert.equal(result.merged, true);
  assert.ok(rows(workspaceData(result.state).tasks).some(task => task.key === 'AA-201'));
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
  assert.equal(created.json.rev, 3);
  assert.equal(record(created.json.task).key, 'AA-202');
  assert.deepEqual(revision.get(), before);
});

await test('a keyed claim-next retries an empty draft and replays the peer-added task', async t => {
  const { base } = await withPeer(t);
  const saves = t.mock.method(SqliteWorkspaceStore.prototype, 'saveIdempotency');
  const claim = () => keyedWrite(base, 'tasks/claim-next', { project: 'AA', agent: 'pi:claimer' }, 'claim');
  const claimed = await claim();
  assert.equal(claimed.status, 200);
  assert.equal(claimed.json.rev, 3);
  assert.equal(record(claimed.json.task).key, 'AA-201');
  assert.ok(required(saves.mock.calls[0]).error instanceof StaleRevisionError);
  assert.deepEqual(await claim(), { ...claimed, replay: 'true' });
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth }))).rev, 3);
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
  assert.equal(miss.json.code, 'idempotency_miss');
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
  assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth }))).rev, 3);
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
  assert.deepEqual(await jsonBody(sync), { error: 'Workspace changed concurrently; retry' });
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
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM idempotency_keys').get()?.n, 4000);
  assert.equal(store.getIdempotency('project'), undefined);
  assert.ok(store.getIdempotency('1'));
  const list = await jsonBody(await fetch(base + '/api/tasks?project=PID', { headers: auth }));
  assert.equal(list.rev, 2);
  assert.equal(rows(list.tasks).length, 1);
});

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
    assert.equal(list.rev, 1);
    assert.equal(rows(list.tasks).length, 0);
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
  assert.equal(body.error, 'conflict');
  assert.equal(body.rev, 2);
  assert.equal(body.failedRef, 'AA-202');
  assert.deepEqual(
    rows(body.results).map(result => [record(result.task).key, result.rev]),
    [['AA-201', 1]],
  );
});

await test('a disconnected batch stops before writing the remaining tasks', async () => {
  const responses = await interruptBatch((_, res) => {
    res.destroyed = true;
  });
  assert.deepEqual(responses, []);
});

await test('streams revision events over GET /api/events for both domain mutations and /api/sync', async t => {
  const { base } = await withServer(t);
  assert.equal((await fetch(base + '/api/events')).status, 401);

  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const streamRes = await fetch(base + '/api/events', { headers: auth, signal: ctrl.signal });
  assert.equal(streamRes.status, 200);
  assert.match(required(streamRes.headers.get('content-type')), /^text\/event-stream/);

  const reader = required(streamRes.body).getReader();
  const dec = new TextDecoder();
  let buf = '';
  const nextRev = async () => {
    for (;;) {
      const idx = buf.indexOf('\n\n');
      if (idx !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = frame.split('\n').find(l => l.startsWith('data:'));
        if (dataLine !== undefined) {
          return parse(dataLine.slice(5).trim()).rev;
        }
      }
      const chunk = await reader.read();
      if (chunk.done) {
        throw new Error('SSE stream ended unexpectedly');
      }
      assert.ok(chunk.value instanceof Uint8Array);
      buf += dec.decode(chunk.value, { stream: true }).replace(/\r/g, '');
    }
  };

  assert.equal(await nextRev(), 0);

  await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Live SSE', key: 'SSE' }),
  });
  assert.equal(await nextRev(), 1);

  await fetch(base + '/api/tasks', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'SSE', title: 'Instant tab update' }),
  });
  assert.equal(await nextRev(), 2);

  // Idempotent re-claim skips commitState and emits no SSE rev frame.
  await fetch(base + '/api/tasks/SSE-201/claim', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:sse-worker' },
    body: JSON.stringify({}),
  });
  assert.equal(await nextRev(), 3);
  const noopClaim = await jsonBody(
    await fetch(base + '/api/tasks/SSE-201/claim', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:sse-worker' },
      body: JSON.stringify({}),
    }),
  );
  assert.equal(noopClaim.rev, 3);
  await fetch(base + '/api/tasks', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'SSE', title: 'After noop claim' }),
  });
  assert.equal(await nextRev(), 4);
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
  assert.equal(record(detail.project).archived, true);
  assert.equal(record(detail.project).taskCount, 2);
  assert.equal(rows(detail.tasks).length, 2);

  const scoped = await jsonBody(await fetch(base + '/api/tasks?project=LEG', { headers: auth }));
  assert.equal(rows(scoped.tasks).length, 2);

  const globalDefault = await jsonBody(await fetch(base + '/api/tasks', { headers: auth }));
  assert.equal(
    rows(globalDefault.tasks).some(task => task.projectKey === 'LEG'),
    false,
  );

  const globalAll = await jsonBody(await fetch(base + '/api/tasks?archived=ALL', { headers: auth }));
  assert.equal(rows(globalAll.tasks).filter(task => task.projectKey === 'LEG').length, 2);
});

/** @param {number} port @param {string} pathname @param {http.OutgoingHttpHeaders} [headers] */
async function rawGet(port, pathname, headers = {}) {
  const req = http.get({ host: '127.0.0.1', port, path: pathname, headers });
  /** @type {unknown} */
  const res = (await once(req, 'response'))[0];
  assert.ok(res instanceof http.IncomingMessage);
  return { status: res.statusCode, json: parse((await buffer(res)).toString('utf8')) };
}

await test('gates /api/config token bootstrap to loopback and private Tailscale routes, and verifies tokens via /api/auth', async t => {
  const { port, base } = await withServer(t);

  // Private Tailscale Serve route (Tailscale-User-Login + tailnet CGNAT IP) receives bootstrap token.
  const tsServe = await rawGet(port, '/api/config', {
    host: 'm1-mbp.tail854973.ts.net:8443',
    'tailscale-user-login': 'mitchfultz@gmail.com',
    'x-forwarded-for': '100.101.102.103',
    'x-forwarded-host': 'm1-mbp.tail854973.ts.net:8443',
  });
  assert.deepEqual(tsServe.json, { token: 'secret', authRequired: false, idempotencyKeys: true, idempotencyReplayOnly: true });

  // Tailscale IPv6 ULA route also receives bootstrap token.
  const tsV6 = await rawGet(port, '/api/config', {
    host: 'm1-mbp.tail854973.ts.net:8443',
    'tailscale-user-login': 'mitchfultz@gmail.com',
    'x-forwarded-for': 'fd7a:115c:a1e0::1234',
  });
  assert.deepEqual(tsV6.json, { token: 'secret', authRequired: false, idempotencyKeys: true, idempotencyReplayOnly: true });

  // Public exposure vectors withhold the token unless authenticated.
  for (const headers of [
    // Proxied .ts.net without Tailscale-User-Login (e.g. Funnel or unauthenticated proxy) is rejected.
    { host: 'm1-mbp.tail854973.ts.net:8443', 'x-forwarded-for': '100.101.102.103' },
    { host: 'm1-mbp.tail854973.ts.net', 'tailscale-funnel-request': '?1', 'x-forwarded-for': '203.0.113.9' },
    // Spoofed Tailscale-User-Login through a public reverse proxy (public X-Forwarded-For) is rejected.
    { host: 'gr8r.example.com', 'tailscale-user-login': 'spoof@example.com', 'x-forwarded-for': '203.0.113.9' },
    // Cloudflare WARP CGNAT (100.96.x.x) + spoofed Tailscale-User-Login through Cloudflare Tunnel is rejected.
    {
      host: 'gr8r.example.com',
      'cf-connecting-ip': '100.96.1.2',
      'x-forwarded-for': '100.96.1.2',
      'tailscale-user-login': 'attacker@example.com',
    },
    // CGNAT client through a non-.ts.net reverse proxy + spoofed Tailscale-User-Login is rejected.
    { host: 'gr8r.example.com', 'x-forwarded-for': '100.96.1.2', 'tailscale-user-login': 'attacker@example.com' },
    { host: 'gr8r.example.com', 'cf-connecting-ip': '203.0.113.9' },
    { host: '127.0.0.1:' + String(port), 'x-forwarded-for': '203.0.113.9' },
    { host: '127.0.0.1:' + String(port), 'x-real-ip': '198.51.100.4' },
    { host: 'gr8r.example.com' },
    { host: '127.0.0.1:' + String(port), 'x-forwarded-host': 'gr8r.example.com' },
    { host: '127.0.0.1:' + String(port), forwarded: 'for=203.0.113.9;proto=https' },
    { host: '127.0.0.1:' + String(port), forwarded: 'proto=https;host=gr8r.example.com' },
  ]) {
    const denied = await rawGet(port, '/api/config', headers);
    assert.equal(denied.status, 200);
    assert.deepEqual(denied.json, { token: null, authRequired: true, idempotencyKeys: true, idempotencyReplayOnly: true });

    const authed = await rawGet(port, '/api/config', { ...headers, authorization: 'Bearer secret' });
    assert.deepEqual(authed.json, { token: 'secret', authRequired: false, idempotencyKeys: true, idempotencyReplayOnly: true });
  }

  // POST /api/auth verifies explicit tokens without exposing the secret.
  assert.equal(
    (await fetch(base + '/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'wrong' }) })).status,
    401,
  );
  const okAuth = await fetch(base + '/api/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'secret' }),
  });
  assert.equal(okAuth.status, 200);
  assert.deepEqual(await jsonBody(okAuth), { ok: true });

  // Explicit trustBootstrap: 'none' disables unauthenticated bootstrap even on loopback.
  const strict = await withServer(t, { trustBootstrap: 'none' });
  const strictCfg = await jsonBody(await fetch(strict.base + '/api/config'));
  assert.deepEqual(strictCfg, { token: null, authRequired: true, idempotencyKeys: true, idempotencyReplayOnly: true });
});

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
  assert.equal(mergeRes.rev, 4);
  assert.equal(mergeRes.merged, true);
  const state4 = checkedWorkspace(mergeRes.state, storedState(dataFile));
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
  assert.deepEqual(curLite.state, liteState(liteSeed));
  const descDraft = structuredClone(curLite.state);
  const targetTask = required(descDraft.data.tasks[0]);
  targetTask.desc = '<p>Updated <b>rich</b> note</p>';
  const descPatchRes = await jsonBody(
    await fetch(liteSrv.base + '/api/workspace?lite=1', {
      method: 'PATCH',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRev: curLite.rev, patch: diffWorkspacePatch(curLite.state, descDraft) }),
    }),
  );
  assert.equal(descPatchRes.rev, 2);
  assert.equal(descPatchRes.merged, false);
  assert.equal(descPatchRes.state, undefined);
  const descDeltas = rows(descPatchRes.deltas);
  assert.equal(descDeltas.length, 1);
  assert.equal(required(rows(record(required(descDeltas[0]).upserts).tasks)[0]).descMd, 'Updated **rich** note');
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
  assert.equal((await keyedWrite(base, 'projects', { name: 'Pi Durable', key: 'PID' }, 'project')).json.rev, 1);
  assert.equal((await jsonBody(await deliver(sig))).changed, false);
  assert.equal((await keyedWrite(base, 'tasks', { project: 'PID', title: 'PR Autofix Loop', status: 'progress' }, 'task')).json.rev, 2);
  const okWh = await deliver(sig);
  assert.equal(okWh.status, 200);
  const whJson = await jsonBody(okWh);
  assert.equal(whJson.changed, true);
  assert.equal(required(rows(whJson.updated)[0]).status, 'review');
  const revAfterOpen = whJson.rev;
  assert.equal(revAfterOpen, 3);
  assert.equal((await deliver('invalid')).status, 401);
  const duplicate = await jsonBody(await deliver(sig));
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.rev, revAfterOpen);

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
  assert.equal(repeatRes.changed, false);
  assert.equal(repeatRes.rev, revAfterOpen);
});

await test('only changed blob reference counts touch metadata, consuming leases and releasing the last reference', async t => {
  const { base, tmp } = await withServer(t, { blobDeleteGraceMs: 0 });
  const upload = () => fetch(base + '/api/blobs', { method: 'POST', headers: auth, body: 'hello' }).then(jsonBody);
  const { blobId } = await upload();
  assert.ok(typeof blobId === 'string');
  await upload();
  const file = path.join(tmp, 'blobs', blobId);
  const meta = () => parse(fs.readFileSync(file + '.json', 'utf8'));
  /** @param {unknown} files */
  const patch = async files => {
    const r = await fetch(base + '/api/workspace', { method: 'PATCH', headers: auth, body: JSON.stringify({ patch: { files } }) });
    assert.equal(r.status, 200);
  };
  const initial = createDefaultState();
  initial.data.files = [{ id: 'one', blobId }];
  assert.equal((await fetch(base + '/api/sync', { method: 'POST', headers: auth, body: JSON.stringify({ baseRev: 0, state: initial }) })).status, 200);
  assert.equal(meta().pending, false);
  const leases = meta().leases;
  assert.ok(Array.isArray(leases));
  assert.equal(leases.length, 1);
  const read = t.mock.method(fs, 'readFileSync');
  assert.equal((await fetch(base + '/api/tasks/t1', { method: 'PATCH', headers: auth, body: JSON.stringify({ title: 'Edited' }) })).status, 200);
  assert.equal(read.mock.calls.filter(call => call.arguments[0] === file + '.json').length, 0);
  await patch({ created: [{ id: 'two', blobId }] });
  assert.deepEqual(meta().leases, []);
  await patch({ deleted: ['one'] });
  assert.ok(fs.existsSync(file));
  await patch({ deleted: ['two'] });
  assert.ok(!fs.existsSync(file));
});

await test('blob MIME validation covers uploads, stored metadata and duplicate uploads', async t => {
  const { base, tmp } = await withServer(t);
  /** @param {string} type */
  const upload = type => fetch(`${base}/api/blobs`, { method: 'POST', headers: { ...auth, 'content-type': type }, body: 'hello' }).then(jsonBody);
  const { blobId, mime } = await upload('invalid type');
  assert.ok(typeof blobId === 'string');
  const metadata = path.join(tmp, 'blobs', `${blobId}.json`);
  const read = () => parse(fs.readFileSync(metadata, 'utf8'));
  assert.equal(mime, 'application/octet-stream');
  assert.equal(read().mime, mime);
  fs.writeFileSync(metadata, JSON.stringify({ ...read(), mime: 'text/plain;\r\ncharset=utf-8' }));
  const get = await fetch(`${base}/api/blobs/${blobId}`, { headers: auth });
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('content-type'), mime);
  await upload('text/plain; charset=utf-8');
  assert.equal(read().mime, 'text/plain; charset=utf-8');
});

for (const file of ['blob', 'metadata']) {
  await test(`a failed ${file} rename leaves no temporary files`, async t => {
    const { base, tmp } = await withServer(t);
    const dir = path.join(tmp, 'blobs');
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (/** @type {string} */ src, /** @type {string} */ dest) => {
      if (dest.endsWith('.json') === (file === 'metadata')) {
        throw new Error('rename failed');
      }
      rename(src, dest);
    });
    const response = await fetch(`${base}/api/blobs`, { method: 'POST', headers: auth, body: 'hello' });
    assert.equal(response.status, 500);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

await test('startup sweeps abandoned blob and metadata temporary files', async t => {
  const root = sqliteDir(t);
  const dir = path.join(root, 'blobs');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(dir, 'keep.tmp'));
  for (const name of ['blob.tmp', 'blob.json.123.456.tmp', 'keep.json']) {
    fs.writeFileSync(path.join(dir, name), '');
  }
  const srv = await startServer({ token: 'secret', dataFile: path.join(root, 'state.sqlite') });
  await srv.close();
  assert.deepEqual(fs.readdirSync(dir).sort(), ['keep.json', 'keep.tmp']);
});

await test('legacy SQLite tasks with malformed attachment containers do not block subsequent writes', async t => {
  const dataFile = path.join(sqliteDir(t), 'state.sqlite');
  const store = new SqliteWorkspaceStore(dataFile);
  try {
    const seed = createDefaultState();
    store.commit(seed, { rev: 0, state: null });
    const corrupt = store.db.prepare("UPDATE tasks SET json = json_set(json, '$.attachments', json('{}')) WHERE id = ?");
    assert.equal(corrupt.run(required(seed.data.tasks[0]).id).changes, 1);
  } finally {
    store.close();
  }

  const srv = await startServer({ token: 'secret', dataFile });
  try {
    const base = `http://127.0.0.1:${String(srv.port)}`;
    const snapshot = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
    assert.deepEqual(required(rows(workspaceData(snapshot.state).tasks)[0]).attachments, {});
    const write = await fetch(base + '/api/projects', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Still Writable', key: 'SWR' }),
    });
    assert.equal(write.status, 201);
  } finally {
    await srv.close();
  }
});

await test('/api/blobs enforces auth, cookie-backed <img> reads, CSP sandbox, and attachment disposition for unsafe types', async t => {
  const maxBlobBytes = 64 * 1024;
  const { base } = await withServer(t, { trustBootstrap: 'none', maxBlobBytes });

  // Unauthenticated upload and read are rejected when trustBootstrap=none.
  assert.equal((await fetch(base + '/api/blobs', { method: 'POST', body: Buffer.from('abc') })).status, 401);
  assert.equal((await fetch(base + '/api/blobs/' + 'a'.repeat(64))).status, 401);

  // Upload PNG and SVG with Bearer token.
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const upPng = await fetch(base + '/api/blobs', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'shot.png' },
    body: pngBytes,
  });
  assert.equal(upPng.status, 201);
  const pngMeta = await jsonBody(upPng);

  const upSvg = await fetch(base + '/api/blobs', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'image/svg+xml', 'x-file-name': 'evil.svg' },
    body: Buffer.from('<svg onload="alert(1)"/>'),
  });
  assert.equal(upSvg.status, 201);
  const svgMeta = await jsonBody(upSvg);

  // Sign in via POST /api/auth to receive HttpOnly gr8r_blob cookie for browser <img> tags.
  const authRes = await fetch(base + '/api/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'secret' }),
  });
  const setCookie = authRes.headers.get('set-cookie') ?? '';
  const cookiePair = required(setCookie.split(';')[0]);
  assert.match(cookiePair, /^gr8r_blob=[0-9a-f]{64}$/);

  // PNG serves inline with sandbox CSP via cookie alone (no Authorization header).
  const getPng = await fetch(base + string(pngMeta.url), { headers: { cookie: cookiePair } });
  assert.equal(getPng.status, 200);
  assert.match(getPng.headers.get('content-disposition') ?? '', /^inline; filename="shot\.png"$/);
  assert.match(getPng.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.deepEqual(Buffer.from(await getPng.arrayBuffer()), pngBytes);

  // SVG is forced to Content-Disposition: attachment to prevent active content execution.
  const getSvg = await fetch(base + string(svgMeta.url), { headers: { cookie: cookiePair } });
  assert.equal(getSvg.status, 200);
  assert.match(getSvg.headers.get('content-disposition') ?? '', /^attachment; filename="evil\.svg"$/);

  // Non-ASCII filenames serve 200 with RFC 5987 filename* without throwing ERR_INVALID_CHAR.
  const upUni = await fetch(base + '/api/blobs', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'image/png', 'x-file-name': encodeURIComponent('Übersicht 🙂.png') },
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]),
  });
  assert.equal(upUni.status, 201);
  const uniMeta = await jsonBody(upUni);
  const getUni = await fetch(base + `/api/blobs/${string(uniMeta.blobId)}`, { headers: { cookie: cookiePair } });
  assert.equal(getUni.status, 200);
  assert.match(getUni.headers.get('content-disposition') ?? '', /filename\*=UTF-8''%C3%9Cbersicht%20%F0%9F%99%82\.png/);

  // Identical bytes uploaded under two different names/MIMEs preserve both sidecar fallback and per-attachment URLs.
  const sharedBytes = Buffer.from('%PDF-1.4 shared payload');
  const upFirst = await jsonBody(
    await fetch(base + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/pdf', 'x-file-name': 'spec.pdf' },
      body: sharedBytes,
    }),
  );
  const upSecond = await jsonBody(
    await fetch(base + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'text/plain', 'x-file-name': 'notes.txt' },
      body: sharedBytes,
    }),
  );
  assert.equal(upFirst.blobId, upSecond.blobId);
  const bareFirst = await fetch(base + `/api/blobs/${string(upFirst.blobId)}`, { headers: auth });
  assert.equal(bareFirst.headers.get('content-type'), 'application/pdf');
  assert.match(bareFirst.headers.get('content-disposition') ?? '', /filename="spec\.pdf"/);
  const secondByUrl = await fetch(base + string(upSecond.url), { headers: auth });
  assert.equal(secondByUrl.headers.get('content-type'), 'text/plain');
  assert.match(secondByUrl.headers.get('content-disposition') ?? '', /filename="notes\.txt"/);

  // Malformed percent-encoding returns 400 cleanly without throwing URIError.
  assert.equal((await fetch(base + '/api/blobs/%E0%A4%A', { headers: auth })).status, 400);

  // Oversized uploads return a clean 413 JSON error instead of ECONNRESET.
  const tooBig = await fetch(base + '/api/blobs', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/octet-stream', 'x-file-name': 'oversized.bin' },
    body: Buffer.alloc(maxBlobBytes + 1, 0x61),
  });
  assert.equal(tooBig.status, 413);
  assert.deepEqual(await jsonBody(tooBig), { error: `Blob exceeds ${String(maxBlobBytes)} bytes limit` });

  // Concurrent content-addressed re-upload + delete preserves the in-flight upload lease until attached, and rejects missing blobIds.
  await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Race Test', key: 'RCE' }),
  });
  const raceBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb, 0xcc]);
  const upA = await jsonBody(
    await fetch(base + '/api/blobs', { method: 'POST', headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'a.png' }, body: raceBytes }),
  );
  const fileA = await jsonBody(
    await fetch(base + '/api/files', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'RCE', name: 'a.png', blobId: upA.blobId, sizeBytes: upA.sizeBytes, mime: upA.mime }),
    }),
  );
  // Caller B re-uploads same bytes while A's attachment exists, then A deletes before B calls POST /api/files.
  const upB = await jsonBody(
    await fetch(base + '/api/blobs', { method: 'POST', headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'b.png' }, body: raceBytes }),
  );
  await fetch(base + `/api/files/${string(record(fileA.file).id)}`, { method: 'DELETE', headers: auth });
  const attachB = await fetch(base + '/api/files', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'RCE', name: 'b.png', blobId: upB.blobId, sizeBytes: upB.sizeBytes, mime: upB.mime }),
  });
  assert.equal(attachB.status, 201);
  const fileB = await jsonBody(attachB);
  assert.equal((await fetch(base + `/api/blobs/${string(upB.blobId)}`, { headers: auth })).status, 200);
  // Once B also deletes (no remaining upload lease), the blob is GC'd and re-attaching without upload returns 409.
  await fetch(base + `/api/files/${string(record(fileB.file).id)}`, { method: 'DELETE', headers: auth });
  assert.equal((await fetch(base + `/api/blobs/${string(upB.blobId)}`, { headers: auth })).status, 404);
  const missingBlobAttach = await fetch(base + '/api/files', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'RCE', name: 'ghost.png', blobId: upB.blobId }),
  });
  assert.equal(missingBlobAttach.status, 409);

  // Neither malformed container can replace the saved state or poison subsequent writes.
  const cur = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
  const badFilesState = structuredClone(cur.state);
  workspaceData(badFilesState).files = {};
  assert.equal(
    (
      await fetch(base + '/api/sync', {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ baseRev: cur.rev, state: badFilesState }),
      })
    ).status,
    400,
  );
  const malformedAttachmentsState = structuredClone(cur.state);
  workspaceData(malformedAttachmentsState).tasks = [{ id: 't_bad', title: 'Bad container', attachments: {} }];
  const syncBad = await fetch(base + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: cur.rev, state: malformedAttachmentsState }),
  });
  assert.equal(syncBad.status, 400);
  assert.deepEqual(await jsonBody(await fetch(base + '/api/state', { headers: auth })), cur);
  const afterBadProj = await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Still Writable', key: 'SWR' }),
  });
  assert.equal(afterBadProj.status, 201);

  // Orphaned POST /api/blobs uploads are automatically reclaimed once blobLeaseMs expires.
  const shortLease = await withServer(t, { trustBootstrap: 'none', blobLeaseMs: 80 });
  const orphanUp = await jsonBody(
    await fetch(shortLease.base + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'orphan.png' },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xdd]),
    }),
  );
  assert.equal((await fetch(shortLease.base + `/api/blobs/${string(orphanUp.blobId)}`, { headers: auth })).status, 200);
  await delay(130);
  assert.equal((await fetch(shortLease.base + `/api/blobs/${string(orphanUp.blobId)}`, { headers: auth })).status, 404);

  // Restarting the server before an in-flight upload is attached preserves its lease across restart, while missing-blob workspace patches return 409.
  const restartDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-restart-'));
  t.after(() => fs.rmSync(restartDir, { recursive: true, force: true }));
  const dataFile = path.join(restartDir, 'state.sqlite');
  const distDir = path.join(restartDir, 'dist');
  fs.mkdirSync(distDir);
  const srv1 = await startServer({ port: 0, token: 'secret', dataFile, distDir, trustBootstrap: 'none', blobLeaseMs: 80 });
  const base1 = `http://127.0.0.1:${String(srv1.port)}`;
  const pRes = await jsonBody(
    await fetch(base1 + '/api/projects', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Restart Safe', key: 'RST' }),
    }),
  );
  const tRes = await jsonBody(
    await fetch(base1 + '/api/tasks', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'RST', title: 'Initial title' }),
    }),
  );
  const preRestartUp = await jsonBody(
    await fetch(base1 + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'survive.png' },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xee, 0xff]),
    }),
  );
  await srv1.close();

  const srv2 = await startServer({ port: 0, token: 'secret', dataFile, distDir, trustBootstrap: 'none', blobLeaseMs: 80 });
  const base2 = `http://127.0.0.1:${String(srv2.port)}`;
  // Uppercase/padded blobId in PATCH /api/workspace is normalized and protected from lease GC.
  const patchOk = await fetch(base2 + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      baseRev: tRes.rev,
      patch: {
        files: {
          created: [
            {
              id: 'f_survive',
              name: 'survive.png',
              project: string(record(pRes.project).id),
              blobId: `  ${string(preRestartUp.blobId).toUpperCase()}  `,
              mime: 'image/png',
              sizeBytes: 6,
            },
          ],
        },
      },
    }),
  });
  assert.equal(patchOk.status, 200);
  await delay(120);
  assert.equal((await fetch(base2 + `/api/blobs/${string(preRestartUp.blobId)}`, { headers: auth })).status, 200);

  // PATCH /api/workspace with a missing blob + an unrelated task edit preserves the task edit and strips only the dead attachment.
  const patchMissingBlob = await fetch(base2 + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      baseRev: numeric(tRes.rev) + 1,
      patch: {
        tasks: {
          updated: {
            [string(record(tRes.task).id)]: { fields: { set: { title: 'LOCAL UNSYNCED EDIT' } } },
          },
        },
        files: {
          created: [
            { id: 'f_missing', name: 'missing.png', project: string(record(pRes.project).id), blobId: 'A'.repeat(64), mime: 'image/png', sizeBytes: 6 },
          ],
        },
      },
    }),
  });
  assert.equal(patchMissingBlob.status, 200);
  const patchMissingJson = await jsonBody(patchMissingBlob);
  assert.deepEqual(patchMissingJson.state, storedState(dataFile));
  assert.equal(patchMissingJson.merged, true);
  assert.deepEqual(patchMissingJson.droppedFiles, ['missing.png']);
  assert.equal(required(patchMissingJson.state.data.tasks.find(x => x.id === string(record(tRes.task).id))).title, 'LOCAL UNSYNCED EDIT');
  assert.equal(
    patchMissingJson.state.data.files.some(f => f.id === 'f_missing'),
    false,
  );

  // SQLite state loss + restart preserves surviving blobs for browser POST /api/sync re-seed, while stripping missing rev-0 blob refs.
  const savedClientState = structuredClone(patchMissingJson.state);
  savedClientState.data.files.push({ id: 'f_dead_sync', name: 'dead-sync.png', project: string(record(pRes.project).id), blobId: 'b'.repeat(64) });
  await srv2.close();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(dataFile + suffix, { force: true });
  }
  await delay(80);

  const srv3 = await startServer({ port: 0, token: 'secret', dataFile, distDir, trustBootstrap: 'none', blobLeaseMs: 80 });
  const base3 = `http://127.0.0.1:${String(srv3.port)}`;
  await delay(110);
  // Even an intervening domain mutation + another server restart after SQLite state loss does not wipe settled blobs before /api/sync re-seeds.
  const interveningProj = await jsonBody(
    await fetch(base3 + '/api/projects', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Intervening CLI Write', key: 'INT' }),
    }),
  );
  assert.equal((await fetch(base3 + `/api/blobs/${string(preRestartUp.blobId)}`, { headers: auth })).status, 200);
  await srv3.close();
  await delay(80);

  const srv4 = await startServer({ port: 0, token: 'secret', dataFile, distDir, trustBootstrap: 'none', blobLeaseMs: 80 });
  t.after(() => srv4.close());
  const base4 = `http://127.0.0.1:${String(srv4.port)}`;
  assert.equal((await fetch(base4 + `/api/blobs/${string(preRestartUp.blobId)}`, { headers: auth })).status, 200);
  const reseed = await fetch(base4 + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: interveningProj.rev, state: savedClientState }),
  });
  assert.equal(reseed.status, 200);
  const reseedJson = await jsonBody(reseed);
  assert.deepEqual(reseedJson.state, storedState(dataFile));
  assert.deepEqual(reseedJson.droppedFiles, ['dead-sync.png']);
  assert.equal(
    reseedJson.state.data.files.some(f => f.id === 'f_survive'),
    true,
  );
  assert.equal(
    reseedJson.state.data.files.some(f => f.id === 'f_dead_sync'),
    false,
  );
  assert.equal((await fetch(base4 + `/api/blobs/${string(preRestartUp.blobId)}`, { headers: auth })).status, 200);

  // Deleting a file/task hides GET /api/blobs/:sha immediately (404), restores cleanly on Undo within blobDeleteGraceMs, and unlinks from disk after grace expiry.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const undoSrv = await withServer(t, { trustBootstrap: 'none', blobLeaseMs: 120, blobDeleteGraceMs: 80 });
  const undoProj = await jsonBody(
    await fetch(undoSrv.base + '/api/projects', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Undo Project', key: 'UND' }),
    }),
  );
  const undoBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x77, 0x88]);
  const undoUp = await jsonBody(
    await fetch(undoSrv.base + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'undo.png' },
      body: undoBytes,
    }),
  );
  const undoFile = await jsonBody(
    await fetch(undoSrv.base + '/api/files', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'UND', name: 'undo.png', blobId: undoUp.blobId, sizeBytes: 6, mime: 'image/png' }),
    }),
  );
  const beforeDelSnap = await jsonBody(await fetch(undoSrv.base + '/api/state', { headers: auth }));
  const delPatch = await fetch(undoSrv.base + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: beforeDelSnap.rev, patch: { files: { deleted: [string(record(undoFile.file).id)] } } }),
  });
  assert.equal(delPatch.status, 200);
  assert.equal((await fetch(undoSrv.base + `/api/blobs/${string(undoUp.blobId)}`, { headers: auth })).status, 404);

  // A full sync must respect the same Undo window as an incremental patch.
  const deleted = await jsonBody(await fetch(undoSrv.base + '/api/state', { headers: auth }));
  const sync = await fetch(undoSrv.base + '/api/sync', { method: 'POST', headers: auth, body: JSON.stringify({ baseRev: deleted.rev, state: deleted.state }) });
  assert.equal(sync.status, 200);
  const restorePatch = await fetch(undoSrv.base + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      baseRev: (await jsonBody(sync)).rev,
      patch: { files: { created: [required(rows(workspaceData(beforeDelSnap.state).files)[0])] } },
    }),
  });
  assert.equal(restorePatch.status, 200);
  const restoreJson = await jsonBody(restorePatch);
  assert.equal(restoreJson.droppedFiles, undefined);
  const restored = await fetch(undoSrv.base + `/api/blobs/${string(undoUp.blobId)}`, { headers: auth });
  assert.equal(restored.status, 200);
  assert.deepEqual(Buffer.from(await restored.arrayBuffer()), undoBytes);

  await fetch(undoSrv.base + `/api/files/${string(record(undoFile.file).id)}`, { method: 'DELETE', headers: auth });
  t.mock.timers.tick(130);
  assert.equal(fs.existsSync(path.join(path.dirname(undoSrv.dataFile), 'blobs', string(undoUp.blobId))), false);
  assert.ok(string(record(undoProj.project).id).length > 0);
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
    const deltaJson = string(required(row2).delta_json);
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
    removed.data.nestedMeta = { a: { x: 1 }, b: 2 };
    const rev3 = store.commit(removed, rev2);

    const nestedUpdated = structuredClone(rev3.state);
    record(nestedUpdated.data.nestedMeta).a = { x: 2 };
    const rev4 = store.commit(nestedUpdated, rev3);

    const reordered = structuredClone(rev4.state);
    reordered.data.nestedMeta = { b: 2, a: { x: 2 } };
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
    Object.defineProperty(record(withProto.data.nestedMeta), '__proto__', { value: 42, enumerable: true, writable: true, configurable: true });
    const rev6 = store.commit(withProto, rev5);
    const changes6 = deltasSince(store, rev5.rev, rev6.rev);
    assert.deepEqual(required(changes6[0]).metaPatched, { 'data.nestedMeta': { set: { ['__proto__']: 42 } } });
    assert.deepEqual(applyDeltas(rev5.state, changes6), store.read().state);
    assert.equal(Object.hasOwn(record(required(applyDeltas(rev5.state, changes6)).data.nestedMeta), '__proto__'), true);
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
    assert.equal((await postSync({ baseRev: before.rev, state: bad })).status, 400);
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
  assert.equal(required(rows(workspaceData(afterInvited.state).members).find(m => m.id === 'm_inv')).last, null);

  const badLast = structuredClone(invited);
  const badMember = badLast.data.members.find(m => m.id === 'm_inv');
  assert.ok(badMember);
  Reflect.set(badMember, 'last', 'yesterday');
  assert.equal((await postSync({ baseRev: afterInvited.rev, state: badLast })).status, 400);

  const sparse = createDefaultState();
  assert.ok(Reflect.deleteProperty(sparse.data, 'comments'));
  const firstTask = required(sparse.data.tasks[0]);
  const okSparse = await postSync({ baseRev: afterInvited.rev, state: sparse });
  assert.equal(okSparse.status, 200);
  const taskRes = await fetch(base + `/api/tasks/${firstTask.key}`, { headers: auth });
  assert.equal(taskRes.status, 200);
  assert.deepEqual((await jsonBody(taskRes)).comments, []);
  const commentRes = await fetch(base + `/api/tasks/${firstTask.key}/comments`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'First comment after sparse sync' }),
  });
  assert.equal(commentRes.status, 201);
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
  const root = record((await req('POST', '/tasks', { project: 'CLM', title: 'Root task', priority: 'low' })).json.task);
  const child = record((await req('POST', '/tasks', { project: 'CLM', title: 'Child task', parent: root.key, priority: 'urgent' })).json.task);
  assert.equal(child.parent, root.id);

  // claim-next with parent: null claims the root task, not the higher-priority child.
  const nextRoot = await req('POST', '/tasks/claim-next', { project: 'CLM', parent: null }, { 'x-gr8r-agent': 'pi:root-claimer' });
  assert.equal(nextRoot.status, 200);
  assert.equal(record(nextRoot.json.task).key, root.key);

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
  const withSession = await req('POST', `/tasks/${string(child.key)}/claim`, { sessionId: 'sess-keep' }, { 'x-gr8r-agent': 'pi:sess' });
  assert.equal(withSession.status, 200);
  assert.equal(record(withSession.json.task).claimedSessionId, 'sess-keep');
  const reclaim = await req('POST', `/tasks/${string(child.key)}/claim`, {}, { 'x-gr8r-agent': 'pi:sess' });
  assert.equal(reclaim.status, 200);
  assert.equal(reclaim.json.rev, withSession.json.rev);
  assert.equal(record(reclaim.json.task).claimedSessionId, 'sess-keep');
  const clearAssignee = await req('POST', `/tasks/${string(child.key)}/claim`, { assignee: null }, { 'x-gr8r-agent': 'pi:sess' });
  assert.equal(clearAssignee.status, 200);
  assert.equal(record(clearAssignee.json.task).assignee, null);

  // Dependency normalization preserves object references on create and patch.
  const depTask = record((await req('POST', '/tasks', { project: 'CLM', title: 'Dep target' })).json.task);
  const createdWithObjDep = await req('POST', '/tasks', {
    project: 'CLM',
    title: 'Obj dep create',
    dep: [{ id: depTask.id, key: depTask.key }],
  });
  assert.equal(createdWithObjDep.status, 201);
  assert.deepEqual(record(createdWithObjDep.json.task).depKeys, [depTask.key]);
  const patchedTarget = record((await req('POST', '/tasks', { project: 'CLM', title: 'Obj dep patch' })).json.task);
  const patchedWithObjDep = await req('PATCH', `/tasks/${string(patchedTarget.key)}`, { dep: [{ id: depTask.id }] });
  assert.equal(patchedWithObjDep.status, 200);
  assert.deepEqual(record(patchedWithObjDep.json.task).depKeys, [depTask.key]);
});

await test('oversized JSON requests return 413 cleanly on /api/sync, /api/webhooks/github, and /api/auth', async t => {
  const { base } = await withServer(t, { webhookSecret: 'whsec_test' });
  const big = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61);
  for (const endpoint of ['/api/sync', '/api/webhooks/github', '/api/auth']) {
    const res = await fetch(base + endpoint, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: big,
    });
    assert.equal(res.status, 413, endpoint);
    const body = await jsonBody(res);
    assert.match(string(body.error), /10 MB/);
  }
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

await test('applyDeltas validates delta arrays, skips malformed upserts, and guards unsafe top-level keys', () => {
  const baseState = createDefaultState();
  assert.throws(() => applyDeltas(baseState, 'not-an-array'), TypeError);
  const next = applyDeltas(baseState, [
    null,
    'invalid',
    {
      upserts: { tasks: [null, 'bad', {}, { id: 't_ok', title: 'Valid' }] },
      positions: {
        tasks: [
          ['t_ok', -1],
          ['t_ok', 999],
          ['missing', 0],
          ['t_ok', 0],
          ['t_ok', 1],
          ['bad_dup', 0],
        ],
      },
      metaChanged: parse('{"data.__proto__":{"polluted":true},"state.constructor":{"polluted":true},"state.data":null}'),
      metaPatched: parse('{"data.prototype":{"set":{"polluted":true}}}'),
      metaDeleted: ['data.__proto__', 'state.constructor', 'state.data'],
      liteFeeds: { counts: parse('{"__proto__":{"polluted":true},"activityTotal":5}') },
    },
  ]);
  assert.equal('polluted' in {}, false);
  assert.ok(next);
  const data = record(next.data);
  const tasks = rows(data.tasks);
  assert.equal(required(tasks[0]).id, 't_ok');
  assert.deepEqual(tasks.slice(1), baseState.data.tasks);
  assert.deepEqual(data.projects, baseState.data.projects);
  assert.ok(tasks.every(row => typeof row.id === 'string'));
  assert.equal(Object.hasOwn(next.data, 'activityTotal'), false);
});

await test('structured metadata deltas require a full refresh instead of replacing workspace collections', () => {
  const base = createDefaultState();
  const before = structuredClone(base);
  for (const delta of [{ metaChanged: { 'data.tasks': [] } }, { metaPatched: { 'data.projects': { set: { bad: 1 } } } }, { metaDeleted: ['data.tasks'] }]) {
    assert.equal(applyDeltas(base, [delta]), null);
    assert.deepEqual(base, before);
  }
});
