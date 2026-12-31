import test from 'node:test';
import assert from 'node:assert/strict';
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
import { workspace } from './ui-workspace.js';

/** @param {{id:string}[]} items */
const itemIds = items => items.map(item => item.id);

await test('mission lanes rank unassigned ready work, respect expiring claims, and scope finance and archive consistently', () => {
  const data = workspace();
  const lanes = missionLanes(data, true, 50);
  assert.deepEqual(itemIds(lanes.ready), ['urgent', 'expired', 'ready']);
  assert.deepEqual(itemIds(lanes.active), ['block', 'claim']);
  assert.deepEqual(itemIds(lanes.needs), ['help']);
  assert.deepEqual(itemIds(lanes.shipped), ['recent', 'old']);
  const allLanes = missionLanes(data, false, 50);
  assert.ok(itemIds(allLanes.ready).includes('money'));

  const customLanes = missionLanes(data, { hidePersonal: true, hiddenProjects: ['ENG'] }, 50);
  assert.deepEqual(itemIds(customLanes.ready), ['money']);
  assert.deepEqual([...hiddenMissionProjectIds(data.projects, { hiddenProjects: ['IDLE'] })], ['IDLE']);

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

await test('recent projects normalize legacy ages to timestamps', () => {
  const data = workspace();
  const baseProj = data.projects[0];
  assert.ok(baseProj);
  const legacyProj = { ...baseProj, id: 'LEG', key: 'LEG', last: 45 };
  data.projects.push(legacyProj);
  const normalizedAt = recentProject(legacyProj, data);
  assert.ok(normalizedAt > 1e12);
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
  const inboxData = ctl.needsInboxData();
  assert.ok(itemIds(inboxData.notifs).includes('older-1'));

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
  const work = projectWork(data);
  assert.deepEqual([...work.keys()], ['ENG', 'FIN', 'IDLE']);
  const eng = work.get('ENG');
  const idle = work.get('IDLE');
  assert.ok(eng && idle);
  assert.equal(eng.open, 6);
  assert.equal(idle.open, 0);
  assert.equal(eng.claimed, false);
});

await test('Done column shows latest completions first unless an explicit sort was applied', () => {
  const { tasks } = workspace();
  assert.deepEqual(itemIds(boardColumn(tasks, 'done', 'priority')), ['recent', 'old']);
  assert.deepEqual(itemIds(boardColumn(tasks, 'done', 'title')), ['old', 'recent']);
});
