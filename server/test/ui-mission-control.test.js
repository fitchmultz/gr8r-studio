import test from 'node:test';
import assert from 'node:assert/strict';
import { seed } from '../../src/data/seed.js';
import { VIEW_GROUP_OPTIONS, VIEW_SORT_OPTIONS, sortableColumnField } from '../../src/core/constants.js';
import { createDefaultState, isTaskPrUrl, validateWorkspaceImport } from '../../src/core/domain.js';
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

test('route and tab transitions replay on identical pages without replaying the shell for overlays', () => {
  for (const flag of ['route', 'tab', 'tabs']) assert.equal(shouldReplayShellTransition({ [flag]: true }), true);
  assert.equal(shouldReplayShellTransition({ drawer: true, pop: true, modal: 1 }), false);
});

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

test('cross-project task drill-down restores the exact underlying project tab on Back and Forward', t => {
  const { data, ui, location, history, load, open } = taskHistory(t, '#/project/gs/table');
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

function taskHistory(t, hash) {
  const data = workspace();
  data.projects[0].key = 'GS';
  data.tasks[0].key = 'GS-103';
  data.tasks[1].key = 'GS-106';
  const ui = { route: 'home', params: {} };
  const prefs = { home: 'home', openTasks: 'drawer' };
  const entries = [{ hash, state: null }];
  let index = 0;
  const location = {
    get hash() {
      return entries[index].hash;
    },
  };
  const applyHash = opt => applyParsedHashToUi(ui, prefs, data, location.hash, { ...opt, historyState: entries[index].state });
  const history = {
    get state() {
      return entries[index].state;
    },
    pushState(state, _, hash) {
      entries.splice(++index, entries.length, { hash, state: structuredClone(state) });
    },
    replaceState(state, _, hash) {
      entries[index] = { hash, state: structuredClone(state) };
    },
    go(offset) {
      const next = index + offset;
      assert.ok(next >= 0 && next < entries.length, `History index ${next} is out of range`);
      index = next;
      applyHash({ fromHash: true });
    },
  };
  Object.assign(globalThis, { location, history });
  t.after(() => {
    delete globalThis.location;
    delete globalThis.history;
  });
  const load = () => {
    assert.equal(!!applyHash({ initial: true }).unresolved, false);
    syncRouteHistory(ui, data, { replace: true });
  };
  const open = id => {
    ui.drawer = id;
    syncRouteHistory(ui, data);
  };
  return { data, ui, location, history, entries, load, open, close: () => dismissDrawerInHistory(ui, data) };
}

test('cold task deep link seeds a page entry, Back visits each task, and Close skips both tasks', t => {
  const { ui, location, history, entries, load, open, close } = taskHistory(t, '#/task/GS-103');
  const unresolved = applyParsedHashToUi(ui, {}, { projects: [], tasks: [] }, location.hash, { initial: true });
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

test('desktop page navigation preserves the open drawer and its draft; Close lands on the new page', t => {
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

test('closing a desktop task drawer keeps the document selected while it was open', t => {
  const { data, ui, location, history, load, open, close } = taskHistory(t, '#/project/gs/docs/doc-a');
  data.docs = [
    { id: 'a', slug: 'doc-a', project: 'ENG' },
    { id: 'b', slug: 'doc-b', project: 'ENG' },
  ];
  load();
  assert.equal(ui.params.doc, 'a');
  open('old');

  ui.docSel.ENG = 'b';
  ui.params = { ...ui.params, doc: 'b' };
  syncRouteHistory(ui, data, { replace: true });
  assert.equal(location.hash, '#/task/GS-103');
  assert.equal(ui.drawer, 'old');

  assert.equal(close(), true);
  assert.equal(location.hash, '#/project/gs/docs/doc-b');
  assert.equal(ui.params.doc, 'b');
  assert.equal(ui.drawer, null);
  history.go(1);
  assert.equal(ui.params.doc, 'b');
  assert.equal(ui.drawer, 'old');
});

test('prototype keys are neither routes nor trusted underlying history pages', () => {
  const data = workspace();
  data.tasks[0].key = 'ENG-1';
  for (const key of ['constructor', '__proto__', 'toString']) {
    assert.equal(parseRouteHash(`#/${key}`, data).route, '404');
    assert.equal(buildRouteHash(key), '#/home');
    assert.equal(isValidUnderlyingRoute(key, {}), false);
    const ui = { route: 'home', params: {} };
    applyParsedHashToUi(ui, {}, data, '#/task/ENG-1', { historyState: buildHistoryState(key, {}, 2) });
    assert.equal(ui.route, 'project');
    assert.equal(ui.drawerHistoryDepth, 0);
  }
  assert.equal(isValidUnderlyingRoute(['home'], {}), false);
});

test('height-only and visual viewport resize keep the picker open and inside the visible area', () => {
  const viewport = Object.assign(new EventTarget(), { innerWidth: 390, innerHeight: 844 });
  const style = {
    setProperty(name, value) {
      this[name] = value;
    },
  };
  const pop = {
    style,
    offsetWidth: 200,
    get offsetHeight() {
      return Math.min(370, parseFloat(style['--pop-available-height']));
    },
  };
  const anchor = { x: 120, y: 520, top: 488 };
  let closed = false;
  let placements = 0;
  const place = () => {
    placements++;
    positionPopover(pop, anchor, viewport);
  };
  viewport.visualViewport = new EventTarget();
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

  Object.assign(viewport.visualViewport, { offsetTop: 30, height: 200 });
  viewport.visualViewport.dispatchEvent(new Event('resize'));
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
  viewport.visualViewport.dispatchEvent(new Event('resize'));
  viewport.visualViewport.dispatchEvent(new Event('scroll'));
  assert.equal(placements, placementsBeforeStop);
  assert.equal(closed, false);
});

test('only touch activation skips picker search focus', () => {
  let focused = 0;
  const search = {
    focus(options) {
      assert.deepEqual(options, { preventScroll: true });
      focused++;
    },
  };
  const pop = { querySelector: selector => (selector === 'input[data-pop-q]' ? search : null) };
  focusPopover(pop, { detail: 1, pointerType: 'touch' });
  focusPopover(pop, { detail: 1, sourceCapabilities: { firesTouchEvents: true } });
  assert.equal(focused, 0);
  focusPopover(pop, { detail: 0, sourceCapabilities: { firesTouchEvents: true } });
  focusPopover(pop, { detail: 1, pointerType: 'mouse' });
  focusPopover(pop, { detail: 1, pointerType: 'pen' });
  assert.equal(focused, 3);
});

test('workspace import normalizes PR lists and preserves only valid HTTP(S) link destinations', () => {
  const state = createDefaultState();
  state.data.tasks[0].prs = {};
  state.data.tasks[1].prs = [
    null,
    { repo: { toString: null }, number: 1 },
    { repo: 'owner/repo', number: '2', url: 'https://git.example.com/custom/2' },
    { repo: 'owner/repo', number: 3, url: 'javascript:alert(1)' },
    { repo: 'owner/repo', number: 4, url: 'https://[invalid' },
    { repo: 'owner/repo', number: 5, url: 'http://git.example.com/custom/5' },
  ];
  delete state.data.tasks[2].prs;
  const { tasks } = validateWorkspaceImport(state).data;
  assert.deepEqual(tasks[0].prs, []);
  assert.deepEqual(tasks[2].prs, []);
  assert.deepEqual(state.data.tasks[0].prs, {});
  assert.deepEqual(
    tasks[1].prs.map(pr => [pr.number, pr.url]),
    [
      [2, 'https://git.example.com/custom/2'],
      [3, 'https://github.com/owner/repo/pull/3'],
      [4, 'https://github.com/owner/repo/pull/4'],
      [5, 'http://git.example.com/custom/5'],
    ],
  );
  assert.ok(tasks[1].prs.every(pr => isTaskPrUrl(pr.url)));
  for (const url of ['javascript:alert(1)', 'data:text/plain,PR', 'https://[invalid', '//example.com']) assert.equal(isTaskPrUrl(url), false);
});
