import test from 'node:test';
import assert from 'node:assert/strict';
import { seed } from '../../src/data/seed.js';
import { VIEW_GROUP_OPTIONS, VIEW_SORT_LABELS, VIEW_SORT_OPTIONS } from '../../src/core/constants.js';
import { createDefaultState } from '../../src/core/domain/base.js';
import { isTaskPrUrl } from '../../src/core/domain/links.js';
import { validateWorkspaceImport } from '../../src/core/domain/import.js';
import {
  activeHiddenMissionProjectIds,
  boardColumn,
  createNeedsInboxController,
  hiddenMissionProjectIds,
  missionLanes,
  projectWork,
  recentProject,
  resolveActiveFilter,
  toggleHiddenMissionProject,
} from '../../src/features/mission-control.js';
import { focusPopover, positionPopover, watchPopoverViewport } from '../../src/overlays/popover-interaction.js';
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

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function itemIds(value) {
  assert.ok(Array.isArray(value));
  return value.map(item => {
    assert.ok(isRecord(item) && typeof item['id'] === 'string');
    return item['id'];
  });
}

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

/** @returns {import('../../types/fork-domain.js').WorkspaceData} */
function workspace() {
  const data = seed();
  const baseProj = data.projects[0];
  assert.ok(baseProj);
  data.projects = ['ENG', 'FIN', 'IDLE', 'ARCH'].map(key => Object.assign({}, baseProj, { id: key, key, archived: key === 'ARCH' }));
  data.projOrder = data.projects.map(p => p.id);
  /**
   * @param {string} id
   * @param {string} status
   * @param {Partial<import('../../types/fork-domain.js').WorkspaceTask>} [extra]
   * @returns {import('../../types/fork-domain.js').WorkspaceTask}
   */
  const row = (id, status, extra = {}) => ({
    id,
    key: id,
    project: 'ENG',
    title: id,
    status,
    assignee: null,
    priority: 'high',
    labels: [],
    subtasks: [],
    attachments: [],
    deps: [],
    updated: 10,
    ...extra,
  });
  data.tasks = [
    row('old', 'done', { completedAt: 3, updated: 40 }),
    row('recent', 'done', { updated: 15 }),
    row('block', 'progress'),
    row('blocked', 'todo', { deps: ['block'] }),
    row('claim', 'backlog', { claimedBy: 'pi:a', claimExpiresAt: 60 }),
    row('expired', 'todo', { claimedBy: 'pi:b', claimExpiresAt: 40, updated: 20 }),
    row('ready', 'backlog'),
    row('urgent', 'todo', { priority: 'urgent' }),
    row('money', 'todo', { project: 'FIN' }),
    row('archive', 'todo', { project: 'ARCH' }),
  ];
  data.notifs = [
    { id: 'help', type: 'blocker', task: 'block', read: false },
    { id: 'read', type: 'mention', task: 'claim', read: true },
    { id: 'private', type: 'mention', task: 'money', read: false },
  ];
  return data;
}
await test('mission lanes rank unassigned ready work, respect expiring claims, and scope finance and archive consistently', () => {
  const data = workspace();
  /** @type {unknown} */
  const lanes = missionLanes(data, true, 50);
  assert.ok(isRecord(lanes));
  assert.deepEqual(itemIds(lanes['ready']), ['urgent', 'expired', 'ready']);
  assert.deepEqual(itemIds(lanes['active']), ['block', 'claim']);
  assert.deepEqual(itemIds(lanes['needs']), ['help']);
  assert.deepEqual(itemIds(lanes['shipped']), ['recent', 'old']);
  /** @type {unknown} */
  const allLanes = missionLanes(data, false, 50);
  assert.ok(isRecord(allLanes));
  assert.ok(itemIds(allLanes['ready']).includes('money'));

  // Explicit hiddenProjects in prefs hides arbitrary project IDs/keys instead of hardcoding 'FIN'.
  /** @type {unknown} */
  const customLanes = missionLanes(data, { hidePersonal: true, hiddenProjects: ['ENG'] }, 50);
  assert.ok(isRecord(customLanes));
  assert.deepEqual(itemIds(customLanes['ready']), ['money']);
  assert.deepEqual([...hiddenMissionProjectIds(data.projects, { hiddenProjects: ['IDLE'] })], ['IDLE']);

  // Effective hidden state requires hidePersonal so toggling FIN from default prefs hides it instead of no-oping.
  assert.deepEqual([...activeHiddenMissionProjectIds(data.projects, { hidePersonal: false, hiddenProjects: [] })], []);
  const hidFin = toggleHiddenMissionProject(data.projects, { hidePersonal: false, hiddenProjects: [] }, 'FIN');
  assert.deepEqual(hidFin, { hidden: true, hidePersonal: true, hiddenProjects: ['FIN'] });
  const shownFin = toggleHiddenMissionProject(data.projects, hidFin, 'FIN');
  assert.deepEqual(shownFin, { hidden: false, hidePersonal: false, hiddenProjects: [] });
  const hidEngOnly = toggleHiddenMissionProject(data.projects, { hidePersonal: false, hiddenProjects: ['FIN'] }, 'ENG');
  assert.deepEqual(hidEngOnly, { hidden: true, hidePersonal: true, hiddenProjects: ['ENG'] });
});

