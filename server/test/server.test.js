import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setImmediate } from 'node:timers';
import { handleDomainApi } from '../api.js';
import { startServer } from '../server.js';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { buffer } from 'node:stream/consumers';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { applyWorkspacePatch, createDefaultState, createProject, deleteTasks, diffWorkspacePatch, applyTaskPatch, createTask } from '../../src/core/domain.js';
import { SqliteWorkspaceStore, WORKSPACE_TABLES, liteState } from '../store-sqlite.js';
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

const state = marker => ({ data: { tasks: [{ id: 't1', title: marker }] }, prefs: {}, views: {}, collapsed: false });

async function withServer(t, opts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-test-'));
  const srv = await startServer({ token: 'secret', dataFile: path.join(tmp, 'state.sqlite'), distDir: tmp, ...opts });
  t.after(async () => {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { ...srv, tmp, base: `http://127.0.0.1:${srv.port}` };
}
const auth = { authorization: 'Bearer secret' };

function sqliteDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-sqlite-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('failed edits isolate nested data, and successful edits preserve untouched rows and SQLite deltas', t => {
  const initial = createDefaultState();
  initial.data.tasks[0].subtasks = [{ id: 's', title: 'Review', done: false }];
  initial.data.notifs = Array.from({ length: 403 }, (_, i) => ({ id: `n${i}`, at: i % 7, read: i % 2 === 0 }));
  initial.data.activity = Array.from({ length: 210 }, (_, i) => ({ id: `a${i}`, at: i % 3 }));
  const before = structuredClone(initial);
  const edit = ({ data }) => {
    data.tasks[0].subtasks[0].done = true;
    data.activity.unshift({ id: 'new', at: 2 });
    data.notifs.unshift({ id: 'notice', at: 6, read: false });
    data.notifs[2].read = true;
    return data.tasks[0];
  };
  assert.throws(
    () =>
      editWorkspace(initial, draft => {
        edit(draft);
        draft.data.tasks.reverse();
        draft.data.tasks[0].labels.push('test');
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

test('SQLite commits only changed rows, rolls back failed writes, and provides a restorable online backup', async t => {
  const dir = sqliteDir(t),
    file = path.join(dir, 'state.sqlite');
  const full = createDefaultState();
  full.data.notifs.push({ id: 'n', snippet: 'a'.repeat(290), read: false, at: 3 });
  full.data.comments.push({ id: 'c', text: 'a'.repeat(290) });
  const opts = { token: 'secret', dataFile: file, distDir: dir };
  let srv = await startServer(opts);
  try {
    let base = `http://127.0.0.1:${srv.port}/api`;
    assert.equal((await fetch(base + '/status')).status, 401);
    assert.equal((await fetch(base + '/backup/sqlite')).status, 401);
    const get = async route => (await fetch(base + route, { headers: auth })).json();
    const { blobId } = await (
      await fetch(base + '/blobs', { method: 'POST', headers: { ...auth, 'content-type': 'image/png' }, body: Buffer.from('blob') })
    ).json();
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
    assert.deepEqual(await get('/status'), { rev: 1, initialized: true, storage: 'sqlite', blobIds: [blobId] });
    full.data.notifs[0].snippet = full.data.notifs[0].snippet.slice(0, 240);
    assert.deepEqual(await get('/state'), { rev: 1, state: full });
    const db = new DatabaseSync(file);
    try {
      assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
      // Any rewrite of an unrelated task fails the transaction, even if its JSON was unchanged.
      for (const op of ['INSERT', 'UPDATE', 'DELETE'])
        db.exec(
          `CREATE TRIGGER untouched_${op} BEFORE ${op} ON tasks WHEN ${op === 'DELETE' ? 'OLD' : 'NEW'}.id='t2' BEGIN SELECT RAISE(ABORT,'untouched row'); END`,
        );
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
    assert.equal(+response.headers.get('content-length'), bytes.length);
    assert.equal(+response.headers.get('x-gr8r-rev'), expected.rev);
    await srv.close();
    srv = await startServer(opts);
    base = `http://127.0.0.1:${srv.port}/api`;
    assert.deepEqual(await get('/state'), expected);
    const copy = path.join(dir, 'restored.db');
    fs.writeFileSync(copy, bytes);
    await srv.close();
    srv = await startServer({ ...opts, dataFile: copy });
    base = `http://127.0.0.1:${srv.port}/api`;
    assert.deepEqual(await get('/state'), expected);
  } finally {
    await srv.close();
  }
});

test('new SQLite files and blob directories are private without replacing existing installs', { skip: process.platform === 'win32' }, async t => {
  const { base, dataFile, tmp, close } = await withServer(t);
  const upload = await fetch(base + '/api/blobs', { method: 'POST', headers: auth, body: 'contents' });
  assert.equal(upload.ok, true);
  const { blobId } = await upload.json();
  const blobs = path.join(tmp, 'blobs');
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

test('blob metadata starts private and retains existing shared permissions on update', { skip: process.platform === 'win32' }, async t => {
  const { base, tmp } = await withServer(t);
  const upload = async () => {
    const response = await fetch(base + '/api/blobs', { method: 'POST', headers: auth, body: 'shared attachment' });
    assert.equal(response.ok, true);
    return (await response.json()).blobId;
  };
  const id = await upload();
  const file = path.join(tmp, 'blobs', `${id}.json`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.chmodSync(file, 0o644);
  assert.equal(await upload(), id);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).leases.length, 2);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
});

test('concurrent backup downloads share one snapshot and later requests make a fresh copy', async t => {
  const { base, server } = await withServer(t);
  const backup = SqliteWorkspaceStore.prototype.backupTo;
  const gate = Promise.withResolvers();
  const observed = t.mock.method(SqliteWorkspaceStore.prototype, 'backupTo', async function (file) {
    await gate.promise;
    return backup.call(this, file);
  });
  let requests = 0;
  server.on('request', () => {
    if (++requests === 2) gate.resolve();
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

test('dynamic Brotli JSON responses use quality 4', async t => {
  const { base } = await withServer(t);
  await fetch(base + '/api/sync', { method: 'POST', headers: auth, body: JSON.stringify({ baseRev: 0, state: createDefaultState() }) });
  const [res] = await once(http.get(base + '/api/state', { headers: { ...auth, 'accept-encoding': 'br' } }), 'response');
  assert.equal(res.headers['content-encoding'], 'br');
  const bytes = await buffer(res);
  const expected = brotliCompressSync(brotliDecompressSync(bytes), { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } });
  assert.equal(bytes.equals(expected), true);
});

test('lite state, ETags, gzip, paged activity and contiguous changes preserve full history', async t => {
  const dir = sqliteDir(t),
    srv = await startServer({ token: 'secret', dataFile: path.join(dir, 'state.sqlite') });
  try {
    const base = `http://127.0.0.1:${srv.port}/api`;
    const get = (route, h = {}) => fetch(base + route, { headers: { ...auth, ...h } });
    const json = async route => (await get(route)).json();
    const write = (route, method, body) => fetch(base + route, { method, headers: auth, body: JSON.stringify(body) });
    const full = createDefaultState();
    full.data.activity = Array.from({ length: 250 }, (_, i) => ({ id: 'a' + i, agent: i % 2 ? 'worker' : 'other', project: 'p1', at: 500 - i }));
    full.data.notifs = Array.from({ length: 550 }, (_, i) => ({ id: 'n' + i, at: 550 - i, read: i >= 350 }));
    assert.equal((await write('/sync', 'POST', { baseRev: 0, state: full })).status, 200);
    const response = await get('/state?lite=1', { 'accept-encoding': 'gzip' });
    assert.equal(response.headers.get('content-encoding'), 'gzip');
    assert.equal(response.headers.get('etag'), '"rev-1-lite"');
    const lite = await response.json();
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
      filteredAct.activity.map(r => r.id),
      ['a5', 'a7'],
    );
    const first = await json('/inbox');
    assert.equal(first.notifications.length, 200);
    assert.equal(first.total, 550);
    assert.equal(first.unreadCount, 350);
    assert.deepEqual(first, await json('/inbox?offset=0&limit=200'));
    const second = await json('/inbox?offset=200');
    const inboxPage = await json('/inbox?offset=400&limit=200');
    assert.deepEqual(
      [first, second, inboxPage].flatMap(page => page.notifications.map(n => n.id)),
      full.data.notifs.map(n => n.id),
    );
    assert.equal(inboxPage.total, 550);
    assert.equal(inboxPage.unreadCount, 350);
    assert.equal(inboxPage.notifications.length, 150);
    const summary = (await json('/tasks?view=summary')).tasks[0];
    assert.ok(!('desc' in summary) && !('descMarkdown' in summary));
    assert.ok('descMarkdown' in (await json('/tasks')).tasks[0]);
    assert.equal((await write('/tasks/t1', 'PATCH', { title: 'One new title' })).status, 200);
    assert.equal((await write('/inbox/n0', 'PATCH', { read: true })).status, 200);
    const changes = await json('/changes?since=1');
    assert.equal(changes.deltas.length, 2);
    assert.deepEqual(
      changes.deltas[0].upserts.tasks.map(t => t.id),
      ['t1'],
    );
    assert.deepEqual(applyDeltas(lite.state, changes.deltas), (await json('/state?lite=1')).state);
    assert.deepEqual(applyDeltas(full, changes.deltas), (await json('/state')).state);
    const beforeEdit = await json('/state');
    const editedFromBrowser = structuredClone(beforeEdit);
    const nextUpdated = Date.now() + 60_000;
    editedFromBrowser.state.data.tasks[0].title = 'Browser task delta edit';
    editedFromBrowser.state.data.tasks[0].updated = nextUpdated;
    const patchResp = await (
      await write('/workspace?lite=1', 'PATCH', {
        baseRev: beforeEdit.rev,
        patch: diffWorkspacePatch(beforeEdit.state, editedFromBrowser.state),
      })
    ).json();
    assert.equal(patchResp.merged, false);
    assert.ok(Array.isArray(patchResp.deltas) && patchResp.deltas.length === 1);
    assert.ok(patchResp.deltas[0].upserts.projects?.some(p => p.id === 'p1' && p.last === nextUpdated));
    await write('/sync', 'POST', { baseRev: 4, state: full });
    assert.deepEqual(await json('/changes?since=2'), { rev: 5, reset: true });
  } finally {
    await srv.close();
  }
});

test('search limit applies to every collection after matching', async t => {
  const { base } = await withServer(t);
  const full = createDefaultState();
  const d = full.data;
  for (const i of [1, 2]) {
    const title = `Needle ${i}`;
    const p = createProject(d, { name: title, key: `ND${i}` });
    const task = createTask(d, { project: p.id, title });
    d.members.push({ id: `person${i}`, name: title });
    d.files.push({ id: `file${i}`, name: title, project: p.id });
    d.docs.push({ id: `doc${i}`, title, project: p.id });
    d.comments.push({ id: `comment${i}`, text: title, task: task.id });
  }
  assert.equal((await fetch(base + '/api/sync', { method: 'POST', headers: auth, body: JSON.stringify({ baseRev: 0, state: full }) })).status, 200);
  for (const limit of [2, 1]) {
    const matches = await (await fetch(base + `/api/search?q=needle&limit=${limit}`, { headers: auth })).json();
    const keys = ['tasks', 'people', 'projects', 'docs', 'files', 'comments'];
    assert.deepEqual(
      keys.map(k => matches[k].length),
      keys.map(() => limit),
    );
  }
});

test('inbox pages stay stable across unrelated task edits but detect notification changes', async t => {
  const { base } = await withServer(t);
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(base + '/api' + path, { method, headers: auth, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const full = createDefaultState();
  full.data.notifs = Array.from({ length: 15 }, (_, i) => ({ id: `n${i}`, at: 15 - i, read: false }));
  let { rev } = await api('/sync', 'POST', { baseRev: 0, state: full });
  const offsets = [];
  const all = await readAllInboxPages(async offset => {
    offsets.push(offset);
    if (offset) {
      const id = full.data.tasks[0].id;
      const patch = { tasks: { updated: { [id]: { fields: { set: { title: `Edit ${rev}` } } } } } };
      const edited = await api('/workspace', 'PATCH', { baseRev: rev, patch });
      assert.ok(edited.rev > rev);
      rev = edited.rev;
    }
    return api(`/inbox?limit=1&offset=${offset}`);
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

test('blob GET and HEAD share size and ETag; conditional GET skips the body', async t => {
  const { base } = await withServer(t);
  const bytes = Buffer.alloc(100_000, 21);
  const { blobId } = await (await fetch(base + '/api/blobs', { method: 'POST', headers: { ...auth, 'content-type': 'image/png' }, body: bytes })).json();
  const url = base + '/api/blobs/' + blobId;
  const head = await fetch(url, { method: 'HEAD', headers: auth });
  assert.equal(head.headers.get('etag'), `"${blobId}"`);
  assert.equal(+head.headers.get('content-length'), bytes.length);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const get = await fetch(url, { headers: auth });
  assert.equal(get.headers.get('content-encoding'), null);
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes);
  const cached = await fetch(url, { headers: { ...auth, 'if-none-match': head.headers.get('etag') } });
  assert.equal(cached.status, 304);
  assert.equal((await cached.arrayBuffer()).byteLength, 0);
});

test('undoing a task deletion restores its comment and dependency without reverting concurrent tasks', () => {
  hydrate(createDefaultState());
  const d = S.data,
    a = d.tasks[0],
    b = d.tasks[1];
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
  assert.equal(d.comments.find(r => r.id === 'comment').task, a.id);
});

test('rebasing a rejected save preserves local edits, later clicks, and the server’s new records', () => {
  const original = createDefaultState();
  adoptSyncedState(7, original);
  S.data.tasks[0].title = 'Offline edit';
  save();
  const base = getSyncedBase();
  S.data.tasks[1].fav = true;
  save();
  const remote = structuredClone(original);
  const added = createTask(remote.data, { project: 'p1', title: 'Remote task' });
  rebasePendingSave(8, remote, base);
  const retry = getPendingSave();
  assert.equal(retry.rev, 8);
  assert.equal(retry.data.tasks.find(t => t.id === 't1').title, 'Offline edit');
  assert.equal(retry.data.tasks.find(t => t.id === 't2').fav, true);
  assert.ok(retry.data.tasks.some(t => t.id === added.id));
  assert.deepEqual(getSyncedBase(), remote);
});

test('cold-boot offline edits rebase against editBase without deleting server seed or remote records, and paged feeds backfill cleanly', () => {
  hydrate(null);
  setColdWorkspace();
  const localProj = createProject(S.data, { name: 'Offline Ops', key: 'OFF' });
  const localTask = createTask(S.data, { project: localProj.id, title: 'Created before initial pull' });
  save();
  const remote = createDefaultState();
  const remoteTask = createTask(remote.data, { project: 'p1', title: 'Created on another device' });
  rebasePendingSave(8, remote, getEditBase());
  const retry = getPendingSave();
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
  S.data.tasks[0].title = 'Pending local edit during feed load-more';
  save();
  appendFeedPage('notifs', [{ id: 'n_older', at: 5, read: true, text: 'archive', snippet: '' }], { notifTotal: 3, unreadInboxCount: 350 });
  const pendingPatch = diffWorkspacePatch(getSyncedBase(), getPendingSave());
  assert.equal(pendingPatch.notifs, undefined);

  // Driving offset paging from a 1,000-row liteState across an intervening SqliteWorkspaceStore delta preserves m399 and terminates cleanly.
  const thousand = createDefaultState();
  thousand.data.notifs = Array.from({ length: 1000 }, (_, i) => ({ id: 'm' + i, at: 1000 - i, read: i >= 500, text: 't', snippet: '' }));
  const feedDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-feed-delta-'));
  const feedStore = new SqliteWorkspaceStore(path.join(feedDbDir, 'state.sqlite'));
  try {
    const rev1 = feedStore.commit(thousand, { rev: 0, state: null }, { isFullSync: true });
    adoptSyncedState(rev1.rev, liteState(rev1.state));
    assert.equal(S.data.notifs.length, 400);
    appendFeedPage('notifs', rev1.state.data.notifs.slice(400, 600), { notifTotal: 1000, unreadInboxCount: 500 });
    assert.equal(S.data.notifs.length, 600);
    const nextState = structuredClone(rev1.state);
    nextState.data.notifs.unshift({ id: 'm_new', at: 2000, read: false, text: 'live', snippet: '' });
    const rev2 = feedStore.commit(nextState, rev1);
    adoptDeltas(rev2.rev, feedStore.changes(1, 2).deltas);
    assert.equal(S.data.notifs.length, 601);
    assert.ok(S.data.notifs.some(n => n.id === 'm399'));
    while (S.data.notifs.length < S.data.notifTotal) {
      const offset = S.data.notifs.length;
      const page = rev2.state.data.notifs.slice(offset, offset + 200);
      assert.ok(page.length > 0);
      appendFeedPage('notifs', page, { notifTotal: 1001, unreadInboxCount: 501 });
    }
    assert.equal(S.data.notifs.length, 1001);
    assert.ok(S.data.notifs.some(n => n.id === 'm350'));
    assert.ok(S.data.notifs.some(n => n.id === 'm399'));
    assert.ok(S.data.notifs.some(n => n.id === 'm499'));

    // Interleaved fetch: a page fetched at rev 2 before rev 3 evicts the 400th row is rejected as stale, so refetching at rev 3 preserves m398.
    adoptSyncedState(rev2.rev, liteState(rev2.state));
    const staleRev2Page = rev2.state.data.notifs.slice(400, 600);
    const nextState3 = structuredClone(rev2.state);
    nextState3.data.notifs.unshift({ id: 'm_newer', at: 3000, read: false, text: 'live2', snippet: '' });
    const rev3 = feedStore.commit(nextState3, rev2);
    adoptDeltas(rev3.rev, feedStore.changes(2, 3).deltas);
    assert.equal(appendFeedPage('notifs', staleRev2Page, { notifTotal: 1001, unreadInboxCount: 501 }, rev2.rev), false);
    assert.equal(S.data.notifTotal, 1002);
    while (getSyncedBase().data.notifs.length < S.data.notifTotal) {
      const offset = getSyncedBase().data.notifs.length;
      const page = rev3.state.data.notifs.slice(offset, offset + 200);
      assert.equal(appendFeedPage('notifs', page, { notifTotal: 1002, unreadInboxCount: 502 }, rev3.rev), true);
    }
    assert.equal(S.data.notifs.length, 1002);
    assert.ok(S.data.notifs.some(n => n.id === 'm398'));
    assert.ok(S.data.notifs.some(n => n.id === 'm399'));

    // Rebasing a backfilled client with two queued saves onto a truncated liteState leaves no hole and terminates cleanly.
    adoptSyncedState(rev1.rev, liteState(rev1.state));
    appendFeedPage('notifs', rev1.state.data.notifs.slice(400, 600), { notifTotal: 1000, unreadInboxCount: 500 }, rev1.rev);
    S.data.tasks = [createTask(S.data, { project: createProject(S.data, { name: 'P', key: 'PP' }).id, title: 'Save 1' })];
    save();
    const p1 = getPendingSave();
    S.data.tasks[0].title = 'Save 2';
    save();
    appendFeedPage('notifs', rev1.state.data.notifs.slice(600, 800), { notifTotal: 1000, unreadInboxCount: 500 }, rev1.rev);
    const serverMerged = structuredClone(rev1.state);
    serverMerged.data.projects = structuredClone(S.data.projects);
    serverMerged.data.tasks = structuredClone(p1.data.tasks);
    rebasePendingSave(2, liteState(serverMerged), p1);
    assert.equal(S.data.tasks[0].title, 'Save 2');
    assert.equal(S.data.notifs.length, 400);
    assert.deepEqual(S.data.notifs, liteState(serverMerged).data.notifs);
    while (getSyncedBase().data.notifs.length < S.data.notifTotal) {
      const offset = getSyncedBase().data.notifs.length;
      const page = serverMerged.data.notifs.slice(offset, offset + 200);
      assert.ok(page.length > 0);
      appendFeedPage('notifs', page, { notifTotal: 1000, unreadInboxCount: 500 }, 2);
    }
    assert.equal(S.data.notifs.length, 1000);
    assert.ok(S.data.notifs.some(n => n.id === 'm400'));
    assert.ok(S.data.notifs.some(n => n.id === 'm599'));

    // PATCH-created notification (`applyWorkspacePatch` `notifs.created`) arrives on a backfilled lite client and paging terminates cleanly.
    adoptSyncedState(rev1.rev, liteState(rev1.state));
    appendFeedPage('notifs', rev1.state.data.notifs.slice(400, 600), { notifTotal: 1000, unreadInboxCount: 500 }, rev1.rev);
    const patchDraft = structuredClone(rev1.state);
    applyWorkspacePatch(patchDraft, { notifs: { created: [{ id: 'n_patch_new', at: 4000, read: false, text: 'assigned you', snippet: '' }] } });
    const revPatch = feedStore.commit(patchDraft, rev1);
    adoptDeltas(revPatch.rev, feedStore.changes(rev1.rev, revPatch.rev).deltas);
    assert.equal(S.data.notifs[0].id, 'n_patch_new');
    assert.equal(S.data.notifs.length, 601);
    const sortedPatchServer = [...revPatch.state.data.notifs].sort((a, b) => (b.at || 0) - (a.at || 0));
    while (getSyncedBase().data.notifs.length < S.data.notifTotal) {
      const offset = getSyncedBase().data.notifs.length;
      const page = sortedPatchServer.slice(offset, offset + 200);
      assert.ok(page.length > 0);
      appendFeedPage('notifs', page, { notifTotal: 1001, unreadInboxCount: 501 }, revPatch.rev);
    }
    assert.equal(S.data.notifs.length, 1001);
    assert.ok(S.data.notifs.some(n => n.id === 'n_patch_new'));
    assert.ok(S.data.notifs.some(n => n.id === 'm399'));
  } finally {
    feedStore.close();
    fs.rmSync(feedDbDir, { recursive: true, force: true });
  }
});

test('rejects requests without a valid token', async t => {
  const { base } = await withServer(t);
  assert.equal((await fetch(base + '/api/state')).status, 401);
  assert.equal((await fetch(base + '/api/state', { headers: { authorization: 'Bearer wrong' } })).status, 401);
});

test('serves the runtime token to unauthenticated clients', async t => {
  const { base } = await withServer(t);
  const r = await fetch(base + '/api/config');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal((await r.json()).token, 'secret');
});

test('a fresh server starts empty', async t => {
  const { base } = await withServer(t);
  const j = await (await fetch(base + '/api/state', { headers: auth })).json();
  assert.deepEqual(j, { rev: 0, state: null });
});

test('accepts a push at the current revision and returns the next one', async t => {
  const { base } = await withServer(t);
  const push = await fetch(base + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 0, state: state('first') }),
  });
  assert.equal(push.status, 200);
  assert.equal((await push.json()).rev, 1);
  const j = await (await fetch(base + '/api/state', { headers: auth })).json();
  assert.equal(j.rev, 1);
  assert.equal(j.state.data.tasks[0].title, 'first');
});

test('a failed disk write keeps the last saved state and revision', async t => {
  const { base, dataFile } = await withServer(t);
  const send = (baseRev, title) =>
    fetch(base + '/api/sync', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRev, state: state(title) }),
    });
  assert.equal((await send(0, 'saved')).status, 200);
  const db = new DatabaseSync(dataFile);
  try {
    db.exec("CREATE TRIGGER fail_sync BEFORE INSERT ON rev_log BEGIN SELECT RAISE(ABORT,'disk write failed'); END");
    assert.equal((await send(1, 'not saved')).status, 500);
    const current = await (await fetch(base + '/api/state', { headers: auth })).json();
    assert.deepEqual(current, { rev: 1, state: state('saved') });
    db.exec('DROP TRIGGER fail_sync');
  } finally {
    db.close();
  }
  assert.equal((await send(1, 'retried')).status, 200);
  assert.equal((await (await fetch(base + '/api/state', { headers: auth })).json()).rev, 2);
});

test('an unreadable workspace prevents startup instead of starting empty', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-unreadable-'));
  const dataFile = path.join(tmp, 'state.sqlite');
  const first = await startServer({ token: 'secret', dataFile, distDir: tmp });
  let second;
  try {
    assert.equal(
      (
        await fetch(`http://127.0.0.1:${first.port}/api/sync`, {
          method: 'POST',
          headers: { ...auth, 'content-type': 'application/json' },
          body: JSON.stringify({ baseRev: 0, state: state('kept') }),
        })
      ).status,
      200,
    );
    await first.close();
    fs.chmodSync(dataFile, 0o000);
    await assert.rejects(
      async () => {
        second = await startServer({ token: 'secret', dataFile, distDir: tmp });
      },
      { code: 'ERR_SQLITE_ERROR' },
    );
  } finally {
    fs.chmodSync(dataFile, 0o600);
    if (first.server.listening) await first.close();
    await second?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rejects a stale push with the current state', async t => {
  const { base } = await withServer(t);
  const send = body => fetch(base + '/api/sync', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await send({ baseRev: 0, state: state('first') });
  const stale = await send({ baseRev: 0, state: state('stale') });
  assert.equal(stale.status, 409);
  const j = await stale.json();
  assert.equal(j.rev, 1);
  assert.equal(j.state.data.tasks[0].title, 'first');
  const ok = await send({ baseRev: 1, state: state('second') });
  assert.equal((await ok.json()).rev, 2);
});

test('rejects a malformed state and preserves existing rows and revision across restart', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-malformed-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dataFile = path.join(tmp, 'state.sqlite');
  let srv = await startServer({ token: 'secret', dataFile, distDir: tmp });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const postSync = body =>
      fetch(base + '/api/sync', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await postSync({ baseRev: 0, state: { data: {} } })).status, 400);
    const seed = createDefaultState();
    assert.equal((await postSync({ baseRev: 0, state: seed })).status, 200);
    const before = await (await fetch(base + '/api/state', { headers: auth })).json();
    const badProjects = structuredClone(before.state);
    badProjects.data.projects = {};
    assert.equal((await postSync({ baseRev: before.rev, state: badProjects })).status, 400);
    const badFiles = structuredClone(before.state);
    badFiles.data.files = 'not-an-array';
    assert.equal((await postSync({ baseRev: before.rev, state: badFiles })).status, 400);
    for (const table of WORKSPACE_TABLES) {
      for (const row of [null, {}, [], { id: 1 }, { id: '' }, { id: '  ' }]) {
        const data = { tasks: [], [table]: [row] };
        assert.equal((await postSync({ baseRev: before.rev, state: { data } })).status, 400, JSON.stringify(data));
      }
    }
    assert.deepEqual(await (await fetch(base + '/api/state', { headers: auth })).json(), before);
    await srv.close();
    srv = await startServer({ token: 'secret', dataFile, distDir: tmp });
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${srv.port}/api/state`, { headers: auth })).json(), before);
  } finally {
    await srv.close();
  }
});

for (const code of ['ERR_SOCKET_BAD_PORT', 'EADDRINUSE']) {
  test(`listen failure rejects and closes SQLite on ${code}`, { timeout: 3000 }, async t => {
    const port = code === 'EADDRINUSE' ? (await withServer(t)).port : -1;
    const dataFile = path.join(sqliteDir(t), 'state.sqlite');
    await assert.rejects(startServer({ token: 'secret', port, dataFile }), { code });
    assert.ok(fs.existsSync(dataFile));
    assert.ok(!fs.existsSync(`${dataFile}-wal`));
  });
}

test('concurrent and repeated close calls share a single SQLite shutdown', async t => {
  const srv = await startServer({ token: 'secret', dataFile: path.join(sqliteDir(t), 'state.sqlite') });
  const closing = srv.close();
  assert.equal(srv.close(), closing);
  await closing;
  assert.equal(srv.close(), closing);
  assert.ok(!fs.existsSync(`${srv.dataFile}-wal`));
});

test('embedded server shutdown bounds the drain of an unfinished POST', { timeout: 8000 }, async t => {
  const srv = await startServer({ token: 'secret', dataFile: path.join(sqliteDir(t), 'state.sqlite') });
  const req = http.request(`http://127.0.0.1:${srv.port}/api/sync`, { method: 'POST', headers: { ...auth, Expect: '100-continue', 'Content-Length': 2 } });
  t.after(() => req.destroy());
  const disconnected = once(req, 'error');
  req.write('{');
  await once(req, 'continue');
  await srv.close();
  assert.equal((await disconnected)[0].code, 'ECONNRESET');
  assert.ok(!fs.existsSync(`${srv.dataFile}-wal`));
});

async function startStandaloneServer(t, requestedPort = 0) {
  const distDir = sqliteDir(t);
  const dataFile = path.join(sqliteDir(t), 'state.sqlite');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], {
    env: { ...process.env, GR8R_TOKEN: 'secret', HOST: '127.0.0.1', PORT: String(requestedPort), GR8R_DATA: dataFile, DIST: distDir },
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const [ready, signal] = await Promise.race([once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) }), exited]);
  if (!Buffer.isBuffer(ready)) throw new Error(`Server exited before readiness: ${signal ?? ready}`);
  const [, port] = /localhost:(\d+)/.exec(String(ready));
  assert.ok(fs.existsSync(`${dataFile}-wal`));
  return { child, exited, dataFile, distDir, base: `http://127.0.0.1:${port}` };
}

test('standalone server startup rejects when the requested port is occupied', { timeout: 5000 }, async t => {
  await using probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  await assert.rejects(startStandaloneServer(t, probe.address().port), /exited before readiness/);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`standalone server ends SSE and closes SQLite on ${signal}`, { timeout: 5000, skip: process.platform === 'win32' }, async t => {
    const { child, exited, dataFile, base } = await startStandaloneServer(t);
    const events = await fetch(`${base}/api/events`, { headers: auth });
    assert.equal(events.status, 200);
    child.kill(signal);
    assert.deepEqual(await exited, [0, null]);
    assert.match(await events.text(), /^event: rev/);
    assert.ok(!fs.existsSync(`${dataFile}-wal`));
  });
}

test('standalone server closes SQLite on SIGTERM despite a stalled POST', { timeout: 9000, skip: process.platform === 'win32' }, async t => {
  const { child, exited, dataFile, base } = await startStandaloneServer(t);
  const req = http.request(`${base}/api/sync`, { method: 'POST', headers: { ...auth, Expect: '100-continue', 'Content-Length': 2 } });
  t.after(() => req.destroy());
  const disconnected = once(req, 'error');
  req.write('{');
  await once(req, 'continue'); // The server has accepted the headers and is waiting for the rest of the body.
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
  assert.equal((await disconnected)[0].code, 'ECONNRESET');
  assert.ok(!fs.existsSync(`${dataFile}-wal`));
});

test('late GET /api/events during shutdown returns 503 and lets close() complete', { timeout: 5000 }, async t => {
  const dir = sqliteDir(t);
  const srv = await startServer({ token: 'secret', dataFile: path.join(dir, 'state.sqlite'), distDir: dir });
  const sseSock = net.connect(srv.port, '127.0.0.1');
  t.after(() => {
    sseSock.destroy();
    if (srv.server.listening) return srv.close();
  });
  await new Promise(r => sseSock.once('connect', r));
  // Start GET /api/events headers before close() so the socket is non-idle, then finish headers after shutdown begins.
  sseSock.write('GET /api/events HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  await new Promise(resolve => setTimeout(resolve, 20));
  const closingPromise = srv.close();
  const sseHeaders = new Promise((resolve, reject) => {
    let raw = '';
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

test('keeps state across a restart', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-restart-'));
  const dataFile = path.join(tmp, 'state.sqlite');
  const first = await startServer({ token: 'secret', dataFile, distDir: tmp });
  await fetch(`http://127.0.0.1:${first.port}/api/sync`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 0, state: state('kept') }),
  });
  await first.close();
  const second = await startServer({ token: 'secret', dataFile, distDir: tmp });
  t.after(() => second.close());
  const j = await (await fetch(`http://127.0.0.1:${second.port}/api/state`, { headers: auth })).json();
  assert.equal(j.rev, 1);
  assert.equal(j.state.data.tasks[0].title, 'kept');
});

test('serves the built app with a hash-routing fallback', async t => {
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
  assert.match(await index.text(), /gr8r/);
  const asset = await fetch(base + '/assets/app.js');
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
  const fallback = await fetch(base + '/anything/else');
  assert.match(await fallback.text(), /gr8r/);
  assert.equal((await fetch(base + '/%2e%2e%2fdist-evil/x.txt')).status, 403);
});

test('a malformed request path gets 400 and the server keeps serving', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-badpath-'));
  fs.writeFileSync(path.join(tmp, 'index.html'), '<!doctype html><title>gr8r</title>');
  const { base } = await withServer(t, { distDir: tmp });
  assert.equal((await fetch(base + '/%')).status, 400);
  const raw = await new Promise((resolve, reject) => {
    const sock = net.connect(+new URL(base).port, '127.0.0.1', () => sock.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    let data = '';
    sock.on('data', c => (data += c));
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
  });
  assert.match(raw, /^HTTP\/1\.1 400/);
  assert.match(await (await fetch(base + '/')).text(), /gr8r/);
});

test('the CLI requires a token and honors GR8R_DATA, DIST and PORT', async t => {
  const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');
  const noToken = spawn(process.execPath, [serverPath], { env: { ...process.env, GR8R_TOKEN: '' } });
  assert.equal(await new Promise(done => noToken.on('exit', done)), 1);

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await probe[Symbol.asyncDispose]();
  const { base, dataFile, distDir } = await startStandaloneServer(t, port);
  assert.equal(new URL(base).port, String(port));
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>cli</title>');
  assert.match(await (await fetch(base + '/')).text(), /cli/);
  const push = await fetch(base + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 0, state: state('cli') }),
  });
  assert.equal(push.status, 200);
  assert.ok(fs.existsSync(dataFile), 'state written at GR8R_DATA');
});

test('domain API applies atomic project, task, subtask, comment, search, and activity operations', async t => {
  const { base } = await withServer(t);
  const call = async (method, p, body) => {
    const r = await fetch(base + p, {
      method,
      headers: { ...auth, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json() };
  };

  const ws0 = await call('GET', '/api/workspace');
  assert.equal(ws0.status, 200);
  assert.equal(ws0.json.rev, 0);
  assert.equal(ws0.json.initialized, false);
  // Reading /api/workspace does not mutate an uninitialized server.
  assert.deepEqual(await (await fetch(base + '/api/state', { headers: auth })).json(), { rev: 0, state: null });

  const createdProj = await call('POST', '/api/projects', { name: 'Pi Durable', key: 'PID', status: 'active' });
  assert.equal(createdProj.status, 201);
  assert.equal(createdProj.json.rev, 1);
  assert.equal(createdProj.json.project.key, 'PID');
  // A project created without a target date keeps none instead of an invented deadline.
  assert.equal(createdProj.json.project.due, null);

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
    batch.json.tasks.map(x => x.key),
    ['PID-201', 'PID-202'],
  );
  assert.deepEqual(batch.json.tasks[1].depKeys, ['PID-201']);

  // Optional ifRev guard rejects stale mutations without touching state.
  const stale = await call('PATCH', '/api/tasks/PID-201', { ifRev: 1, status: 'done' });
  assert.equal(stale.status, 409);

  // Subtasks, comments, and task patches advance revision atomically.
  const sub = await call('POST', '/api/tasks/PID-201/subtasks', { title: 'Add projection', note: 'Include child runs' });
  assert.equal(sub.status, 201);
  const sid = sub.json.subtask.id;

  const doneSub = await call('PATCH', `/api/tasks/PID-201/subtasks/${sid}`, { done: true });
  assert.equal(doneSub.status, 200);
  assert.equal(doneSub.json.task.subtaskDoneCount, 1);

  const cmt = await call('POST', '/api/tasks/PID-201/comments', { text: 'PR #42 merged and verified live' });
  assert.equal(cmt.status, 201);

  const detail = await call('GET', '/api/tasks/pid-201');
  assert.equal(detail.status, 200);
  assert.equal(detail.json.task.descMarkdown, '#### Goal\n\nShip **UsageDoc**.');
  assert.equal(detail.json.comments.length, 1);
  assert.ok(detail.json.activity.length >= 3);

  const promoted = await call('POST', `/api/tasks/PID-201/subtasks/${sid}/promote`, {});
  assert.equal(promoted.status, 201);
  assert.equal(promoted.json.task.key, 'PID-203');
  assert.equal(promoted.json.parentTask.subtaskCount, 0);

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
  const atomicJson = await atomicDone.json();
  assert.equal(atomicJson.rev, revBeforePatch + 1);
  assert.equal(atomicJson.task.status, 'done');
  assert.equal(atomicJson.task.commentCount, 1);
  assert.equal(atomicJson.task.receipt.summary, 'Merged PR #77 and verified');
  assert.equal(atomicJson.task.receipt.agent, 'pi:atomic-worker');
  assert.equal(atomicJson.comment.text, 'Merged PR #77 and verified');
  const pid202Inbox = await call('GET', `/api/inbox?task=PID-202`);
  assert.equal(pid202Inbox.json.notifications.length, 0);

  // needsOwner + comment in one PATCH emits a single blocker notification with the comment snippet.
  const atomicBlocker = await fetch(base + '/api/tasks/PID-203', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:atomic-worker' },
    body: JSON.stringify({ status: 'progress', needsOwner: true, comment: 'Need API key rotation sign-off' }),
  });
  assert.equal(atomicBlocker.status, 200);
  const pid203Inbox = await call('GET', '/api/inbox?task=PID-203');
  assert.equal(pid203Inbox.json.notifications.length, 1);
  assert.equal(pid203Inbox.json.notifications[0].type, 'blocker');
  assert.equal(pid203Inbox.json.notifications[0].snippet, 'Need API key rotation sign-off');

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
    pid204Inbox.json.notifications.map(n => [n.type, n.snippet]),
    [
      ['comment', 'Please review the handoff diff'],
      ['assign', ''],
    ],
  );

  // POST /api/tasks accepts `dep` / `addDeps` (array or CSV string) just like PATCH /api/tasks/:ref.
  const depCreate = await call('POST', '/api/tasks', { project: 'PID', title: 'REST dep alias create', dep: 'PID-204' });
  assert.equal(depCreate.status, 201);
  assert.deepEqual(depCreate.json.task.depKeys, ['PID-204']);

  // When a status+comment PATCH's comment will NOT push its own notification (e.g. push_mention === false on an @owner comment,
  // or non-agent member commenting on a task not assigned to owner), the status update notification is preserved with the comment snippet.
  await call('PATCH', '/api/workspace', {
    baseRev: depCreate.json.rev,
    patch: { notifPrefs: { set: { push_mention: false }, deleted: [] } },
  });
  const mentionMutedDone = await fetch(base + `/api/tasks/${depCreate.json.task.key}`, {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ by: 'm2', status: 'done', comment: '@Mitch finished and verified' }),
  });
  assert.equal(mentionMutedDone.status, 200);
  const mutedInbox = await call('GET', `/api/inbox?task=${depCreate.json.task.key}`);
  assert.deepEqual(
    mutedInbox.json.notifications.map(n => [n.type, n.text, n.snippet]),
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
  const otherDone = await call('PATCH', `/api/tasks/${nonAgentOther.json.task.key}`, {
    by: 'm2',
    status: 'done',
    comment: 'All green from teammate',
  });
  assert.equal(otherDone.status, 200);
  const otherInbox = await call('GET', `/api/inbox?task=${nonAgentOther.json.task.key}`);
  assert.deepEqual(
    otherInbox.json.notifications.map(n => [n.type, n.text, n.snippet]),
    [['update', 'completed', 'All green from teammate']],
  );

  // Idempotent POST /api/tasks/:ref/claim does not bump rev on identical re-claim.
  const claimFirst = await fetch(base + '/api/tasks/PID-203/claim', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:claimer' },
    body: JSON.stringify({}),
  });
  assert.equal(claimFirst.status, 200);
  const claimFirstJson = await claimFirst.json();
  const claimSecond = await fetch(base + '/api/tasks/PID-203/claim', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:claimer' },
    body: JSON.stringify({}),
  });
  assert.equal(claimSecond.status, 200);
  const claimSecondJson = await claimSecond.json();
  assert.equal(claimSecondJson.rev, claimFirstJson.rev);
  assert.equal(claimSecondJson.task.claimedAt, claimFirstJson.task.claimedAt);
  assert.equal(claimSecondJson.task.updated, claimFirstJson.task.updated);

  const search = await call('GET', '/api/search?q=UsageDoc');
  assert.equal(search.status, 200);
  assert.deepEqual(
    search.json.tasks.map(x => x.key),
    ['PID-201'],
  );

  const act = await call('GET', '/api/activity?project=PID&limit=5');
  assert.equal(act.status, 200);
  assert.equal(act.json.activity.length, 5);

  assert.equal((await call('DELETE', `/api/tasks/PID-201/comments/${cmt.json.comment.id}`)).status, 200);
  assert.equal((await call('DELETE', '/api/tasks/PID-201')).status, 200);
  // Deleting PID-201 cascades out of PID-202 deps.
  const t202 = await call('GET', '/api/tasks/PID-202');
  assert.deepEqual(t202.json.task.deps, []);
});

