import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultState } from '../../src/core/domain/base.js';
import {
  applyParsedHashToUi,
  buildHistoryState,
  buildRouteHash,
  dismissDrawerInHistory,
  isValidUnderlyingRoute,
  navigatePageRoute,
  parseRouteHash,
  shouldReplayShellTransition,
  syncRouteHistory,
} from '../../src/shell/router.js';
import { workspace } from './ui-workspace.js';
import { required } from './json-helpers.js';

/**
 * @param {object} target
 * @param {string} key
 * @param {unknown} value
 */
function setProp(target, key, value) {
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
}

/**
 * @param {object} target
 * @param {string} key
 * @param {PropertyDescriptor | undefined} desc
 */
function restoreProp(target, key, desc) {
  if (desc) {
    Object.defineProperty(target, key, desc);
  } else {
    Reflect.deleteProperty(target, key);
  }
}

await test('route and tab transitions replay on identical pages without replaying the shell for overlays', () => {
  for (const flag of ['route', 'tab', 'tabs']) {
    assert.equal(shouldReplayShellTransition({ [flag]: true }), true);
  }
  assert.equal(shouldReplayShellTransition({ drawer: true, pop: true, modal: 1 }), false);
});

await test('cross-project task drill-down restores the exact underlying project tab on Back and Forward', t => {
  const { data, ui, location, history, load, open } = taskHistory(t, '#/project/gs/table');
  required(data.tasks.find(task => task.id === 'money')).key = 'FIN-1';
  load();
  open('old');
  open('money');
  assert.equal(location.hash, '#/task/FIN-1');
  assert.equal(ui.drawerHistoryDepth, 2);
  ui.specEdit = { id: 'money', value: 'draft' };

  history.go(-1);
  assert.equal(location.hash, '#/task/GS-103');
  assert.equal(ui.drawer, 'old');
  assert.equal(ui.specEdit, null);
  history.go(-1);
  assert.equal(location.hash, '#/project/gs/table');
  assert.equal(ui.drawer, null);
  history.go(1);
  history.go(1);
  assert.equal(ui.route, 'project');
  assert.deepEqual(ui.params, { id: 'ENG', tab: 'table' });
  assert.equal(ui.drawer, 'money');
  assert.equal(ui.drawerHistoryDepth, 2);
});

/**
 * @param {import('node:test').TestContext} t
 * @param {string} initialHash
 */
function taskHistory(t, initialHash) {
  const data = workspace();
  assert.ok(data.projects[0] && data.tasks[0] && data.tasks[1]);
  data.projects[0].key = 'GS';
  data.tasks[0].key = 'GS-103';
  data.tasks[1].key = 'GS-106';
  /** @type {{ route: string; params: Record<string, unknown>; drawer?: string | null; drawerHistoryDepth?: number; specEdit?: { id: string; value: string } | null; docSel?: Record<string, string> }} */
  const ui = { route: 'home', params: {} };
  const prefs = { home: 'home', openTasks: 'drawer' };
  /** @type {Array<{ hash: string; state: unknown }>} */
  const entries = [{ hash: initialHash, state: null }];
  let index = 0;
  const currentEntry = () => {
    const entry = entries[index];
    assert.ok(entry);
    return entry;
  };
  const location = {
    get hash() {
      return currentEntry().hash;
    },
  };
  /** @param {Record<string, unknown>} [opt] */
  const applyHash = opt => applyParsedHashToUi(ui, prefs, data, location.hash, { ...opt, historyState: currentEntry().state });
  const history = {
    get state() {
      return currentEntry().state;
    },
    /**
     * @param {unknown} state
     * @param {string} _unused
     * @param {string} nextHash
     */
    pushState(state, _unused, nextHash) {
      index += 1;
      entries.splice(index, entries.length, { hash: nextHash, state: structuredClone(state) });
    },
    /**
     * @param {unknown} state
     * @param {string} _unused
     * @param {string} nextHash
     */
    replaceState(state, _unused, nextHash) {
      entries[index] = { hash: nextHash, state: structuredClone(state) };
    },
    /** @param {number} offset */
    go(offset) {
      const next = index + offset;
      assert.ok(next >= 0 && next < entries.length, `History index ${next} is out of range`);
      index = next;
      applyHash({ fromHash: true });
    },
  };
  const prevLocationDesc = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevHistoryDesc = Object.getOwnPropertyDescriptor(globalThis, 'history');
  setProp(globalThis, 'location', location);
  setProp(globalThis, 'history', history);
  t.after(() => {
    restoreProp(globalThis, 'location', prevLocationDesc);
    restoreProp(globalThis, 'history', prevHistoryDesc);
  });
  const load = () => {
    assert.equal(Boolean(applyHash({ initial: true }).unresolved), false);
    syncRouteHistory(ui, data, { replace: true });
  };
  /** @param {string} id */
  const open = id => {
    ui.drawer = id;
    syncRouteHistory(ui, data);
  };
  return { data, ui, location, history, entries, load, open, close: () => dismissDrawerInHistory(ui, data) };
}