await test('resolveActiveFilter keeps valid filter ids and returns empty for stale ids without mutating ui', () => {
  const ui = { shipProject: 'ENG', actProject: 'ARCH' };
  assert.equal(resolveActiveFilter(ui, 'shipProject', ['ENG', 'FIN']), 'ENG');
  assert.equal(resolveActiveFilter(ui, 'actProject', ['ENG', 'FIN']), '');
  assert.equal(ui.actProject, 'ARCH');
  assert.equal(resolveActiveFilter(ui, 'shipProject', ['FIN']), '');
  assert.equal(ui.shipProject, 'ENG');
});

await test('recentProject normalizes legacy minutes-ago last values and validateWorkspaceImport rejects malformed records', () => {
  const data = workspace();
  const baseProj = data.projects[0];
  assert.ok(baseProj);
  const legacyProj = { ...baseProj, id: 'LEG', key: 'LEG', last: 45 };
  data.projects.push(legacyProj);
  /** @type {unknown} */
  const normalizedAt = recentProject(legacyProj, data);
  assert.ok(typeof normalizedAt === 'number' && normalizedAt > 1e12);

  const valid = createDefaultState();
  /** @type {unknown} */
  const validImported = validateWorkspaceImport(valid);
  assert.ok(isRecord(validImported) && isRecord(validImported['data']) && isRecord(validImported['data']['ws']));
  assert.equal(validImported['data']['ws']['name'], valid.data.ws.name);

  const cloneRaw = () => {
    const copy = structuredClone(valid);
    /** @type {unknown[]} */
    const tasks = [...copy.data.tasks];
    /** @type {Array<Record<string, unknown>>} */
    const projects = copy.data.projects.map(p => ({ ...p }));
    /** @type {Array<Record<string, unknown>>} */
    const members = copy.data.members.map(m => ({ ...m }));
    /** @type {Array<Record<string, unknown>>} */
    const labels = copy.data.labels.map(l => ({ ...l }));
    /** @type {Array<Record<string, unknown>>} */
    const workspaces = copy.data.workspaces.map(w => ({ ...w }));
    /** @type {Record<string, unknown>} */
    const ws = { ...copy.data.ws };
    return {
      ...copy,
      data: { ...copy.data, tasks, projects, members, labels, workspaces, ws },
    };
  };

  const badTask = cloneRaw();
  badTask.data.tasks.push({ id: 't_bad', project: 'missing_proj', title: 'Orphan', status: 'todo' });
  assert.throws(() => validateWorkspaceImport(badTask), /valid project, title, and status/);

  const badDup = cloneRaw();
  badDup.data.projects.push({ ...badDup.data.projects[0] });
  assert.throws(() => validateWorkspaceImport(badDup), /malformed or duplicate record/);

  const xssColor = 'red"></span><img src=x onerror="alert(1)">';
  /** @type {Array<(d: ReturnType<typeof cloneRaw>['data']) => void>} */
  const colorMutators = [
    d => {
      d.ws['c'] = xssColor;
    },
    d => {
      assert.ok(d.members[0]);
      d.members[0]['c'] = xssColor;
    },
    d => {
      assert.ok(d.labels[0]);
      d.labels[0]['c'] = xssColor;
    },
    d => {
      assert.ok(d.workspaces[0]);
      d.workspaces[0]['c'] = xssColor;
    },
  ];
  for (const mutate of colorMutators) {
    const badColor = cloneRaw();
    mutate(badColor.data);
    assert.throws(() => validateWorkspaceImport(badColor), /invalid .* color/);
  }

  const badId = structuredClone(valid);
  assert.ok(badId.data.tasks[0]);
  badId.data.tasks[0].id = 't1" onclick="alert(1)';
  assert.throws(() => validateWorkspaceImport(badId), /malformed or duplicate record/);

  const badKey = structuredClone(valid);
  assert.ok(badKey.data.tasks[0]);
  badKey.data.tasks[0].key = '<img src=x onerror=alert(1)>';
  assert.throws(() => validateWorkspaceImport(badKey), /valid key/);

  const badPrio = structuredClone(valid);
  assert.ok(badPrio.data.tasks[0]);
  badPrio.data.tasks[0].priority = 'p0-bogus';
  assert.throws(() => validateWorkspaceImport(badPrio), /invalid priority/);

  const badFileSize = structuredClone(valid);
  badFileSize.data.files.push({ id: 'f1', project: 'p1', name: 'a.png', type: 'img', size: '1 KB<img src=x onerror=alert(1)>' });
  assert.throws(() => validateWorkspaceImport(badFileSize), /invalid size/);

  const badColW = structuredClone(valid);
  badColW.views = {
    'p:p1': { filters: [], sort: { f: 'manual', dir: 1 }, group: 'status', hidden: [], colW: { title: '314px"></colgroup><img src=x onerror=alert(1)>' } },
  };
  assert.throws(() => validateWorkspaceImport(badColW), /invalid column width/);

  const badFilters = structuredClone(valid);
  badFilters.views = { 'p:p1': { filters: 'nope' } };
  assert.throws(() => validateWorkspaceImport(badFilters), /filters must be an array/);

  const badRecur = structuredClone(valid);
  assert.ok(badRecur.data.tasks[0]);
  badRecur.data.tasks[0].recur = 'daily"><img src=x onerror=alert(1)>';
  assert.throws(() => validateWorkspaceImport(badRecur), /Invalid recur/);

  const badEventTime = structuredClone(valid);
  badEventTime.data.events.push({ id: 'e1', project: 'p1', title: 'Sync', date: '2026-12-04', time: '10:00<img src=x onerror=alert(1)>' });
  assert.throws(() => validateWorkspaceImport(badEventTime), /invalid time/);

  // Popover sort/group options, sortable table/list column headers, and wide numeric colW round-trip cleanly.
  for (const [sortField] of VIEW_SORT_OPTIONS) {
    const roundTrip = structuredClone(valid);
    roundTrip.views = { 'p:p1': { filters: [], sort: { f: sortField, dir: 1 }, group: 'due', hidden: [], colW: { title: 6000 } } };
    /** @type {unknown} */
    const imported = validateWorkspaceImport(roundTrip);
    assert.ok(isRecord(imported) && isRecord(imported['views']) && isRecord(imported['views']['p:p1']));
    const view = imported['views']['p:p1'];
    assert.ok(isRecord(view['sort']) && isRecord(view['colW']));
    assert.equal(view['sort']['f'], sortField);
    assert.equal(view['group'], 'due');
    assert.equal(view['colW']['title'], 4000);
  }
  for (const [groupField] of VIEW_GROUP_OPTIONS) {
    const roundTrip = structuredClone(valid);
    roundTrip.views = { tasks: { filters: [], sort: { f: 'assignee', dir: -1 }, group: groupField, hidden: [], colW: {} } };
    /** @type {unknown} */
    const imported = validateWorkspaceImport(roundTrip);
    assert.ok(isRecord(imported) && isRecord(imported['views']) && isRecord(imported['views']['tasks']));
    assert.equal(imported['views']['tasks']['group'], groupField);
  }
  for (const col of ['title', 'status', 'priority', 'assignee', 'due', 'start', 'labels', 'deps', 'estimate', 'created', 'project']) {
    const sortable = Object.hasOwn(VIEW_SORT_LABELS, col);
    assert.equal(sortable, col !== 'labels' && col !== 'deps');
    if (!sortable) {
      continue;
    }
    const roundTrip = structuredClone(valid);
    roundTrip.views = { 'p:p1': { filters: [], sort: { f: col, dir: 1 }, group: 'status', hidden: [], colW: {} } };
    /** @type {unknown} */
    const imported = validateWorkspaceImport(roundTrip);
    assert.ok(isRecord(imported) && isRecord(imported['views']) && isRecord(imported['views']['p:p1']));
    const view = imported['views']['p:p1'];
    assert.ok(isRecord(view['sort']));
    assert.equal(view['sort']['f'], col);
  }
});