test('a failed disk write on a domain API mutation leaves in-memory state unchanged', async t => {
  const { base, dataFile } = await withServer(t);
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
    const list = await (await fetch(base + '/api/tasks?project=PID', { headers: auth })).json();
    assert.equal(list.rev, 1);
    assert.equal(list.tasks.length, 0);
    db.exec('DROP TRIGGER fail_domain');
  } finally {
    db.close();
  }
});

async function interruptBatch(afterFirstCommit) {
  const state = createDefaultState();
  createProject(state.data, { key: 'AA', name: 'Alpha' });
  const refs = ['First', 'Second'].map(title => createTask(state.data, { project: 'AA', title }).key);
  let store = { state, rev: 0 };
  const res = { destroyed: false };
  const responses = [];
  await handleDomainApi({
    req: { method: 'PATCH', headers: {}, socket: { destroyed: false } },
    res,
    url: new URL('http://localhost/api/tasks'),
    readBody: () => JSON.stringify({ refs, patch: { ifRev: 0, status: 'done' } }),
    getStore: () => store,
    commitState: draft => {
      store = { state: draft, rev: store.rev + 1 };
      if (store.rev === 1) setImmediate(() => afterFirstCommit(store, res));
      return store;
    },
    send: (_, status, body) => responses.push({ status, body }),
  });
  assert.deepEqual(
    store.state.data.tasks.filter(task => refs.includes(task.key)).map(task => task.status),
    ['done', 'todo'],
  );
  return responses;
}

