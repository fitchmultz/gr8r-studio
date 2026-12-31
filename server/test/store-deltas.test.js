import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyTaskPatch } from '../../src/core/domain/edit-task.js';
import { applyWorkspacePatch } from '../../src/core/domain/merge.js';
import { createDefaultState } from '../../src/core/domain/base.js';
import { createProject } from '../../src/core/domain/projects.js';
import { createTask, deleteTasks } from '../../src/core/domain/tasks.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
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
import { parse, record, required, rows } from './json-helpers.js';
import { deltasSince, openStore } from './server-harness.js';

/** @import { WorkspaceState } from '../../types/fork-domain.js' */

/** @param {import('node:test').TestContext} t */
function stubViewStorage(t) {
  t.after(() => hydrate(null));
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

await test('cold-boot offline edits rebase without deleting seeded or remote records', ctx => {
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
});

/** @param {import('node:test').TestContext} t */
function openFeed(t) {
  stubViewStorage(t);
  const cleanup = new DisposableStack();
  t.after(() => cleanup.dispose());
  const store = openStore(cleanup, ':memory:');
  const state = createDefaultState();
  state.data.notifs = Array.from({ length: 1000 }, (_, i) => ({ id: 'm' + String(i), at: 1000 - i, read: i >= 500, text: 't', snippet: '' }));
  const initial = store.commit(state, store.read(), { isFullSync: true });
  adoptSyncedState(initial.rev, liteState(initial.state));
  assert.equal(S.data.notifs.length, 400);
  return { store, initial };
}

/** @param {WorkspaceState} state @param {number} rev */
function finishPaging(state, rev) {
  const ordered = state.data.notifs.toSorted((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const counts = { notifTotal: ordered.length, unreadInboxCount: ordered.filter(n => n.read !== true).length };
  assert.equal(S.data.notifTotal, ordered.length);
  for (let offset = required(getSyncedBase()).data.notifs.length; offset < ordered.length; offset += 200) {
    assert.equal(appendFeedPage('notifs', ordered.slice(offset, offset + 200), counts, rev), true);
    assert.equal(required(getSyncedBase()).data.notifs.length, Math.min(offset + 200, ordered.length));
  }
  assert.deepEqual(
    S.data.notifs.map(n => n.id),
    ordered.map(n => n.id),
  );
}

await test('backfilling a feed keeps server unread counts and does not queue deletions with local edits', t => {
  const { initial } = openFeed(t);
  assert.equal(unreadNotifCount(), 500);
  required(S.data.tasks[0]).title = 'Pending local edit';
  save();
  finishPaging(initial.state, initial.rev);
  assert.equal(diffWorkspacePatch(required(getSyncedBase()), required(getPendingSave())).notifs, undefined);
});

for (const source of ['live update', 'workspace patch']) {
  await test(`paging across a ${source} retains the entire feed in order`, t => {
    const { store, initial } = openFeed(t);
    appendFeedPage('notifs', initial.state.data.notifs.slice(400, 600), { notifTotal: 1000, unreadInboxCount: 500 }, initial.rev);
    const draft = structuredClone(initial.state);
    const notification = { id: 'new', at: 2000, read: false, text: 'assigned you', snippet: '' };
    if (source === 'workspace patch') {
      applyWorkspacePatch(draft, { notifs: { created: [notification] } });
    } else {
      draft.data.notifs.unshift(notification);
    }
    const updated = store.commit(draft, initial);
    adoptDeltas(updated.rev, deltasSince(store, initial.rev, updated.rev));
    assert.equal(S.data.notifs.length, 601);
    assert.equal(required(S.data.notifs[0]).id, 'new');
    finishPaging(updated.state, updated.rev);
  });
}

await test('a live delta invalidates an in-flight page without losing the displaced last row', t => {
  const { store, initial } = openFeed(t);
  const stale = initial.state.data.notifs.slice(400, 600);
  const draft = structuredClone(initial.state);
  draft.data.notifs.unshift({ id: 'new', at: 2000, read: false, text: 'live', snippet: '' });
  const updated = store.commit(draft, initial);
  adoptDeltas(updated.rev, deltasSince(store, initial.rev, updated.rev));
  assert.equal(appendFeedPage('notifs', stale, { notifTotal: 1000, unreadInboxCount: 500 }, initial.rev), false);
  finishPaging(updated.state, updated.rev);
});

await test('rebasing two queued edits onto a truncated feed preserves the later edit and all pages', t => {
  const { initial } = openFeed(t);
  const counts = { notifTotal: 1000, unreadInboxCount: 500 };
  appendFeedPage('notifs', initial.state.data.notifs.slice(400, 600), counts, initial.rev);
  required(S.data.tasks[0]).title = 'Save 1';
  save();
  const first = required(getPendingSave());
  required(S.data.tasks[0]).title = 'Save 2';
  save();
  appendFeedPage('notifs', initial.state.data.notifs.slice(600, 800), counts, initial.rev);
  const merged = structuredClone(initial.state);
  merged.data.tasks = structuredClone(first.data.tasks);
  rebasePendingSave(2, liteState(merged), first);
  assert.equal(required(S.data.tasks[0]).title, 'Save 2');
  assert.deepEqual(S.data.notifs, liteState(merged).data.notifs);
  finishPaging(merged, 2);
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

await test('malformed metadata paths cannot add fields to a workspace', () => {
  const baseState = createDefaultState();
  const before = structuredClone(baseState);
  assert.deepEqual(applyDeltas(baseState, [{ metaChanged: { dataX: 'bad', stateY: 'bad2', '.foo': 'bad3' } }]), before);
});