await test('cold task deep link seeds a page entry, Back visits each task, and Close skips both tasks', t => {
  const { ui, location, history, entries, load, open, close } = taskHistory(t, '#/task/GS-103');
  const unresolved = applyParsedHashToUi(ui, {}, { ...createDefaultState().data, projects: [], tasks: [] }, location.hash, { initial: true });
  assert.equal(unresolved.unresolved, true);
  assert.equal(ui.route, '404');

  load();
  assert.equal(ui.route, 'project');
  assert.deepEqual(ui.params, { id: 'ENG', tab: 'board' });
  assert.equal(ui.drawer, 'old');
  assert.equal(ui.drawerHistoryDepth, 1);
  load(); // Reloading an already managed entry must not duplicate it.
  open('recent');
  open('recent'); // Opening the same task twice must not add a step.
  assert.deepEqual(
    entries.map(e => e.hash),
    ['#/project/gs', '#/task/GS-103', '#/task/GS-106'],
  );
  assert.equal(ui.drawerHistoryDepth, 2);

  history.go(-1);
  assert.equal(location.hash, '#/task/GS-103');
  assert.equal(ui.drawer, 'old');
  history.go(-1);
  assert.equal(location.hash, '#/project/gs');
  assert.equal(ui.drawer, null);
  history.go(1);
  history.go(1);
  assert.equal(location.hash, '#/task/GS-106');
  assert.equal(ui.drawer, 'recent');

  assert.equal(close(), true);
  assert.equal(location.hash, '#/project/gs');
  assert.equal(ui.drawer, null);
  assert.equal(ui.drawerHistoryDepth, 0);
});

await test('desktop page navigation preserves the open drawer and its draft; Close lands on the new page', t => {
  const { data, ui, location, history, load, open, close } = taskHistory(t, '#/home');
  load();
  open('old');
  const draft = { id: 'old', value: 'unsaved specification' };
  ui.specEdit = draft;

  navigatePageRoute(ui, data, 'shipped', {}, { mobile: false, changed: true });
  navigatePageRoute(ui, data, 'inbox', {}, { mobile: false, changed: true });
  assert.equal(ui.route, 'inbox');
  assert.equal(ui.drawer, 'old');
  assert.equal(ui.specEdit, draft);
  assert.equal(location.hash, '#/task/GS-103');

  assert.equal(close(), true);
  assert.equal(location.hash, '#/inbox');
  assert.equal(ui.drawer, null);
  history.go(1);
  assert.equal(ui.route, 'inbox');
  assert.equal(ui.drawer, 'old');

  navigatePageRoute(ui, data, 'settings', { sec: 'appearance' }, { mobile: true, changed: true });
  assert.equal(location.hash, '#/settings/appearance');
  assert.equal(ui.drawer, null);
  assert.equal(ui.drawerHistoryDepth, 0);

  open('old');
  data.tasks = data.tasks.filter(task => task.id !== 'old');
  navigatePageRoute(ui, data, 'home', {}, { mobile: false, changed: true });
  assert.equal(location.hash, '#/home');
  assert.equal(ui.drawer, null);
});