test('a competing write stops a guarded batch and reports its committed prefix', async () => {
  const responses = await interruptBatch(store => {
    store.rev++;
  });
  assert.equal(responses.length, 1);
  const [{ status, body }] = responses;
  assert.equal(status, 409);
  assert.equal(body.error, 'conflict');
  assert.equal(body.rev, 2);
  assert.equal(body.failedRef, 'AA-202');
  assert.deepEqual(
    body.results.map(result => [result.task.key, result.rev]),
    [['AA-201', 1]],
  );
});

test('a disconnected batch stops before writing the remaining tasks', async () => {
  const responses = await interruptBatch((_, res) => {
    res.destroyed = true;
  });
  assert.deepEqual(responses, []);
});

test('streams revision events over GET /api/events for both domain mutations and /api/sync', async t => {
  const { base } = await withServer(t);
  assert.equal((await fetch(base + '/api/events')).status, 401);

  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const streamRes = await fetch(base + '/api/events', { headers: auth, signal: ctrl.signal });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get('content-type'), /^text\/event-stream/);

  const reader = streamRes.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const nextRev = async () => {
    for (;;) {
      const idx = buf.indexOf('\n\n');
      if (idx !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = frame.split('\n').find(l => l.startsWith('data:'));
        if (dataLine) return JSON.parse(dataLine.slice(5).trim()).rev;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('SSE stream ended unexpectedly');
      buf += dec.decode(value, { stream: true }).replace(/\r/g, '');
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
  const noopClaim = await (
    await fetch(base + '/api/tasks/SSE-201/claim', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:sse-worker' },
      body: JSON.stringify({}),
    })
  ).json();
  assert.equal(noopClaim.rev, 3);
  await fetch(base + '/api/tasks', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'SSE', title: 'After noop claim' }),
  });
  assert.equal(await nextRev(), 4);
});

