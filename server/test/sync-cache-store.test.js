import assert from 'node:assert/strict';
import { test } from 'node:test';
import { todayDate } from '../../src/core/dates.js';
import { createDefaultState } from '../../src/core/domain/base.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { createProject } from '../../src/core/domain/projects.js';
import { createTask, deleteTasks } from '../../src/core/domain/tasks.js';
import {
  S,
  TODAY,
  adoptSyncedState,
  appendFeedPage,
  captureTaskRemoval,
  getPendingSave,
  getSyncedBase,
  hydrate,
  loadCache,
  rebasePendingSave,
  refreshToday,
  save,
  saveViewState,
  setOnPersistError,
} from '../../src/core/store.js';
import { isWireRecord } from '../../src/core/sync/wire.js';
import {
  A,
  closeCache,
  flushImmediate,
  groupTasks,
  hasActiveFeedFilter,
  patchProp,
  readCache,
  renderShell,
  setupBrowserEnv,
  writeCache,
} from './sync-harness.js';

/**
 * @typedef {{ close: () => void; objectStoreNames: { contains: () => boolean }; onversionchange?: (() => void) | null; transaction: () => FakeTx }} FakeDb
 * @typedef {{ oncomplete: (() => void) | null; onabort: (() => void) | null; error: Error | null; objectStore: () => { get: (k: string) => FakeGetRequest; put: (v: unknown, k: string) => void } }} FakeTx
 * @typedef {{ result: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null }} FakeGetRequest
 * @typedef {{ onupgradeneeded: (() => void) | null; onblocked: (() => void) | null; onerror: (() => void) | null; onsuccess: (() => void) | null; error: Error | null; result: FakeDb | { close: () => void } | null }} FakeOpenRequest
 */

/** @template {object} T @param {T} target */
function idbTarget(target) {
  return Object.assign(target, {
    /** @param {string} event @param {() => void} listener */
    addEventListener(event, listener) {
      Object.defineProperty(target, `on${event}`, { configurable: true, writable: true, value: listener });
    },
  });
}

/** @param {Map<string, unknown>} storeMap @param {() => void} [onClose] @returns {FakeDb} */
function createFakeDb(storeMap, onClose) {
  return idbTarget({
    objectStoreNames: { contains: () => true },
    onversionchange: null,
    close() {
      onClose?.();
    },
    transaction() {
      /** @type {FakeTx} */
      const tx = idbTarget({
        oncomplete: null,
        onabort: null,
        error: null,
        objectStore: () => ({
          get: key => {
            /** @type {FakeGetRequest} */
            const req = idbTarget({ result: storeMap.get(key), onsuccess: null, onerror: null });
            queueMicrotask(() => {
              req.onsuccess?.();
            });
            return req;
          },
          put: (value, key) => {
            storeMap.set(key, value);
            queueMicrotask(() => {
              tx.oncomplete?.();
            });
          },
        }),
      });
      return tx;
    },
  });
}

/**
 * @param {import('node:test').TestContext} t
 * @param {(req: FakeOpenRequest, call: number) => void} onOpen
 */
function installFakeIdb(t, onOpen) {
  let calls = 0;
  patchProp(t, globalThis, 'indexedDB', {
    open() {
      calls++;
      /** @type {FakeOpenRequest} */
      const req = idbTarget({ onupgradeneeded: null, onblocked: null, onerror: null, onsuccess: null, error: null, result: null });
      onOpen(req, calls);
      return req;
    },
  });
  t.after(closeCache);
  return { calls: () => calls };
}

/** @param {string} id @param {number} at @returns {import('../../types/fork-domain.js').WorkspaceNotif} */
const notif = (id, at) => ({ id, at, read: false, type: 'mention', text: id, snippet: '' });