await test('createNeedsInboxController does not loop on failure at the same rev and recovers when rev changes', async () => {
  const data = workspace();
  data.unreadInboxCount = 3;
  let rev = 5,
    route = 'home',
    calls = 0,
    renders = 0,
    shouldFail = true;
  /** @type {Promise<void> | undefined} */
  let pendingUpdate;
  const ctl = createNeedsInboxController({
    getData: () => data,
    getRev: () => rev,
    getRoute: () => route,
    isEnabled: () => true,
    fetchOlder: async () => {
      calls++;
      if (shouldFail) {
        throw new Error('500');
      }
      return [{ id: 'older-1', type: 'blocker', read: false }];
    },
    patchRead: async () => {},
    onUpdate: () => {
      renders++;
      pendingUpdate = ctl.load();
    },
  });
  await ctl.load();
  await pendingUpdate;
  await ctl.load();
  assert.equal(calls, 1);
  assert.equal(renders, 1);
  assert.equal(ctl.inboxCoverage(), 'Showing recent inbox items');

  shouldFail = false;
  rev = 6;
  await ctl.load();
  await pendingUpdate;
  assert.equal(calls, 2);
  assert.equal(renders, 2);
  assert.equal(ctl.inboxCoverage(), '');
  /** @type {unknown} */
  const inboxData = ctl.needsInboxData();
  assert.ok(isRecord(inboxData));
  assert.ok(itemIds(inboxData['notifs']).includes('older-1'));

  route = 'shipped';
  await ctl.load();
  assert.equal(calls, 2);
});
await test('project work counts exclude canceled, completed, and archived work, preserving idle projects', () => {
  const data = workspace();
  data.tasks.push(
    { id: 'cancel', key: 'cancel', project: 'IDLE', title: 'cancel', status: 'canceled', labels: [], subtasks: [], attachments: [], deps: [] },
    {
      id: 'archived-task',
      key: 'archived-task',
      project: 'IDLE',
      title: 'archived-task',
      status: 'todo',
      archived: true,
      labels: [],
      subtasks: [],
      attachments: [],
      deps: [],
    },
  );
  /** @type {unknown} */
  const work = projectWork(data);
  assert.ok(work instanceof Map);
  assert.deepEqual([...work.keys()], ['ENG', 'FIN', 'IDLE']);
  /** @type {unknown} */
  const eng = work.get('ENG');
  /** @type {unknown} */
  const idle = work.get('IDLE');
  assert.ok(isRecord(eng) && isRecord(idle));
  assert.equal(eng['open'], 6);
  assert.equal(idle['open'], 0);
  assert.equal(eng['claimed'], false);
});