test('archived project detail and project-scoped task queries keep summary counts and task list aligned', async t => {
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

  const detail = await (await fetch(base + '/api/projects/LEG', { headers: auth })).json();
  assert.equal(detail.project.archived, true);
  assert.equal(detail.project.taskCount, 2);
  assert.equal(detail.tasks.length, 2);

  const scoped = await (await fetch(base + '/api/tasks?project=LEG', { headers: auth })).json();
  assert.equal(scoped.tasks.length, 2);

  const globalDefault = await (await fetch(base + '/api/tasks', { headers: auth })).json();
  assert.equal(
    globalDefault.tasks.some(t => t.projectKey === 'LEG'),
    false,
  );

  const globalAll = await (await fetch(base + '/api/tasks?archived=ALL', { headers: auth })).json();
  assert.equal(globalAll.tasks.filter(t => t.projectKey === 'LEG').length, 2);
});

function rawGet(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('gates /api/config token bootstrap to loopback and private Tailscale routes, and verifies tokens via /api/auth', async t => {
  const { port, base } = await withServer(t);

  // Private Tailscale Serve route (Tailscale-User-Login + tailnet CGNAT IP) receives bootstrap token.
  const tsServe = await rawGet(port, '/api/config', {
    host: 'm1-mbp.tail854973.ts.net:8443',
    'tailscale-user-login': 'mitchfultz@gmail.com',
    'x-forwarded-for': '100.101.102.103',
    'x-forwarded-host': 'm1-mbp.tail854973.ts.net:8443',
  });
  assert.deepEqual(tsServe.json, { token: 'secret', authRequired: false });

  // Tailscale IPv6 ULA route also receives bootstrap token.
  const tsV6 = await rawGet(port, '/api/config', {
    host: 'm1-mbp.tail854973.ts.net:8443',
    'tailscale-user-login': 'mitchfultz@gmail.com',
    'x-forwarded-for': 'fd7a:115c:a1e0::1234',
  });
  assert.deepEqual(tsV6.json, { token: 'secret', authRequired: false });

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
    { host: '127.0.0.1:' + port, 'x-forwarded-for': '203.0.113.9' },
    { host: '127.0.0.1:' + port, 'x-real-ip': '198.51.100.4' },
    { host: 'gr8r.example.com' },
    { host: '127.0.0.1:' + port, 'x-forwarded-host': 'gr8r.example.com' },
    { host: '127.0.0.1:' + port, forwarded: 'for=203.0.113.9;proto=https' },
    { host: '127.0.0.1:' + port, forwarded: 'proto=https;host=gr8r.example.com' },
  ]) {
    const denied = await rawGet(port, '/api/config', headers);
    assert.equal(denied.status, 200);
    assert.deepEqual(denied.json, { token: null, authRequired: true });

    const authed = await rawGet(port, '/api/config', { ...headers, authorization: 'Bearer secret' });
    assert.deepEqual(authed.json, { token: 'secret', authRequired: false });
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
  assert.deepEqual(await okAuth.json(), { ok: true });

  // Explicit trustBootstrap: 'none' disables unauthenticated bootstrap even on loopback.
  const strict = await withServer(t, { trustBootstrap: 'none' });
  const strictCfg = await (await fetch(strict.base + '/api/config')).json();
  assert.deepEqual(strictCfg, { token: null, authRequired: true });
});