await test('idb retries after transient open failure or block, closes abandoned late connections, and clears persist alert', async t => {
  setupBrowserEnv(t);
  /** @type {string[]} */
  const rendered = [];
  setOnPersistError(() => {
    rendered.push(renderShell());
  });
  assert.doesNotMatch(renderShell(), /Changes not saved locally/);
  /** @type {Map<string, unknown>} */
  const storeMap = new Map();
  let lateClosed = false;
  let versionClosed = false;
  /** @type {FakeOpenRequest | undefined} */
  let lateReq;
  /** @type {FakeDb | undefined} */
  let lastDb;
  const idb = installFakeIdb(t, (req, call) => {
    if (call === 1) {
      queueMicrotask(() => {
        req.error = new Error('transient');
        req.onerror?.();
      });
    } else if (call === 2) {
      lateReq = req;
      queueMicrotask(() => {
        req.onblocked?.();
      });
    } else {
      lastDb = createFakeDb(storeMap, () => {
        versionClosed = true;
      });
      req.result = lastDb;
      queueMicrotask(() => {
        req.onsuccess?.();
      });
    }
  });

  assert.equal(await writeCache({ ...createDefaultState(), rev: 1 }), false);
  save();
  await flushImmediate();
  assert.match(S.ui.persistError ?? '', /unavailable/i);
  assert.equal(rendered.length, 1);
  assert.match(rendered[0] ?? '', /class="offline-bar"[^>]*role="alert"[\s\S]*Changes not saved locally\.[\s\S]*unavailable/i);
  assert.match(renderShell(), /Changes not saved locally\.[\s\S]*Reloading may lose unsaved edits\./);

  assert.equal(await readCache(), undefined);
  assert.ok(lateReq);
  lateReq.result = {
    close() {
      lateClosed = true;
    },
  };
  lateReq.onsuccess?.();
  assert.equal(lateClosed, true);

  const snapshot = { ...createDefaultState(), rev: 2 };
  assert.equal(await writeCache(snapshot), true);
  assert.deepEqual(await readCache(), snapshot);
  assert.equal(idb.calls(), 3);

  save();
  await flushImmediate();
  assert.equal(S.ui.persistError, '');
  assert.equal(rendered.length, 2);
  assert.doesNotMatch(rendered[1] ?? '', /Changes not saved locally/);
  assert.doesNotMatch(renderShell(), /Changes not saved locally/);

  lastDb?.onversionchange?.();
  assert.equal(versionClosed, true);
});

await test('unreadable or corrupt IndexedDB cache is surfaced and never overwritten', async t => {
  setupBrowserEnv(t);
  const savedState = createDefaultState();
  assert.ok(savedState.data.tasks[0]);
  savedState.data.tasks[0].title = 'Saved cache task';
  const saved = { rev: 7, pending: false, data: savedState.data, prefs: savedState.prefs, views: {}, collapsed: false, base: savedState };
  let openFails = true;
  /** @type {Map<string, unknown>} */
  const storeMap = new Map([['snapshot', saved]]);
  installFakeIdb(t, req => {
    queueMicrotask(() => {
      if (openFails) {
        req.error = new Error('blocked');
        req.onerror?.();
        return;
      }
      req.result = createFakeDb(storeMap);
      req.onsuccess?.();
    });
  });

  await loadCache();
  assert.match(S.ui.persistError ?? '', /could not be read|not overwritten/i);
  assert.notEqual(S.data.tasks[0]?.title, 'Saved cache task');
  assert.ok(S.data.tasks[0]);
  S.data.tasks[0].title = 'Seed edit';
  save();
  await flushImmediate();
  assert.equal(storeMap.get('snapshot'), saved);

  openFails = false;
  const corrupt = { ...saved, data: { ...saved.data, tasks: {} } };
  storeMap.set('snapshot', corrupt);
  await loadCache();
  assert.match(S.ui.persistError ?? '', /could not be read/i);
  save();
  await flushImmediate();
  assert.equal(storeMap.get('snapshot'), corrupt);

  storeMap.set('snapshot', saved);
  await loadCache();
  assert.equal(S.ui.persistError, '');
  assert.equal(S.data.tasks[0].title, 'Saved cache task');
});