await test('Done column shows latest completions first unless an explicit sort was applied', () => {
  const { tasks } = workspace();
  assert.deepEqual(itemIds(boardColumn(tasks, 'done', 'priority')), ['recent', 'old']);
  assert.deepEqual(itemIds(boardColumn(tasks, 'done', 'title')), ['old', 'recent']);
});

await test('cross-project task drill-down restores the exact underlying project tab on Back and Forward', t => {
  const { data, ui, location, history, load, open } = taskHistory(t, '#/project/gs/table');
  assert.ok(data.tasks[8]);
  data.tasks[8].key = 'FIN-1';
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

await test('height-only and visual viewport resize keep the picker open and inside the visible area', () => {
  /** @type {EventTarget & { offsetTop?: number; height?: number }} */
  const visualViewport = new EventTarget();
  const viewport = Object.assign(new EventTarget(), { innerWidth: 390, innerHeight: 844, visualViewport });
  /** @type {Map<string, string>} */
  const vars = new Map();
  const style = {
    top: '',
    left: '',
    /**
     * @param {string} name
     * @param {string} value
     */
    setProperty(name, value) {
      vars.set(name, value);
    },
  };
  const pop = {
    style,
    offsetWidth: 200,
    querySelector: () => null,
    get offsetHeight() {
      return Math.min(370, parseFloat(vars.get('--pop-available-height') ?? '0'));
    },
  };
  const anchor = { x: 120, y: 520, top: 488 };
  let closed = false;
  let placements = 0;
  const place = () => {
    placements++;
    positionPopover(pop, anchor, viewport);
  };
  const stopWatching = watchPopoverViewport(viewport, {
    place,
    close: () => {
      closed = true;
    },
  });
  place();
  assert.equal(style.top, '114px');

  viewport.innerHeight = 275;
  viewport.dispatchEvent(new Event('resize'));
  assert.equal(closed, false);
  assert.equal(parseFloat(style.top) + pop.offsetHeight, 267);

  Object.assign(visualViewport, { offsetTop: 30, height: 200 });
  visualViewport.dispatchEvent(new Event('resize'));
  assert.equal(style.top, '38px');
  assert.equal(parseFloat(style.top) + pop.offsetHeight, 222);

  viewport.innerWidth = 450;
  viewport.dispatchEvent(new Event('resize'));
  assert.equal(closed, true);

  const placementsBeforeStop = placements;
  closed = false;
  stopWatching();
  stopWatching();
  viewport.innerWidth = 800;
  viewport.dispatchEvent(new Event('resize'));
  visualViewport.dispatchEvent(new Event('resize'));
  visualViewport.dispatchEvent(new Event('scroll'));
  assert.equal(placements, placementsBeforeStop);
  assert.equal(closed, false);
});

await test('watchPopoverViewport ignores visual viewport events after cleanup even without removeEventListener', () => {
  /** @type {Array<() => void>} */
  const visualResize = [];
  /** @type {Array<() => void>} */
  const visualScroll = [];
  /** @type {Array<() => void>} */
  const winResize = [];
  const viewport = {
    innerWidth: 400,
    innerHeight: 800,
    visualViewport: {
      addEventListener(/** @type {string} */ type, /** @type {() => void} */ listener) {
        if (type === 'resize') {
          visualResize.push(listener);
        } else if (type === 'scroll') {
          visualScroll.push(listener);
        }
      },
    },
    addEventListener(/** @type {string} */ type, /** @type {() => void} */ listener) {
      if (type === 'resize') {
        winResize.push(listener);
      }
    },
  };
  let placed = 0;
  let closed = 0;
  const stop = watchPopoverViewport(viewport, {
    place: () => {
      placed++;
    },
    close: () => {
      closed++;
    },
  });
  visualResize[0]?.();
  visualScroll[0]?.();
  assert.equal(placed, 2);

  stop();
  viewport.innerWidth = 500;
  winResize[0]?.();
  visualResize[0]?.();
  visualScroll[0]?.();
  assert.equal(placed, 2);
  assert.equal(closed, 0);
});

await test('only touch activation skips picker search focus', () => {
  let focused = 0;
  const search = {
    /** @param {unknown} options */
    focus(options) {
      assert.deepEqual(options, { preventScroll: true });
      focused++;
    },
  };
  const pop = { querySelector: (/** @type {string} */ selector) => (selector === 'input[data-pop-q]' ? search : null) };
  focusPopover(pop, { detail: 1, pointerType: 'touch' });
  focusPopover(pop, { detail: 1, sourceCapabilities: { firesTouchEvents: true } });
  assert.equal(focused, 0);
  focusPopover(pop, { detail: 0, sourceCapabilities: { firesTouchEvents: true } });
  focusPopover(pop, { detail: 1, pointerType: 'mouse' });
  focusPopover(pop, { detail: 1, pointerType: 'pen' });
  assert.equal(focused, 3);
});

await test('workspace import normalizes PR lists and preserves only valid HTTP(S) link destinations', () => {
  const state = createDefaultState();
  /** @type {Array<Record<string, unknown>>} */
  const rawTasks = state.data.tasks.map(t => ({ ...t }));
  assert.ok(rawTasks[0] && rawTasks[1] && rawTasks[2]);
  rawTasks[0]['prs'] = {};
  rawTasks[1]['prs'] = [
    null,
    { repo: { toString: null }, number: 1 },
    { repo: 'owner/repo', number: '2', url: 'https://git.example.com/custom/2' },
    { repo: 'owner/repo', number: 3, url: 'javascript:alert(1)' },
    { repo: 'owner/repo', number: 4, url: 'https://[invalid' },
    { repo: 'owner/repo', number: 5, url: 'http://git.example.com/custom/5' },
  ];
  delete rawTasks[2]['prs'];
  const importPayload = { ...state, data: { ...state.data, tasks: rawTasks } };
  /** @type {unknown} */
  const imported = validateWorkspaceImport(importPayload);
  assert.ok(isRecord(imported) && isRecord(imported['data']) && Array.isArray(imported['data']['tasks']));
  const tasks = imported['data']['tasks'];
  assert.ok(isRecord(tasks[0]) && isRecord(tasks[1]) && isRecord(tasks[2]));
  assert.deepEqual(tasks[0]['prs'], []);
  assert.deepEqual(tasks[2]['prs'], []);
  assert.deepEqual(rawTasks[0]['prs'], {});
  assert.ok(Array.isArray(tasks[1]['prs']));
  assert.deepEqual(
    tasks[1]['prs'].map(pr => {
      assert.ok(isRecord(pr));
      return [pr['number'], pr['url']];
    }),
    [
      [2, 'https://git.example.com/custom/2'],
      [3, 'https://github.com/owner/repo/pull/3'],
      [4, 'https://github.com/owner/repo/pull/4'],
      [5, 'http://git.example.com/custom/5'],
    ],
  );
  assert.ok(
    tasks[1]['prs'].every(pr => {
      assert.ok(isRecord(pr) && typeof pr['url'] === 'string');
      return isTaskPrUrl(pr['url']);
    }),
  );
  for (const url of ['javascript:alert(1)', 'data:text/plain,PR', 'https://[invalid', '//example.com']) {
    assert.equal(isTaskPrUrl(url), false);
  }
});