test('PATCH /api/workspace merges concurrent browser deltas with domain API writes and returns 409 when uninitialized', async t => {
  const { createDefaultState, createProject, createTask, diffWorkspacePatch } = await import('../../src/core/domain.js');
  const { base } = await withServer(t);

  // Uninitialized server rejects PATCH /api/workspace with 409 so client falls back to full /api/sync seed.
  const uninit = await fetch(base + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 5, patch: { collapsed: true } }),
  });
  assert.equal(uninit.status, 409);
  assert.deepEqual(await uninit.json(), { error: 'uninitialized', rev: 0, state: null });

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
  const fastRes = await (
    await fetch(base + '/api/workspace', {
      method: 'PATCH',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRev: 1, patch: diffWorkspacePatch(initial, browser1) }),
    })
  ).json();
  assert.deepEqual(fastRes, { rev: 2, merged: false });

  // Agent creates PID-202 via POST /api/tasks (advancing rev 2 -> 3) while browser at baseRev=2 marks PID-201 done & creates colliding PID-202.
  await fetch(base + '/api/tasks', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'PID', title: 'Agent concurrent task' }),
  });

  const browser2 = structuredClone(browser1);
  browser2.data.tasks.find(x => x.id === t1.id).status = 'done';
  createTask(browser2.data, { project: 'PID', title: 'Browser concurrent task' });

  const mergeRes = await (
    await fetch(base + '/api/workspace', {
      method: 'PATCH',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRev: 2, patch: diffWorkspacePatch(browser1, browser2) }),
    })
  ).json();
  assert.equal(mergeRes.rev, 4);
  assert.equal(mergeRes.merged, true);
  const pidTasks = mergeRes.state.data.tasks.filter(x => x.key.startsWith('PID-'));
  assert.equal(pidTasks.find(x => x.key === 'PID-201').status, 'done');
  assert.equal(pidTasks.find(x => x.key === 'PID-202').title, 'Agent concurrent task');
  assert.equal(pidTasks.find(x => x.key === 'PID-203').title, 'Browser concurrent task');

  // Browser deleting a commented task via PATCH /api/workspace succeeds cleanly with 200 (cascade already removed comment).
  const { addComment, deleteTasks } = await import('../../src/core/domain.js');
  const state4 = mergeRes.state;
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
  assert.deepEqual(await delHttp.json(), { rev: 6, merged: false });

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
  const curLite = await (await fetch(liteSrv.base + '/api/state?lite=1', { headers: auth })).json();
  const descDraft = structuredClone(curLite.state);
  const targetTask = descDraft.data.tasks[0];
  targetTask.desc = '<p>Updated <b>rich</b> note</p>';
  const descPatchRes = await (
    await fetch(liteSrv.base + '/api/workspace?lite=1', {
      method: 'PATCH',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRev: curLite.rev, patch: diffWorkspacePatch(curLite.state, descDraft) }),
    })
  ).json();
  assert.equal(descPatchRes.rev, 2);
  assert.equal(descPatchRes.merged, false);
  assert.equal(descPatchRes.state, undefined);
  assert.equal(descPatchRes.deltas?.length, 1);
  assert.equal(descPatchRes.deltas[0].upserts?.tasks?.[0]?.descMd, 'Updated **rich** note');
});

