import test from 'node:test';
import assert from 'node:assert/strict';
import { seed } from '../../src/data/seed.js';
import { VIEW_GROUP_OPTIONS, VIEW_SORT_OPTIONS, sortableColumnField } from '../../src/core/constants.js';
import { createDefaultState, validateWorkspaceImport } from '../../src/core/domain.js';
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
import { applyParsedHashToUi, buildHistoryState, buildRouteHash, parseRouteHash } from '../../src/shell/router.js';

function workspace() {
  const data = seed();
  data.projects = ['ENG', 'FIN', 'IDLE', 'ARCH'].map(key => ({ ...data.projects[0], id: key, key, archived: key === 'ARCH' }));
  data.projOrder = data.projects.map(p => p.id);
  const row = (id, status, extra = {}) => ({ id, project: 'ENG', status, assignee: null, priority: 'high', updated: 10, ...extra });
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
test('mission lanes rank unassigned ready work, respect expiring claims, and scope finance and archive consistently', () => {
  const data = workspace(),
    lanes = missionLanes(data, true, 50);
  assert.deepEqual(
    lanes.ready.map(t => t.id),
    ['urgent', 'expired', 'ready'],
  );
  assert.deepEqual(
    lanes.active.map(t => t.id),
    ['block', 'claim'],
  );
  assert.deepEqual(
    lanes.needs.map(n => n.id),
    ['help'],
  );
  assert.deepEqual(
    lanes.shipped.map(t => t.id),
    ['recent', 'old'],
  );
  assert.ok(missionLanes(data, false, 50).ready.some(t => t.id === 'money'));

  // Explicit hiddenProjects in prefs hides arbitrary project IDs/keys instead of hardcoding 'FIN'.
  const customLanes = missionLanes(data, { hidePersonal: true, hiddenProjects: ['ENG'] }, 50);
  assert.deepEqual(
    customLanes.ready.map(t => t.id),
    ['money'],
  );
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

test('resolveActiveFilter keeps valid filter ids and clears stale archived or deleted ids', () => {
  const ui = { shipProject: 'ENG', actProject: 'ARCH' };
  assert.equal(resolveActiveFilter(ui, 'shipProject', ['ENG', 'FIN']), 'ENG');
  assert.equal(resolveActiveFilter(ui, 'actProject', ['ENG', 'FIN']), '');
  assert.equal(ui.actProject, '');
  assert.equal(resolveActiveFilter(ui, 'shipProject', ['FIN']), '');
  assert.equal(ui.shipProject, '');
});

test('recentProject normalizes legacy minutes-ago last values and validateWorkspaceImport rejects malformed records', () => {
  const data = workspace();
  const legacyProj = { ...data.projects[0], id: 'LEG', key: 'LEG', last: 45 };
  data.projects.push(legacyProj);
  const normalizedAt = recentProject(legacyProj, data);
  assert.ok(normalizedAt > 1e12);

  const valid = createDefaultState();
  assert.equal(validateWorkspaceImport(valid).data.ws.name, valid.data.ws.name);

  const badTask = structuredClone(valid);
  badTask.data.tasks.push({ id: 't_bad', project: 'missing_proj', title: 'Orphan', status: 'todo' });
  assert.throws(() => validateWorkspaceImport(badTask), /valid project, title, and status/);

  const badDup = structuredClone(valid);
  badDup.data.projects.push({ ...badDup.data.projects[0] });
  assert.throws(() => validateWorkspaceImport(badDup), /malformed or duplicate record/);

  const xssColor = 'red"></span><img src=x onerror="alert(1)">';
  for (const mutate of [d => (d.ws.c = xssColor), d => (d.members[0].c = xssColor), d => (d.labels[0].c = xssColor), d => (d.workspaces[0].c = xssColor)]) {
    const badColor = structuredClone(valid);
    mutate(badColor.data);
    assert.throws(() => validateWorkspaceImport(badColor), /invalid .* color/);
  }

  const badId = structuredClone(valid);
  badId.data.tasks[0].id = 't1" onclick="alert(1)';
  assert.throws(() => validateWorkspaceImport(badId), /malformed or duplicate record/);

  const badKey = structuredClone(valid);
  badKey.data.tasks[0].key = '<img src=x onerror=alert(1)>';
  assert.throws(() => validateWorkspaceImport(badKey), /valid key/);

  const badPrio = structuredClone(valid);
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
  badRecur.data.tasks[0].recur = 'daily"><img src=x onerror=alert(1)>';
  assert.throws(() => validateWorkspaceImport(badRecur), /Invalid recur/);

  const badEventTime = structuredClone(valid);
  badEventTime.data.events.push({ id: 'e1', project: 'p1', title: 'Sync', date: '2026-12-04', time: '10:00<img src=x onerror=alert(1)>' });
  assert.throws(() => validateWorkspaceImport(badEventTime), /invalid time/);

  // Popover sort/group options, sortable table/list column headers, and wide numeric colW round-trip cleanly.
  for (const [sortField] of VIEW_SORT_OPTIONS) {
    const roundTrip = structuredClone(valid);
    roundTrip.views = { 'p:p1': { filters: [], sort: { f: sortField, dir: 1 }, group: 'due', hidden: [], colW: { title: 6000 } } };
    const imported = validateWorkspaceImport(roundTrip);
    assert.equal(imported.views['p:p1'].sort.f, sortField);
    assert.equal(imported.views['p:p1'].group, 'due');
    assert.equal(imported.views['p:p1'].colW.title, 4000);
  }
  for (const [groupField] of VIEW_GROUP_OPTIONS) {
    const roundTrip = structuredClone(valid);
    roundTrip.views = { tasks: { filters: [], sort: { f: 'assignee', dir: -1 }, group: groupField, hidden: [], colW: {} } };
    assert.equal(validateWorkspaceImport(roundTrip).views.tasks.group, groupField);
  }
  for (const col of ['title', 'status', 'priority', 'assignee', 'due', 'start', 'labels', 'deps', 'estimate', 'created', 'project']) {
    const roundTrip = structuredClone(valid);
    roundTrip.views = { 'p:p1': { filters: [], sort: { f: sortableColumnField(col), dir: 1 }, group: 'status', hidden: [], colW: {} } };
    assert.equal(validateWorkspaceImport(roundTrip).views['p:p1'].sort.f, col === 'labels' || col === 'deps' ? 'manual' : col);
  }
});

test('createNeedsInboxController does not loop on failure at the same rev and recovers when rev changes', async () => {
  const data = workspace();
  data.unreadInboxCount = 3;
  let rev = 5,
    route = 'home',
    calls = 0,
    renders = 0,
    shouldFail = true;
  const ctl = createNeedsInboxController({
    getData: () => data,
    getRev: () => rev,
    getRoute: () => route,
    isEnabled: () => true,
    fetchOlder: async () => {
      calls++;
      if (shouldFail) throw new Error('500');
      return [{ id: 'older-1', type: 'blocker', read: false }];
    },
    patchRead: async () => {},
    onUpdate: () => {
      renders++;
      void ctl.load();
    },
  });
  await ctl.load();
  await ctl.load();
  assert.equal(calls, 1);
  assert.equal(renders, 1);
  assert.equal(ctl.inboxCoverage(), 'Showing recent inbox items');

  shouldFail = false;
  rev = 6;
  await ctl.load();
  assert.equal(calls, 2);
  assert.equal(renders, 2);
  assert.equal(ctl.inboxCoverage(), '');
  assert.ok(ctl.needsInboxData().notifs.some(n => n.id === 'older-1'));

  route = 'shipped';
  await ctl.load();
  assert.equal(calls, 2);
});
test('project work counts exclude canceled, completed, and archived work, preserving idle projects', () => {
  const data = workspace();
  data.tasks.push({ id: 'cancel', project: 'IDLE', status: 'canceled' }, { id: 'archived-task', project: 'IDLE', status: 'todo', archived: true });
  const work = projectWork(data);
  assert.deepEqual([...work.keys()], ['ENG', 'FIN', 'IDLE']);
  assert.equal(work.get('ENG').open, 6);
  assert.equal(work.get('IDLE').open, 0);
  assert.equal(work.get('ENG').claimed, false);
});

test('Done column shows latest completions first unless an explicit sort was applied', () => {
  const { tasks } = workspace();
  assert.deepEqual(
    boardColumn(tasks, 'done', 'priority').map(t => t.id),
    ['recent', 'old'],
  );
  assert.deepEqual(
    boardColumn(tasks, 'done', 'title').map(t => t.id),
    ['old', 'recent'],
  );
});

test('task drawer hash routing pushes #/task/<key> and restores the underlying page on browser Back and Forward', () => {
  const data = workspace();
  data.tasks[0].key = 'ENG-1';
  data.tasks[1].key = 'ENG-2';
  data.tasks[8].key = 'FIN-1';
  const ui = {
    route: 'home',
    params: {},
    drawer: null,
    drawerFull: false,
    drawerHistoryDepth: 0,
    specEdit: null,
    subOpen: null,
    mnav: false,
    pop: null,
    palette: null,
    modals: [],
    sel: new Set(),
  };
  const prefs = { home: 'home', openTasks: 'drawer' };

  assert.equal(buildRouteHash(ui.route, ui.params, 'old', data), '#/task/ENG-1');
  assert.equal(buildRouteHash(ui.route, ui.params, null, data), '#/home');

  // Cold boot before workspace sync finishes returns unresolved=true so startup leaves location.hash untouched until sync adopts state.
  const emptyColdData = { projects: [], tasks: [], projOrder: [], docs: [], members: [] };
  const unresolvedCold = applyParsedHashToUi({ ...ui, sel: new Set() }, prefs, emptyColdData, '#/task/ENG-1', { initial: true });
  assert.equal(unresolvedCold.unresolved, true);
  assert.equal(unresolvedCold.route, '404');

  // Deep-linking cold into #/task/ENG-1 once workspace state is present mounts the task's project board underneath the drawer with depth 0.
  const coldUi = { ...ui, route: 'home', sel: new Set() };
  const initialParsed = applyParsedHashToUi(coldUi, prefs, data, '#/task/ENG-1', { initial: true });
  assert.equal(initialParsed.preserveRoute, true);
  assert.equal(coldUi.route, 'project');
  assert.equal(coldUi.params.id, 'ENG');
  assert.equal(coldUi.params.tab, 'board');
  assert.equal(coldUi.drawer, 'old');
  assert.equal(coldUi.drawerHistoryDepth, 0);

  // Opening a task (even a cross-project task!) from a non-board project tab (e.g. ENG table view)
  // records underlyingRoute/underlyingParams in history.state so Back -> Forward restores the exact table view.
  ui.route = 'project';
  ui.params = { id: 'ENG', tab: 'table' };
  const pushedState1 = buildHistoryState(ui.route, ui.params, 1);
  const pushedState2 = buildHistoryState(ui.route, ui.params, 2);

  ui.drawer = 'old';
  ui.drawerHistoryDepth = 1;
  ui.specEdit = { id: 'old', value: 'draft' };

  // Chained drawer navigation to cross-project FIN-1 keeps ENG table underneath and depth 2
  applyParsedHashToUi(ui, prefs, data, '#/task/FIN-1', { fromHash: true, historyState: pushedState2 });
  assert.equal(ui.route, 'project');
  assert.deepEqual(ui.params, { id: 'ENG', tab: 'table' });
  assert.equal(ui.drawer, 'money');
  assert.equal(ui.drawerHistoryDepth, 2);
  assert.equal(ui.specEdit, null);

  // Back twice returns to #/project/eng/table (depth 0, drawer closed)
  applyParsedHashToUi(ui, prefs, data, '#/project/eng/table', {
    fromHash: true,
    historyState: buildHistoryState('project', { id: 'ENG', tab: 'table' }, 0),
  });
  assert.equal(ui.route, 'project');
  assert.deepEqual(ui.params, { id: 'ENG', tab: 'table' });
  assert.equal(ui.drawer, null);
  assert.equal(ui.drawerHistoryDepth, 0);

  // Forward reopens #/task/ENG-1 over ENG table (NOT board!)
  applyParsedHashToUi(ui, prefs, data, '#/task/ENG-1', { fromHash: true, historyState: pushedState1 });
  assert.equal(ui.route, 'project');
  assert.deepEqual(ui.params, { id: 'ENG', tab: 'table' });
  assert.equal(ui.drawer, 'old');
  assert.equal(ui.drawerHistoryDepth, 1);

  // Forward again reopens cross-project #/task/FIN-1 still over ENG table!
  applyParsedHashToUi(ui, prefs, data, '#/task/FIN-1', { fromHash: true, historyState: pushedState2 });
  assert.equal(ui.route, 'project');
  assert.deepEqual(ui.params, { id: 'ENG', tab: 'table' });
  assert.equal(ui.drawer, 'money');
  assert.equal(ui.drawerHistoryDepth, 2);

  assert.equal(parseRouteHash('#/task/ENG-1', data).drawer, 'old');
});
