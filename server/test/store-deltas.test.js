import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyTaskPatch } from '../../src/core/domain/edit-task.js';
import { applyWorkspacePatch } from '../../src/core/domain/merge.js';
import { createDefaultState } from '../../src/core/domain/base.js';
import { createProject } from '../../src/core/domain/projects.js';
import { createTask, deleteTasks } from '../../src/core/domain/tasks.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { isMetaField, isMetaKey } from '../../src/core/sync/wire.js';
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
import { liteState } from '../sqlite-deltas.js';
import { SqliteWorkspaceStore } from '../store-sqlite.js';
import { parse, record, required, rows } from './json-helpers.js';
import { deltasSince } from './server-harness.js';

/** @param {import('node:test').TestContext} t */
function stubViewStorage(t) {
  t.mock.getter(globalThis, 'localStorage', () => ({
    length: 0,
    clear() {},
    key: () => null,
    getItem: () => null,
    removeItem() {},
    setItem() {},
  }));
}

await test('undoing a task deletion restores its comment and dependency without reverting concurrent tasks', ctx => {
  stubViewStorage(ctx);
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

await test('rebasing a rejected save preserves local edits, later clicks, and the server’s new records', ctx => {
  stubViewStorage(ctx);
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
  stubViewStorage(ctx);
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
  const tasks = rows(data['tasks']);
  assert.equal(required(tasks[0])['id'], 't_ok');
  assert.deepEqual(tasks.slice(1), baseState.data.tasks);
  assert.deepEqual(data['projects'], baseState.data.projects);
  assert.ok(tasks.every(row => typeof row['id'] === 'string'));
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

await test('isMetaField rejects dotless data/state prefixes and applyDeltas never creates an empty key', () => {
  const baseState = createDefaultState();
  assert.equal(isMetaField('dataX'), false);
  assert.equal(isMetaKey('dataX'), false);
  assert.equal(isMetaField('stateY'), false);
  assert.equal(isMetaField('.foo'), false);
  const dotlessNext = applyDeltas(baseState, [{ metaChanged: { dataX: 'bad', stateY: 'bad2' } }]);
  assert.ok(dotlessNext);
  assert.equal(Object.hasOwn(dotlessNext, ''), false);
});