test('POST /api/github/pull-requests and HMAC POST /api/webhooks/github link PRs idempotently', async t => {
  const { createHmac } = await import('node:crypto');
  const unconfigured = await withServer(t);
  const res503 = await fetch(unconfigured.base + '/api/webhooks/github', { method: 'POST', body: '{}' });
  assert.equal(res503.status, 503);

  const secret = 'whsec_test_secret';
  const { base } = await withServer(t, { webhookSecret: secret });

  await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Pi Durable', key: 'PID' }),
  });
  await fetch(base + '/api/tasks', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'PID', title: 'PR Autofix Loop', status: 'progress' }),
  });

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
  const deliver = signature =>
    fetch(base + '/api/webhooks/github', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': 'delivery-1', 'x-hub-signature-256': signature },
      body: whBody,
    });
  const okWh = await deliver(sig);
  assert.equal(okWh.status, 200);
  const whJson = await okWh.json();
  assert.equal(whJson.changed, true);
  assert.equal(whJson.updated[0].status, 'review');
  const revAfterOpen = whJson.rev;
  assert.equal((await deliver('invalid')).status, 401);
  const duplicate = await (await deliver(sig)).json();
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.rev, revAfterOpen);

  // Re-sending identical PR via POST /api/github/pull-requests is idempotent and does not bump rev.
  const repeatRes = await (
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
    })
  ).json();
  assert.equal(repeatRes.changed, false);
  assert.equal(repeatRes.rev, revAfterOpen);
});