await test('closing a desktop task drawer keeps the document selected while it was open', t => {
  const { data, ui, location, history, load, open, close } = taskHistory(t, '#/project/gs/docs/doc-a');
  data.docs = [
    { id: 'a', slug: 'doc-a', project: 'ENG', title: 'Doc A' },
    { id: 'b', slug: 'doc-b', project: 'ENG', title: 'Doc B' },
  ];
  load();
  assert.equal(ui.params['doc'], 'a');
  open('old');

  assert.ok(ui.docSel);
  ui.docSel['ENG'] = 'b';
  ui.params = { ...ui.params, doc: 'b' };
  syncRouteHistory(ui, data, { replace: true });
  assert.equal(location.hash, '#/task/GS-103');
  assert.equal(ui.drawer, 'old');

  assert.equal(close(), true);
  assert.equal(location.hash, '#/project/gs/docs/doc-b');
  assert.equal(ui.params['doc'], 'b');
  assert.equal(ui.drawer, null);
  history.go(1);
  assert.equal(ui.params['doc'], 'b');
  assert.equal(ui.drawer, 'old');
});

await test('custom defaultTab avoids extra drawer history and detects switches away from the default tab', t => {
  const { data, ui, history, entries } = taskHistory(t, '#/project/gs');
  assert.equal(buildRouteHash('project', { id: 'ENG' }, null, data, null, 'list'), '#/project/gs');
  assert.equal(buildRouteHash('project', { id: 'ENG', tab: 'board' }, null, data, null, 'list'), '#/project/gs/board');

  history.replaceState(buildHistoryState('project', { id: 'ENG' }, 0), '', '#/project/gs');
  history.pushState(buildHistoryState('project', { id: 'ENG' }, 1), '', '#/task/GS-103');
  ui.route = 'project';
  ui.params = { id: 'ENG', tab: 'list' };
  ui.drawer = 'old';
  ui.drawerHistoryDepth = 1;

  syncRouteHistory(ui, data, { replace: true, defaultTab: 'list' });
  assert.deepEqual(
    entries.map(e => e.hash),
    ['#/project/gs', '#/task/GS-103'],
  );
  assert.equal(ui.drawerHistoryDepth, 1);

  ui.params = { id: 'ENG', tab: 'board' };
  syncRouteHistory(ui, data, { replace: true, defaultTab: 'list' });
  assert.deepEqual(
    entries.map(e => e.hash),
    ['#/project/gs', '#/task/GS-103', '#/project/gs/board', '#/task/GS-103'],
  );
  assert.equal(ui.drawerHistoryDepth, 1);
});

await test('explicit unknown project doc slug resolves to unresolved 404 instead of falling back', () => {
  const data = workspace();
  assert.ok(data.projects[0]);
  data.projects[0].key = 'GS';
  data.docs = [{ id: 'a', slug: 'doc-a', project: 'ENG', title: 'Doc A' }];
  assert.deepEqual(parseRouteHash('#/project/gs/docs/missing-doc', data), {
    route: '404',
    params: {},
    drawer: null,
    unresolved: true,
  });
  assert.deepEqual(parseRouteHash('#/project/gs/docs/doc-a', data), {
    route: 'project',
    params: { id: 'ENG', tab: 'docs', doc: 'a' },
    drawer: null,
  });
});

await test('prototype keys are neither routes nor trusted underlying history pages', () => {
  const data = workspace();
  assert.ok(data.tasks[0]);
  data.tasks[0].key = 'ENG-1';
  for (const key of ['constructor', '__proto__', 'toString']) {
    const parsed = parseRouteHash(`#/${key}`, data);
    assert.equal(parsed.route, '404');
    assert.equal(buildRouteHash(key), '#/home');
    assert.equal(isValidUnderlyingRoute(key, {}), false);
    /** @type {{ route: string; params: Record<string, unknown>; drawerHistoryDepth?: number }} */
    const ui = { route: 'home', params: {} };
    applyParsedHashToUi(ui, {}, data, '#/task/ENG-1', { historyState: buildHistoryState(key, {}, 2) });
    assert.equal(ui.route, 'project');
    assert.equal(ui.drawerHistoryDepth, 0);
  }
  assert.equal(isValidUnderlyingRoute(['home'], {}), false);
});