await test('appearance preferences stay on device while shared preferences sync', async t => {
  const env = setupBrowserEnv(t, { storage: {} });
  adoptSyncedState(1, createDefaultState());
  S.prefs.theme = 'dark';
  S.prefs.name = 'Local Name';
  saveViewState();
  /** @type {unknown} */
  const savedUI = JSON.parse(env.storageData.get('gr8r.ui') ?? '{}');
  assert.ok(isWireRecord(savedUI));
  const savedPrefs = savedUI['prefs'];
  assert.ok(isWireRecord(savedPrefs));
  assert.equal(savedPrefs['theme'], 'dark');
  assert.equal(Object.hasOwn(savedPrefs, 'name'), false);

  const server = createDefaultState();
  server.prefs.theme = 'light';
  server.prefs.name = 'Server Name';
  adoptSyncedState(2, server);
  assert.equal(S.prefs.theme, 'dark');
  assert.equal(S.prefs.name, 'Server Name');

  S.prefs.theme = 'light';
  save();
  assert.equal(diffWorkspacePatch(getSyncedBase(), getPendingSave()).prefs, undefined);
  S.prefs.name = 'Changed Name';
  save();
  const prefsPatch = diffWorkspacePatch(getSyncedBase(), getPendingSave()).prefs;
  assert.ok(prefsPatch);
  assert.ok(prefsPatch.set);
  assert.equal(prefsPatch.set['name'], 'Changed Name');
  assert.equal(prefsPatch.set['theme'], undefined);

  await writeCache({ rev: 3, pending: false, data: server.data, prefs: { ...server.prefs, theme: 'light' }, views: {}, collapsed: false, base: server });
  env.storageData.set('gr8r.ui', JSON.stringify({ prefs: { theme: 'dark' }, views: {}, collapsed: false }));
  await loadCache();
  assert.equal(S.prefs.theme, 'dark');
  assert.equal(S.prefs.name, 'Server Name');
});

await test('local view filters drop deleted ids on synced adoption and survive cold hydration', t => {
  setupBrowserEnv(t, { storage: {} });
  const server = createDefaultState();
  const member = server.data.members[0];
  const project = server.data.projects[0];
  assert.ok(member && project);
  server.data.labels = [{ id: 'keep-label', name: 'Keep', c: '#4B5BD6' }];
  /** @type {import('../../types/fork-domain.js').ViewFilter[]} */
  const filters = [
    { f: 'labels', op: 'is', v: ['keep-label', 'gone-label'] },
    { f: 'assignee', op: 'is', v: [member.id, 'none', 'gone-member'] },
    { f: 'project', op: 'is', v: [project.id, 'gone-project'] },
  ];
  server.data.savedViews = [{ id: 'saved', name: 'Saved', filters: structuredClone(filters) }];
  S.views = {
    tasks: { filters: structuredClone(filters), sort: { f: 'manual', dir: 1 }, group: 'status', mode: 'list', q: '' },
  };
  saveViewState();
  adoptSyncedState(2, server);
  assert.deepEqual(S.views['tasks']?.['filters'], [
    { f: 'labels', op: 'is', v: ['keep-label'] },
    { f: 'assignee', op: 'is', v: [member.id, 'none'] },
    { f: 'project', op: 'is', v: [project.id] },
  ]);
  const savedView = S.data.savedViews[0];
  assert.ok(savedView);
  assert.deepEqual(savedView.filters, S.views['tasks']['filters']);
  const tasksView = S.views['tasks'];
  tasksView['filters'] = [{ f: 'project', op: 'is', v: ['future-project'] }];
  saveViewState();
  hydrate(null);
  assert.deepEqual(S.views['tasks']['filters'], [{ f: 'project', op: 'is', v: ['future-project'] }]);
});