test('only changed blob reference counts touch metadata, consuming leases and releasing the last reference', async t => {
  const { base, tmp } = await withServer(t, { blobDeleteGraceMs: 0 });
  const upload = () => fetch(base + '/api/blobs', { method: 'POST', headers: auth, body: 'hello' }).then(r => r.json());
  const { blobId } = await upload();
  await upload();
  const file = path.join(tmp, 'blobs', blobId);
  const meta = () => JSON.parse(fs.readFileSync(file + '.json', 'utf8'));
  const patch = async files => {
    const r = await fetch(base + '/api/workspace', { method: 'PATCH', headers: auth, body: JSON.stringify({ patch: { files } }) });
    assert.equal(r.status, 200);
  };
  const initial = createDefaultState();
  initial.data.files = [{ id: 'one', blobId }];
  assert.equal((await fetch(base + '/api/sync', { method: 'POST', headers: auth, body: JSON.stringify({ baseRev: 0, state: initial }) })).status, 200);
  assert.equal(meta().pending, false);
  assert.equal(meta().leases.length, 1);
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

test('blob MIME validation covers uploads, stored metadata and duplicate uploads', async t => {
  const { base, tmp } = await withServer(t);
  const upload = type => fetch(`${base}/api/blobs`, { method: 'POST', headers: { ...auth, 'content-type': type }, body: 'hello' }).then(res => res.json());
  const { blobId, mime } = await upload('invalid type');
  const metadata = path.join(tmp, 'blobs', `${blobId}.json`);
  const read = () => JSON.parse(fs.readFileSync(metadata, 'utf8'));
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
  test(`a failed ${file} rename leaves no temporary files`, async t => {
    const { base, tmp } = await withServer(t);
    const dir = path.join(tmp, 'blobs');
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (src, dest) => {
      if (dest.endsWith('.json') === (file === 'metadata')) throw new Error('rename failed');
      rename(src, dest);
    });
    const response = await fetch(`${base}/api/blobs`, { method: 'POST', headers: auth, body: 'hello' });
    assert.equal(response.status, 500);
    assert.deepEqual(
      fs.readdirSync(dir).filter(name => name.endsWith('.tmp')),
      [],
    );
  });
}

test('startup sweeps abandoned blob and metadata temporary files', async t => {
  const root = sqliteDir(t);
  const dir = path.join(root, 'blobs');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(dir, 'keep.tmp'));
  for (const name of ['blob.tmp', 'blob.json.123.456.tmp', 'keep.json']) fs.writeFileSync(path.join(dir, name), '');
  const srv = await startServer({ token: 'secret', dataFile: path.join(root, 'state.sqlite') });
  await srv.close();
  assert.deepEqual(fs.readdirSync(dir).sort(), ['keep.json', 'keep.tmp']);
});

test('/api/blobs enforces auth, cookie-backed <img> reads, CSP sandbox, and attachment disposition for unsafe types', async t => {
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
  const pngMeta = await upPng.json();

  const upSvg = await fetch(base + '/api/blobs', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'image/svg+xml', 'x-file-name': 'evil.svg' },
    body: Buffer.from('<svg onload="alert(1)"/>'),
  });
  assert.equal(upSvg.status, 201);
  const svgMeta = await upSvg.json();

  // Sign in via POST /api/auth to receive HttpOnly gr8r_blob cookie for browser <img> tags.
  const authRes = await fetch(base + '/api/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'secret' }),
  });
  const setCookie = authRes.headers.get('set-cookie') || '';
  const cookiePair = setCookie.split(';')[0];
  assert.match(cookiePair, /^gr8r_blob=[0-9a-f]{64}$/);

  // PNG serves inline with sandbox CSP via cookie alone (no Authorization header).
  const getPng = await fetch(base + pngMeta.url, { headers: { cookie: cookiePair } });
  assert.equal(getPng.status, 200);
  assert.match(getPng.headers.get('content-disposition') || '', /^inline; filename="shot\.png"$/);
  assert.match(getPng.headers.get('content-security-policy') || '', /sandbox/);
  assert.deepEqual(Buffer.from(await getPng.arrayBuffer()), pngBytes);

  // SVG is forced to Content-Disposition: attachment to prevent active content execution.
  const getSvg = await fetch(base + svgMeta.url, { headers: { cookie: cookiePair } });
  assert.equal(getSvg.status, 200);
  assert.match(getSvg.headers.get('content-disposition') || '', /^attachment; filename="evil\.svg"$/);

  // Non-ASCII filenames serve 200 with RFC 5987 filename* without throwing ERR_INVALID_CHAR.
  const upUni = await fetch(base + '/api/blobs', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'image/png', 'x-file-name': encodeURIComponent('Übersicht 🙂.png') },
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]),
  });
  assert.equal(upUni.status, 201);
  const uniMeta = await upUni.json();
  const getUni = await fetch(base + `/api/blobs/${uniMeta.blobId}`, { headers: { cookie: cookiePair } });
  assert.equal(getUni.status, 200);
  assert.match(getUni.headers.get('content-disposition') || '', /filename\*=UTF-8''%C3%9Cbersicht%20%F0%9F%99%82\.png/);

  // Identical bytes uploaded under two different names/MIMEs preserve both sidecar fallback and per-attachment URLs.
  const sharedBytes = Buffer.from('%PDF-1.4 shared payload');
  const upFirst = await (
    await fetch(base + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/pdf', 'x-file-name': 'spec.pdf' },
      body: sharedBytes,
    })
  ).json();
  const upSecond = await (
    await fetch(base + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'text/plain', 'x-file-name': 'notes.txt' },
      body: sharedBytes,
    })
  ).json();
  assert.equal(upFirst.blobId, upSecond.blobId);
  const bareFirst = await fetch(base + `/api/blobs/${upFirst.blobId}`, { headers: auth });
  assert.equal(bareFirst.headers.get('content-type'), 'application/pdf');
  assert.match(bareFirst.headers.get('content-disposition') || '', /filename="spec\.pdf"/);
  const secondByUrl = await fetch(base + upSecond.url, { headers: auth });
  assert.equal(secondByUrl.headers.get('content-type'), 'text/plain');
  assert.match(secondByUrl.headers.get('content-disposition') || '', /filename="notes\.txt"/);

  // Malformed percent-encoding returns 400 cleanly without throwing URIError.
  assert.equal((await fetch(base + '/api/blobs/%E0%A4%A', { headers: auth })).status, 400);

  // Oversized uploads return a clean 413 JSON error instead of ECONNRESET.
  const tooBig = await fetch(base + '/api/blobs', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/octet-stream', 'x-file-name': 'oversized.bin' },
    body: Buffer.alloc(maxBlobBytes + 1, 0x61),
  });
  assert.equal(tooBig.status, 413);
  assert.deepEqual(await tooBig.json(), { error: `Blob exceeds ${maxBlobBytes} bytes limit` });

  // Concurrent content-addressed re-upload + delete preserves the in-flight upload lease until attached, and rejects missing blobIds.
  await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Race Test', key: 'RCE' }),
  });
  const raceBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb, 0xcc]);
  const upA = await (
    await fetch(base + '/api/blobs', { method: 'POST', headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'a.png' }, body: raceBytes })
  ).json();
  const fileA = await (
    await fetch(base + '/api/files', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'RCE', name: 'a.png', blobId: upA.blobId, sizeBytes: upA.sizeBytes, mime: upA.mime }),
    })
  ).json();
  // Caller B re-uploads same bytes while A's attachment exists, then A deletes before B calls POST /api/files.
  const upB = await (
    await fetch(base + '/api/blobs', { method: 'POST', headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'b.png' }, body: raceBytes })
  ).json();
  await fetch(base + `/api/files/${fileA.file.id}`, { method: 'DELETE', headers: auth });
  const attachB = await fetch(base + '/api/files', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'RCE', name: 'b.png', blobId: upB.blobId, sizeBytes: upB.sizeBytes, mime: upB.mime }),
  });
  assert.equal(attachB.status, 201);
  const fileB = await attachB.json();
  assert.equal((await fetch(base + `/api/blobs/${upB.blobId}`, { headers: auth })).status, 200);
  // Once B also deletes (no remaining upload lease), the blob is GC'd and re-attaching without upload returns 409.
  await fetch(base + `/api/files/${fileB.file.id}`, { method: 'DELETE', headers: auth });
  assert.equal((await fetch(base + `/api/blobs/${upB.blobId}`, { headers: auth })).status, 404);
  const missingBlobAttach = await fetch(base + '/api/files', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'RCE', name: 'ghost.png', blobId: upB.blobId }),
  });
  assert.equal(missingBlobAttach.status, 409);

  // Malformed non-array files in /api/sync are rejected with 400, while malformed task attachments do not poison subsequent writes.
  const cur = await (await fetch(base + '/api/state', { headers: auth })).json();
  const badFilesState = structuredClone(cur.state);
  badFilesState.data.files = {};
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
  malformedAttachmentsState.data.tasks = [{ id: 't_bad', title: 'Bad container', attachments: {} }];
  const syncBad = await fetch(base + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: cur.rev, state: malformedAttachmentsState }),
  });
  assert.equal(syncBad.status, 200);
  const afterBadProj = await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Still Writable', key: 'SWR' }),
  });
  assert.equal(afterBadProj.status, 201);

  // Orphaned POST /api/blobs uploads are automatically reclaimed once blobLeaseMs expires.
  const shortLease = await withServer(t, { trustBootstrap: 'none', blobLeaseMs: 80 });
  const orphanUp = await (
    await fetch(shortLease.base + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'orphan.png' },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xdd]),
    })
  ).json();
  assert.equal((await fetch(shortLease.base + `/api/blobs/${orphanUp.blobId}`, { headers: auth })).status, 200);
  await new Promise(r => setTimeout(r, 130));
  assert.equal((await fetch(shortLease.base + `/api/blobs/${orphanUp.blobId}`, { headers: auth })).status, 404);

  // Restarting the server before an in-flight upload is attached preserves its lease across restart, while missing-blob workspace patches return 409.
  const restartDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-restart-'));
  t.after(() => fs.rmSync(restartDir, { recursive: true, force: true }));
  const dataFile = path.join(restartDir, 'state.sqlite');
  const distDir = path.join(restartDir, 'dist');
  fs.mkdirSync(distDir);
  const srv1 = await startServer({ port: 0, token: 'secret', dataFile, distDir, trustBootstrap: 'none', blobLeaseMs: 80 });
  const base1 = `http://127.0.0.1:${srv1.port}`;
  const pRes = await (
    await fetch(base1 + '/api/projects', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Restart Safe', key: 'RST' }),
    })
  ).json();
  const tRes = await (
    await fetch(base1 + '/api/tasks', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'RST', title: 'Initial title' }),
    })
  ).json();
  const preRestartUp = await (
    await fetch(base1 + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'survive.png' },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xee, 0xff]),
    })
  ).json();
  await srv1.close();

  const srv2 = await startServer({ port: 0, token: 'secret', dataFile, distDir, trustBootstrap: 'none', blobLeaseMs: 80 });
  const base2 = `http://127.0.0.1:${srv2.port}`;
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
              project: pRes.project.id,
              blobId: `  ${preRestartUp.blobId.toUpperCase()}  `,
              mime: 'image/png',
              sizeBytes: 6,
            },
          ],
        },
      },
    }),
  });
  assert.equal(patchOk.status, 200);
  await new Promise(r => setTimeout(r, 120));
  assert.equal((await fetch(base2 + `/api/blobs/${preRestartUp.blobId}`, { headers: auth })).status, 200);

  // PATCH /api/workspace with a missing blob + an unrelated task edit preserves the task edit and strips only the dead attachment.
  const patchMissingBlob = await fetch(base2 + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      baseRev: tRes.rev + 1,
      patch: {
        tasks: {
          updated: {
            [tRes.task.id]: { fields: { set: { title: 'LOCAL UNSYNCED EDIT' } } },
          },
        },
        files: {
          created: [{ id: 'f_missing', name: 'missing.png', project: pRes.project.id, blobId: 'A'.repeat(64), mime: 'image/png', sizeBytes: 6 }],
        },
      },
    }),
  });
  assert.equal(patchMissingBlob.status, 200);
  const patchMissingJson = await patchMissingBlob.json();
  assert.equal(patchMissingJson.merged, true);
  assert.deepEqual(patchMissingJson.droppedFiles, ['missing.png']);
  assert.equal(patchMissingJson.state.data.tasks.find(x => x.id === tRes.task.id).title, 'LOCAL UNSYNCED EDIT');
  assert.equal(
    patchMissingJson.state.data.files.some(f => f.id === 'f_missing'),
    false,
  );

  // SQLite state loss + restart preserves surviving blobs for browser POST /api/sync re-seed, while stripping missing rev-0 blob refs.
  const savedClientState = structuredClone(patchMissingJson.state);
  savedClientState.data.files.push({ id: 'f_dead_sync', name: 'dead-sync.png', project: pRes.project.id, blobId: 'b'.repeat(64) });
  await srv2.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dataFile + suffix, { force: true });
  await new Promise(r => setTimeout(r, 80));

  const srv3 = await startServer({ port: 0, token: 'secret', dataFile, distDir, trustBootstrap: 'none', blobLeaseMs: 80 });
  const base3 = `http://127.0.0.1:${srv3.port}`;
  await new Promise(r => setTimeout(r, 110));
  // Even an intervening domain mutation + another server restart after SQLite state loss does not wipe settled blobs before /api/sync re-seeds.
  const interveningProj = await (
    await fetch(base3 + '/api/projects', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Intervening CLI Write', key: 'INT' }),
    })
  ).json();
  assert.equal((await fetch(base3 + `/api/blobs/${preRestartUp.blobId}`, { headers: auth })).status, 200);
  await srv3.close();
  await new Promise(r => setTimeout(r, 80));

  const srv4 = await startServer({ port: 0, token: 'secret', dataFile, distDir, trustBootstrap: 'none', blobLeaseMs: 80 });
  t.after(() => srv4.close());
  const base4 = `http://127.0.0.1:${srv4.port}`;
  assert.equal((await fetch(base4 + `/api/blobs/${preRestartUp.blobId}`, { headers: auth })).status, 200);
  const reseed = await fetch(base4 + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: interveningProj.rev, state: savedClientState }),
  });
  assert.equal(reseed.status, 200);
  const reseedJson = await reseed.json();
  assert.deepEqual(reseedJson.droppedFiles, ['dead-sync.png']);
  assert.equal(
    reseedJson.state.data.files.some(f => f.id === 'f_survive'),
    true,
  );
  assert.equal(
    reseedJson.state.data.files.some(f => f.id === 'f_dead_sync'),
    false,
  );
  assert.equal((await fetch(base4 + `/api/blobs/${preRestartUp.blobId}`, { headers: auth })).status, 200);

  // Deleting a file/task hides GET /api/blobs/:sha immediately (404), restores cleanly on Undo within blobDeleteGraceMs, and unlinks from disk after grace expiry.
  const undoSrv = await withServer(t, { trustBootstrap: 'none', blobLeaseMs: 120, blobDeleteGraceMs: 80 });
  const undoProj = await (
    await fetch(undoSrv.base + '/api/projects', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Undo Project', key: 'UND' }),
    })
  ).json();
  const undoUp = await (
    await fetch(undoSrv.base + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'undo.png' },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x77, 0x88]),
    })
  ).json();
  const undoFile = await (
    await fetch(undoSrv.base + '/api/files', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'UND', name: 'undo.png', blobId: undoUp.blobId, sizeBytes: 6, mime: 'image/png' }),
    })
  ).json();
  const beforeDelSnap = await (await fetch(undoSrv.base + '/api/state', { headers: auth })).json();
  const delPatch = await fetch(undoSrv.base + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: beforeDelSnap.rev, patch: { files: { deleted: [undoFile.file.id] } } }),
  });
  assert.equal(delPatch.status, 200);
  assert.equal((await fetch(undoSrv.base + `/api/blobs/${undoUp.blobId}`, { headers: auth })).status, 404);

  const restorePatch = await fetch(undoSrv.base + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      baseRev: beforeDelSnap.rev + 1,
      patch: { files: { created: [beforeDelSnap.state.data.files[0]] } },
    }),
  });
  assert.equal(restorePatch.status, 200);
  const restoreJson = await restorePatch.json();
  assert.equal(restoreJson.droppedFiles, undefined);
  assert.equal((await fetch(undoSrv.base + `/api/blobs/${undoUp.blobId}`, { headers: auth })).status, 200);

  await fetch(undoSrv.base + `/api/files/${undoFile.file.id}`, { method: 'DELETE', headers: auth });
  await new Promise(r => setTimeout(r, 130));
  assert.equal(fs.existsSync(path.join(path.dirname(undoSrv.dataFile), 'blobs', undoUp.blobId)), false);
  assert.ok(undoProj.project.id);
});