await test('undoing task removal restores discoveredFrom links and rebasing preserves pending edits to older notifications', t => {
  setupBrowserEnv(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const undoState = createDefaultState();
  const source = undoState.data.tasks[0];
  const discovered = undoState.data.tasks[1];
  assert.ok(source && discovered);
  discovered.discoveredFrom = source.id;
  adoptSyncedState(1, undoState);
  const finish = captureTaskRemoval([source.id]);
  deleteTasks(S.data, [source.id]);
  assert.equal(S.data.tasks.find(row => row.id === discovered.id)?.discoveredFrom, null);
  finish()();
  assert.equal(S.data.tasks.find(row => row.id === discovered.id)?.discoveredFrom, source.id);

  const state = createDefaultState();
  Object.assign(state.data, { notifs: [notif('recent', 100)], notifTotal: 3, unreadInboxCount: 3, activityTotal: 0 });
  adoptSyncedState(5, state);
  assert.equal(appendFeedPage('notifs', [notif('old1', 50), notif('old2', 40)], { notifTotal: 3, unreadInboxCount: 3 }, 5), true);
  const old1 = S.data.notifs.find(row => row.id === 'old1');
  const old2 = S.data.notifs.find(row => row.id === 'old2');
  assert.ok(old1 && old2);
  old1.read = true;
  save();
  const first = getPendingSave();
  assert.ok(first);
  old2.read = true;
  save();
  const serverLite = createDefaultState();
  Object.assign(serverLite.data, { notifs: [notif('recent', 100)], notifTotal: 3, unreadInboxCount: 2, activityTotal: 0 });
  rebasePendingSave(6, serverLite, first);
  assert.equal(getPendingSave()?.data.notifs.find(row => row.id === 'old2')?.read, true);
  assert.equal(getSyncedBase()?.data.notifs.find(row => row.id === 'old2')?.read, false);
  const patch = diffWorkspacePatch(getSyncedBase(), getPendingSave());
  assert.ok(patch.notifs?.updated?.['old2']);
  assert.equal(patch.notifs.created, undefined);
  assert.equal(patch.notifs.deleted, undefined);
});

await test('refreshToday updates the shared Date reference in the configured timezone', t => {
  setupBrowserEnv(t);
  const today = TODAY;
  const original = today.getTime();
  const prefs = S.prefs;
  t.after(() => {
    today.setTime(original);
    S.prefs = prefs;
  });
  const now = Date.UTC(2026, 11, 30, 3);
  t.mock.timers.enable({ apis: ['Date'], now });
  S.prefs = { ...prefs, tz: 'America/Los_Angeles' };
  refreshToday();
  assert.equal(TODAY, today);
  assert.equal(TODAY.getTime(), todayDate(now, S.prefs.tz).getTime());
  assert.notEqual(TODAY.getTime(), todayDate(now, 'UTC').getTime());
});

await test('newTask, due grouping, and activity feed filter guard completed/archived projects and stale ids', t => {
  const env = setupBrowserEnv(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = createDefaultState();
  assert.ok(state.data.projects[0]);
  state.data.projects[0].status = 'complete';
  adoptSyncedState(4, state);
  A.newTask();
  assert.equal(S.ui.modals.length, 0);
  assert.match(env.lastMessage(), /Create project/i);
  const activeProject = S.data.projects[0];
  const activeTask = S.data.tasks[0];
  assert.ok(activeProject && activeTask);
  A.newTask({ dataset: { project: activeProject.id, parent: activeTask.id } });
  assert.equal(S.ui.form?.project, activeProject.id);
  assert.equal(S.ui.form.parent, activeTask.id);
  assert.equal(S.ui.modals.pop()?.type, 'task');
  activeProject.archived = true;
  A.newTask({ dataset: { project: activeProject.id } });
  assert.equal(S.ui.modals.pop()?.type, 'task');
  assert.equal(S.ui.form.project, activeProject.id);

  const groupState = createDefaultState();
  const project = createProject(groupState.data, { name: 'Alpha', key: 'AL' });
  const doneTask = createTask(groupState.data, { project: project.id, title: 'Finished', status: 'done', due: '2020-01-01' });
  const openTask = createTask(groupState.data, { project: project.id, title: 'Open overdue', status: 'todo', due: '2020-01-01' });
  adoptSyncedState(1, groupState);
  const grouped = groupTasks([doneTask, openTask], 'due');
  assert.deepEqual(
    grouped.find(g => g.key === 'overdue')?.tasks.map(row => row.id),
    [openTask.id],
  );
  assert.deepEqual(
    grouped.find(g => g.key === 'closed')?.tasks.map(row => row.id),
    [doneTask.id],
  );

  S.ui.route = 'activity';
  S.ui['actFilter'] = 'all';
  S.ui['actAgent'] = 'missing-agent';
  S.ui['actProject'] = 'missing-project';
  assert.equal(hasActiveFeedFilter('activity'), false);
  S.ui['actProject'] = project.id;
  assert.equal(hasActiveFeedFilter('activity'), true);
});