test('SqliteWorkspaceStore diffs plain-object metadata keys into compact metaPatched deltas', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-meta-patch-'));
  const store = new SqliteWorkspaceStore(path.join(dir, 'state.sqlite'));
  try {
    const watermarks = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`fitchmultz/repo#${i}`, 1_700_000_000_000 + i]));
    const initial = createDefaultState();
    initial.data.prWatermarks = watermarks;
    const rev1 = store.commit(initial, { rev: 0, state: null });

    const beforeUpdate = structuredClone(rev1.state);
    const updated = structuredClone(rev1.state);
    updated.data.prWatermarks['fitchmultz/repo#2000'] = 1_700_000_009_999;
    updated.data.prWatermarks['fitchmultz/repo#0'] = 1_700_000_010_000;
    const rev2 = store.commit(updated, rev1);

    const row2 = store.db.prepare('SELECT delta_json FROM rev_log WHERE rev=?').get(rev2.rev);
    assert.ok(row2.delta_json.length < 512, `expected compact delta, got ${row2.delta_json.length} bytes`);
    const changes2 = store.changes(rev1.rev, rev2.rev);
    assert.equal(changes2.deltas[0].metaChanged, undefined);
    assert.deepEqual(changes2.deltas[0].metaPatched, {
      'data.prWatermarks': {
        set: { 'fitchmultz/repo#0': 1_700_000_010_000, 'fitchmultz/repo#2000': 1_700_000_009_999 },
      },
    });
    assert.deepEqual(applyDeltas(beforeUpdate, changes2.deltas), rev2.state);
    assert.equal(beforeUpdate.data.prWatermarks['fitchmultz/repo#2000'], undefined);

    const removed = structuredClone(rev2.state);
    delete removed.data.prWatermarks['fitchmultz/repo#1'];
    removed.data.nestedMeta = { a: { x: 1 }, b: 2 };
    const rev3 = store.commit(removed, rev2);

    const nestedUpdated = structuredClone(rev3.state);
    nestedUpdated.data.nestedMeta.a = { x: 2 };
    const rev4 = store.commit(nestedUpdated, rev3);

    const reordered = structuredClone(rev4.state);
    reordered.data.nestedMeta = { b: 2, a: { x: 2 } };
    const rev5 = store.commit(reordered, rev4);

    const changes2to5 = store.changes(rev2.rev, rev5.rev);
    assert.deepEqual(changes2to5.deltas[0].metaPatched, { 'data.prWatermarks': { unset: ['fitchmultz/repo#1'] } });
    assert.deepEqual(changes2to5.deltas[0].metaChanged, { 'data.nestedMeta': { a: { x: 1 }, b: 2 } });
    assert.deepEqual(changes2to5.deltas[1].metaPatched, { 'data.nestedMeta': { set: { a: { x: 2 } } } });
    assert.equal(changes2to5.deltas[2].metaPatched, undefined);
    assert.equal(changes2to5.deltas[2].metaChanged, undefined);
    assert.deepEqual(applyDeltas(rev2.state, changes2to5.deltas), rev4.state);
    assert.deepEqual(store.read().state, rev5.state);

    const withProto = structuredClone(rev5.state);
    Object.defineProperty(withProto.data.nestedMeta, '__proto__', { value: 42, enumerable: true, writable: true, configurable: true });
    const rev6 = store.commit(withProto, rev5);
    const changes6 = store.changes(rev5.rev, rev6.rev);
    const expectedProtoSet = Object.create(null);
    expectedProtoSet['__proto__'] = 42;
    assert.deepEqual(changes6.deltas[0].metaPatched, { 'data.nestedMeta': { set: { ...expectedProtoSet } } });
    assert.deepEqual(applyDeltas(rev5.state, changes6.deltas), store.read().state);
    assert.equal(Object.hasOwn(applyDeltas(rev5.state, changes6.deltas).data.nestedMeta, '__proto__'), true);
    assert.equal({}.polluted, undefined);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/sync validates baseRev, workspace collections, prefs, views, and collapsed strictly', async t => {
  const { base } = await withServer(t);
  const postSync = body => fetch(base + '/api/sync', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const seed = createDefaultState();
  assert.equal((await postSync({ baseRev: 0, state: seed })).status, 200);
  const before = await (await fetch(base + '/api/state', { headers: auth })).json();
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
    { ...seed, views: JSON.parse('{"__proto__":{}}') },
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
  assert.deepEqual(await (await fetch(base + '/api/state', { headers: auth })).json(), before);
});

test('oversized JSON requests return 413 cleanly on /api/sync, /api/webhooks/github, and /api/auth', async t => {
  const { base } = await withServer(t, { webhookSecret: 'whsec_test' });
  const big = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61);
  for (const endpoint of ['/api/sync', '/api/webhooks/github', '/api/auth']) {
    const res = await fetch(base + endpoint, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: big,
    });
    assert.equal(res.status, 413, endpoint);
    const body = await res.json();
    assert.match(body.error, /10 MB/);
  }
});

test('batch POST /api/tasks rejects non-object elements with 400', async t => {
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

test('applyDeltas validates delta arrays, skips malformed upserts, and guards unsafe top-level keys', () => {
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
      metaChanged: JSON.parse('{"data.__proto__":{"polluted":true},"state.constructor":{"polluted":true},"state.data":null}'),
      metaPatched: JSON.parse('{"data.prototype":{"set":{"polluted":true}}}'),
      metaDeleted: ['data.__proto__', 'state.constructor', 'state.data'],
      liteFeeds: { counts: JSON.parse('{"__proto__":{"polluted":true},"activityTotal":5}') },
    },
  ]);
  assert.equal({}.polluted, undefined);
  assert.ok(next.data && typeof next.data === 'object');
  assert.equal(next.data.tasks[0].id, 't_ok');
  assert.ok(next.data.tasks.every(row => row && typeof row.id === 'string'));
  assert.equal(Object.hasOwn(next.data, 'activityTotal'), false);
});
