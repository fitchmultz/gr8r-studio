import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addComment, addSubtask, promoteSubtask, removeSubtask, updateComment, updateSubtask } from '../../src/core/domain/actions.js';
import { sortProjects } from '../../src/core/domain/activity.js';
import { DEFAULT_PREFS, createDefaultState } from '../../src/core/domain/base.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { applyTaskPatch } from '../../src/core/domain/edit-task.js';
import { createDoc, updateDoc } from '../../src/core/domain/files.js';
import {
  childrenOfTask,
  createLabel,
  deleteLabel,
  ensureLabels,
  ensureTeams,
  isTaskOverdue,
  projectProgress,
  removeMember,
  updateLabel,
} from '../../src/core/domain/lookups.js';
import { createProject, deleteProject, duplicateProject, updateProject } from '../../src/core/domain/projects.js';
import { formatProjectForApi, formatTaskForApi, queryTasks, searchWorkspace, taskFormatter } from '../../src/core/domain/query.js';
import { createTask, deleteTasks, duplicateTask } from '../../src/core/domain/tasks.js';
import { FIXED_NOW, assertDomainError, createProjectWorkspace } from './domain-helpers.js';
import { required } from './json-helpers.js';

await test('DEFAULT_PREFS is frozen, createDefaultState isolates hiddenProjects, and lookup readers stay pure', () => {
  assert.equal(Object.isFrozen(DEFAULT_PREFS), true);
  assert.equal(Object.isFrozen(DEFAULT_PREFS.hiddenProjects), true);
  const s1 = createDefaultState(FIXED_NOW);
  const s2 = createDefaultState(FIXED_NOW);
  assert.notEqual(s1.prefs.hiddenProjects, s2.prefs.hiddenProjects);
  required(s1.prefs.hiddenProjects).push('p1');
  assert.deepEqual(s2.prefs.hiddenProjects, []);
  assert.deepEqual(DEFAULT_PREFS.hiddenProjects, []);

  /** @type {Partial<import('../../types/fork-domain.js').WorkspaceData>} */
  const empty = {};
  assert.ok(Array.isArray(ensureTeams(empty)));
  assert.ok(Array.isArray(ensureLabels(empty)));
  assert.equal(Object.hasOwn(empty, 'teams'), false);
  assert.equal(Object.hasOwn(empty, 'labels'), false);
  createLabel(empty, { name: 'Custom', color: 'teal' });
  assert.equal(Array.isArray(empty.labels), true);
});

await test('task and project creation enforce sequential keys, date clamping, atomic starterTasks, and input coercion', () => {
  const { data, project: p } = createProjectWorkspace({ name: 'Pi Durable', key: 'PID', status: 'active' });
  assert.equal(p.key, 'PID');
  assert.equal(data.projOrder[0], p.id);

  const t1 = createTask(
    data,
    {
      project: 'pid',
      title: 'Slice 1',
      priority: 'high',
      assignee: 'me',
      start: '2026-11-20',
      due: '2026-11-16',
      labels: ['Backend', 'frontend'],
      descMarkdown: '#### Summary\n\nShip **UsageDoc** in `chat.ts`.',
      subtasks: ['Step A', { title: 'Step B', note: 'Verify live' }],
    },
    { now: FIXED_NOW },
  );
  assert.equal(t1.key, 'PID-201');
  assert.equal(t1.assignee, 'm1');
  assert.equal(t1.start, '2026-11-16');
  assert.deepEqual(t1.labels, ['backend', 'frontend']);
  assert.equal(t1.desc, '<h4>Summary</h4><p>Ship <b>UsageDoc</b> in <code>chat.ts</code>.</p>');
  assert.equal(t1.subtasks.length, 2);

  // Imported high sequence numbers are never reused.
  createTask(data, { project: 'PID', key: 'PID-250', title: 'Imported' }, { now: FIXED_NOW });
  assert.equal(createTask(data, { project: 'PID', title: 'Next slice' }, { now: FIXED_NOW }).key, 'PID-251');

  assertDomainError(() => createTask(data, { project: 'PID', title: 'Bad label', labels: ['nonexistent'] }));
  assertDomainError(() => createTask(data, { project: 'PID', title: 'Bad status', status: 'doing' }));

  const beforeProjects = data.projects.length;
  const beforeTasks = data.tasks.length;
  assertDomainError(() => createProject(data, { name: 'Atomic', key: 'ATM' }, { starterTasks: ['Valid task', '   '] }));
  assert.equal(data.projects.length, beforeProjects);
  assert.equal(data.tasks.length, beforeTasks);

  // Raw JSON title coercion on createTask / addSubtask avoids TypeError; malformed patch title throws 400.
  /** @type {import('../../types/fork-domain.js').SubtaskInput} */
  const rawSub = { title: '' };
  Reflect.set(rawSub, 'title', 456);
  /** @type {import('../../types/fork-domain.js').TaskInput} */
  const rawTask = { project: p.id, title: '', subtasks: [rawSub] };
  Reflect.set(rawTask, 'title', 123);
  const coerced = createTask(data, rawTask, { now: FIXED_NOW });
  assert.equal(coerced.title, '123');
  assert.equal(required(coerced.subtasks[0]).title, '456');

  /** @type {import('../../types/fork-domain.js').TaskInput} */
  const arrayTitle = { project: p.id, title: '' };
  Reflect.set(arrayTitle, 'title', ['Release notes']);
  assert.equal(createTask(data, arrayTitle, { now: FIXED_NOW }).title, 'Release notes');

  /** @type {import('../../types/fork-domain.js').TaskInput} */
  const badPatch = {};
  Reflect.set(badPatch, 'title', 123);
  assertDomainError(() => applyTaskPatch(data, coerced, badPatch));
});

await test('applyTaskPatch preserves completion, recurrence, project-move rekeying, and cascade deletion', () => {
  const { data, project: pid } = createProjectWorkspace({ name: 'Pi Durable', key: 'PID', status: 'active' });
  const dep = createTask(data, { project: pid.id, title: 'Prerequisite' }, { now: FIXED_NOW });
  const rec = createTask(
    data,
    {
      project: pid.id,
      title: 'Weekly audit',
      status: 'progress',
      due: '2026-11-14',
      recur: 'Weekly',
      deps: ['PID-201'],
      subtasks: [{ title: 'Check logs', done: true }],
    },
    { now: FIXED_NOW },
  );
  assert.deepEqual(rec.deps, [dep.id]);

  const res = applyTaskPatch(data, 'PID-202', { status: 'done' }, { now: FIXED_NOW + 1000 });
  assert.equal(res.completed, true);
  assert.equal(rec.prevStatus, 'progress');
  assert.equal(rec.completedAt, FIXED_NOW + 1000);
  const spawned = required(res.spawned);
  assert.equal(spawned.key, 'PID-203');
  assert.equal(spawned.status, 'todo');
  assert.equal(spawned.due, '2026-11-21');
  assert.equal(required(spawned.subtasks[0]).done, false);
  assert.equal(spawned.created, FIXED_NOW + 1000);

  // Reopening and re-completing does not spawn a duplicate recurrence.
  applyTaskPatch(data, rec, { status: 'todo' });
  applyTaskPatch(data, rec, { status: 'done' });
  assert.deepEqual(
    data.tasks.filter(t => t.repeatOf === rec.id),
    [spawned],
  );

  // Moving to another project rekeys and drops cross-project dependencies.
  applyTaskPatch(data, spawned.id, { project: 'GS', addDeps: [] }, { now: FIXED_NOW + 2000 });
  assert.match(spawned.key, /^GS-/);
  assert.deepEqual(spawned.deps, []);

  // Deleting a task cascades out of dependents and comments; deleting a project cascades its rows.
  addComment(data, dep.id, 'Shipped baseline', { now: FIXED_NOW + 3000 });
  addComment(data, rec.id, 'Audit complete', { now: FIXED_NOW + 3000 });
  deleteTasks(data, ['PID-201']);
  assert.deepEqual(rec.deps, []);
  assert.equal(data.comments.length, 1);

  deleteProject(data, 'PID');
  assert.equal(
    data.projects.some(p => p.key === 'PID'),
    false,
  );
  assert.equal(data.comments.length, 0);
});

await test('duplicating projects/tasks and moving+completing recurring tasks preserve HTML and destination project', () => {
  const { data, project: alpha } = createProjectWorkspace({ name: 'Alpha Service', key: 'ALP', status: 'active' });
  const beta = createProject(data, { name: 'Beta Service', key: 'BET', status: 'active' }, { now: FIXED_NOW });

  const t1 = createTask(data, { project: alpha.id, title: 'Base', descHtml: 'Research &amp; <b>development</b>' }, { now: FIXED_NOW });
  const t2 = createTask(
    data,
    { project: alpha.id, title: 'Dependent', deps: [t1.key], due: '2026-11-14', recur: 'Weekly', descHtml: 'Hello &amp; world' },
    { now: FIXED_NOW },
  );

  const dupT1 = duplicateTask(data, t1.id, { now: FIXED_NOW + 100 });
  assert.equal(dupT1.desc, '<p>Research &amp; <b>development</b></p>');
  assert.equal(dupT1.key, 'ALP-203');

  const alphaCopy = duplicateProject(data, alpha.id, { now: FIXED_NOW + 200 });
  assert.notEqual(alphaCopy.id, alpha.id);
  assert.notEqual(alphaCopy.key, alpha.key);
  const copiedTasks = queryTasks(data, { project: alphaCopy.id });
  assert.equal(copiedTasks.length, 3);
  const copiedBase = required(copiedTasks.find(t => t.title === 'Base'));
  const copiedDep = required(copiedTasks.find(t => t.title === 'Dependent'));
  assert.equal(copiedBase.desc, '<p>Research &amp; <b>development</b></p>');
  assert.deepEqual(copiedDep.deps, [copiedBase.id]);

  const moveDone = applyTaskPatch(data, t2.id, { project: beta.id, status: 'done' }, { now: FIXED_NOW + 300 });
  assert.equal(t2.project, beta.id);
  assert.equal(t2.key, 'BET-201');
  const spawned = required(moveDone.spawned);
  assert.equal(spawned.project, beta.id);
  assert.equal(spawned.key, 'BET-202');
  assert.equal(spawned.desc, '<p>Hello &amp; world</p>');
});

await test('canceled status excludes tasks from open/overdue counts and progress denominator without counting as done', () => {
  const { state, data, project: p } = createProjectWorkspace({ name: 'Cancelation Semantics', key: 'CAN' });
  const tDone = createTask(data, { project: p.id, title: 'Shipped slice', status: 'done' }, { now: FIXED_NOW });
  const tTodo = createTask(data, { project: p.id, title: 'Superseded slice', status: 'progress', due: '2026-11-10' }, { now: FIXED_NOW });

  assert.equal(isTaskOverdue(tTodo, FIXED_NOW), true);
  assert.equal(projectProgress(data, p.id), 50);

  // British spelling alias normalizes to 'canceled'.
  applyTaskPatch(data, tTodo, { status: 'cancelled' }, { now: FIXED_NOW + 100 });
  assert.equal(tTodo.status, 'canceled');
  assert.equal(tTodo.canceledAt, FIXED_NOW + 100);
  assert.equal(tTodo.prevStatus, 'progress');
  assert.equal(isTaskOverdue(tTodo, FIXED_NOW + 100), false);

  const apiProj = formatProjectForApi(state, p, FIXED_NOW + 100);
  assert.equal(apiProj.taskCount, 2);
  assert.equal(apiProj.doneCount, 1);
  assert.equal(apiProj.canceledCount, 1);
  assert.equal(apiProj.openCount, 0);
  assert.equal(apiProj.overdueCount, 0);
  assert.equal(apiProj.progress, 100);

  assert.deepEqual(
    queryTasks(data, { project: p.id, status: 'open' }, { now: FIXED_NOW + 100 }).map(t => t.key),
    [],
  );
  assert.deepEqual(
    queryTasks(data, { project: p.id, status: 'canceled' }, { now: FIXED_NOW + 100 }).map(t => t.key),
    [tTodo.key],
  );
  assert.deepEqual(
    queryTasks(data, { project: p.id, status: 'done' }, { now: FIXED_NOW + 100 }).map(t => t.key),
    [tDone.key],
  );

  applyTaskPatch(data, tTodo, { status: 'todo' }, { now: FIXED_NOW + 200 });
  assert.equal(tTodo.canceledAt, null);
  assert.equal(projectProgress(data, p.id), 50);
});

await test('dependencies enforce acyclicity atomically, expose active blocksKeys, and clean up on archive or move', () => {
  const { data, project: p } = createProjectWorkspace({ name: 'Cycle test', key: 'CYC' });
  const other = createProject(data, { name: 'Other', key: 'OTH' }, { now: FIXED_NOW });
  const a = createTask(data, { project: p.id, title: 'A' }, { now: FIXED_NOW });
  const b = createTask(data, { project: p.id, title: 'B' }, { now: FIXED_NOW });
  const c = createTask(data, { project: p.id, title: 'C' }, { now: FIXED_NOW });

  /** @param {string[]} keys */
  const cycleRe = keys => new RegExp(`^Dependency cycle detected: ${keys.join(' -> ')}$`);
  assertDomainError(() => createTask(data, { id: 'self', project: p.id, key: 'CYC-999', title: 'Self', deps: ['self'] }), 400, cycleRe(['CYC-999', 'CYC-999']));
  applyTaskPatch(data, a, { deps: [b.id] }, { now: FIXED_NOW + 1 });
  assert.deepEqual(formatTaskForApi(data, b).blocksKeys, [a.key]);
  assertDomainError(() => applyTaskPatch(data, b, { addDeps: [a.key] }), 400, cycleRe([b.key, a.key, b.key]));

  applyTaskPatch(data, b, { deps: [c.id] }, { now: FIXED_NOW + 2 });
  assertDomainError(() => applyTaskPatch(data, c, { deps: [a.key], title: 'No partial update' }), 400, cycleRe([c.key, a.key, b.key, c.key]));
  assert.equal(c.title, 'C');
  assert.deepEqual(c.deps, []);

  // Archiving a dependent removes it from blocksKeys; archiving or moving a target strips it from dependents.
  applyTaskPatch(data, a, { archived: true }, { now: FIXED_NOW + 3 });
  assert.deepEqual(formatTaskForApi(data, b).blocksKeys, []);
  applyTaskPatch(data, c, { archived: true }, { now: FIXED_NOW + 4 });
  assert.deepEqual(b.deps, []);

  const depMove = createTask(data, { project: p.id, title: 'Dep Move' }, { now: FIXED_NOW + 5 });
  applyTaskPatch(data, b, { deps: [depMove.id] }, { now: FIXED_NOW + 6 });
  applyTaskPatch(data, depMove, { project: other.id }, { now: FIXED_NOW + 7 });
  assert.deepEqual(b.deps, []);
});

await test('subtask lifecycle, promotion, coercion, and malformed patch validation share domain invariants', () => {
  const { data } = createProjectWorkspace({ name: 'Pi Durable', key: 'PID', status: 'active' });
  const parent = createTask(data, { project: 'PID', title: 'Parent slice', priority: 'high', labels: ['backend'], assignee: 'me' }, { now: FIXED_NOW });

  const s1 = addSubtask(data, 'PID-201', { title: 'Wire SSE', note: 'Use `text/event-stream`' }, { now: FIXED_NOW });
  const s2 = addSubtask(data, 'PID-201', 'Add tests', { now: FIXED_NOW });
  updateSubtask(data, 'PID-201', s1.id, { done: true, due: '2026-11-15' }, { now: FIXED_NOW + 500 });
  assert.equal(s1.done, true);
  assert.equal(s1.due, '2026-11-15');

  const promoted = promoteSubtask(data, 'PID-201', s1.id, { now: FIXED_NOW + 1000 });
  assert.equal(promoted.key, 'PID-202');
  assert.equal(promoted.parent, parent.id);
  assert.equal(promoted.status, 'done');
  assert.equal(promoted.desc, '<p>Use <code>text/event-stream</code></p>');
  assert.equal(parent.subtasks.length, 1);

  assertDomainError(() => addSubtask(data, parent.id, { title: '   ' }));
  /** @type {import('../../types/fork-domain.js').SubtaskInput} */
  const numericSub = { title: '' };
  Reflect.set(numericSub, 'title', 789);
  assert.equal(addSubtask(data, parent.id, numericSub).title, '789');

  /** @type {Partial<import('../../types/fork-domain.js').Subtask>} */
  const badSubPatch = {};
  Reflect.set(badSubPatch, 'title', 99);
  assertDomainError(() => updateSubtask(data, parent.id, s2.id, badSubPatch, { now: FIXED_NOW + 1200 }));

  removeSubtask(data, 'PID-201', s2.id, { now: FIXED_NOW + 1500 });
  assert.equal(parent.subtasks.length, 1);

  assert.deepEqual(
    queryTasks(data, { project: 'PID', status: 'open' }, { now: FIXED_NOW }).map(t => t.key),
    ['PID-201'],
  );
  assert.deepEqual(
    searchWorkspace(data, 'event-stream').tasks.map(t => t.key),
    ['PID-202'],
  );
});

await test('custom labels and parent/child sub-issues enforce validation, prototype guards, cycles, and cascades', () => {
  const state = createDefaultState(FIXED_NOW);
  assert.ok(Reflect.deleteProperty(state.data, 'labels'));
  const baseSnap = structuredClone(state);
  ensureLabels(state.data);
  assert.deepEqual(diffWorkspacePatch(baseSnap, state), {});

  const infra = createLabel(state.data, { name: 'Infra', color: 'indigo' });
  assert.equal(infra.id, 'infra');
  assertDomainError(() => createLabel(state.data, { name: 'infra' }), 409);
  assertDomainError(() => createLabel(state.data, { name: 'Poison', color: 'constructor' }));
  assertDomainError(() => createLabel(state.data, { id: 'prototype', name: 'Bad Explicit Id' }));
  updateLabel(state.data, 'Infra', { name: 'Infrastructure', color: '#2288dd' });
  assert.equal(infra.c, '#2288DD');
  assert.equal(createLabel(state.data, { name: 'Prototype', color: 'teal' }).id, 'label-prototype');

  const p = createProject(state.data, { name: 'Agent Hierarchy', key: 'AGH' }, { now: FIXED_NOW });
  const pOther = createProject(state.data, { name: 'Other Project', key: 'OTH' }, { now: FIXED_NOW });
  const epic = createTask(state.data, { project: p.id, title: 'Epic: Linear Parity', labels: ['Infrastructure'] }, { now: FIXED_NOW });
  assert.deepEqual(epic.labels, ['infra']);

  const childA = createTask(state.data, { project: p.id, parent: epic.key, title: 'Slice A', status: 'done' }, { now: FIXED_NOW });
  const childB = createTask(state.data, { project: p.id, parent: epic.id, title: 'Slice B', status: 'todo' }, { now: FIXED_NOW });
  const childCanceled = createTask(state.data, { project: p.id, parent: epic.id, title: 'Canceled slice', status: 'canceled' }, { now: FIXED_NOW });

  assertDomainError(() => applyTaskPatch(state.data, epic, { parent: epic.id }));
  assertDomainError(() => applyTaskPatch(state.data, epic, { parent: childA.id }));
  const otherTask = createTask(state.data, { project: pOther.id, title: 'Foreign task' }, { now: FIXED_NOW });
  assertDomainError(() => applyTaskPatch(state.data, childA, { parent: otherTask.id }));

  const epicApi = formatTaskForApi(state.data, epic);
  assert.equal(epicApi.childCount, 2);
  assert.equal(epicApi.childDoneCount, 1);
  assert.equal(formatTaskForApi(state.data, childA).parentKey, epic.key);
  assert.deepEqual(
    queryTasks(state.data, { project: p.id, parent: epic.key }).map(t => t.key),
    [childA.key, childB.key, childCanceled.key],
  );
  assert.deepEqual(
    queryTasks(state.data, { project: p.id, parent: 'none' }).map(t => t.key),
    [epic.key],
  );

  // Duplicating a project remaps parent links across copied tasks.
  const pDup = duplicateProject(state.data, p, { now: FIXED_NOW });
  const dupTasks = queryTasks(state.data, { project: pDup.id });
  assert.equal(required(dupTasks.find(t => t.title === childA.title)).parent, required(dupTasks.find(t => t.title === epic.title)).id);

  // Deleting a label strips it from tasks, views, and savedViews; moving/deleting parents detaches children.
  state.views = { [`p:${p.id}`]: { filters: [{ f: 'labels', op: 'is', v: ['infra'] }] } };
  state.data.savedViews.push({ id: 'sv-infra', name: 'Infra only', project: p.id, filters: [{ f: 'labels', op: 'is', v: ['infra'] }] });
  deleteLabel(state.data, 'infra', { views: state.views });
  assert.deepEqual(epic.labels, []);
  assert.deepEqual(required(state.views[`p:${p.id}`])['filters'], []);
  assert.deepEqual(required(state.data.savedViews.find(v => v.id === 'sv-infra')).filters, []);

  const grand = createTask(state.data, { project: p.id, parent: childB.id, title: 'Grandchild' }, { now: FIXED_NOW });
  applyTaskPatch(state.data, childB, { project: pOther.id }, { now: FIXED_NOW });
  assert.equal(childB.parent, null);
  assert.equal(grand.parent, null);
  assert.equal(childrenOfTask(state.data, epic.id).length, 2);
  deleteTasks(state.data, [epic.id]);
  assert.equal(childA.parent, null);
});

await test('removed members, atomic milestones, and archived project queries preserve invariants', () => {
  const { data } = createProjectWorkspace({ name: 'Beta', key: 'BET', status: 'active' });
  const beta = required(data.projects.find(p => p.key === 'BET'));
  data.members.push({ id: 'm2', name: 'Sam Rivera', email: 'sam@example.com', role: 'Member' });
  const alpha = createProject(data, { name: 'Alpha', key: 'ALP', lead: 'm2', members: ['m2'], status: 'active' }, { now: FIXED_NOW });
  const rec = createTask(
    data,
    { project: alpha.id, title: 'Weekly Rollup', assignee: 'm2', subtasks: [{ title: 'Check logs', assignee: 'm2' }] },
    { now: FIXED_NOW },
  );
  createTask(data, { project: beta.id, title: 'Archived host task' }, { now: FIXED_NOW });

  updateProject(data, alpha.id, { addMilestones: [{ name: 'M1', date: '2026-11-20' }] }, { now: FIXED_NOW + 10 });
  updateProject(data, alpha.id, { addMilestones: [{ name: 'M2', date: '2026-11-25' }] }, { now: FIXED_NOW + 20 });
  updateProject(data, alpha.id, { removeMilestones: ['m1'] }, { now: FIXED_NOW + 30 });
  assert.deepEqual(alpha.milestones, [{ name: 'M2', date: '2026-11-25' }]);

  removeMember(data, 'm2');
  assert.equal(alpha.lead, data.me);
  assert.equal(rec.assignee, null);
  assert.equal(required(rec.subtasks[0]).assignee, null);

  alpha.lead = 'm_legacy_removed';
  assert.equal(duplicateProject(data, alpha.id, { now: FIXED_NOW + 40 }).lead, data.me);

  updateProject(data, beta.id, { archived: true }, { now: FIXED_NOW + 50 });
  assert.equal(
    queryTasks(data, {}).some(t => t.project === beta.id),
    false,
  );
  assert.equal(queryTasks(data, { project: beta.id }).length, 1);
  assert.equal(
    queryTasks(data, { archived: 'ALL' }).some(t => t.project === beta.id),
    true,
  );
});

await test('project last activity tracks epoch milliseconds across mutations and sortProjects orders newest first', () => {
  const { state, data, project: p } = createProjectWorkspace({ name: 'Activity', key: 'ACT' });
  const pOld = createProject(data, { name: 'Older Project', key: 'OLD' }, { now: FIXED_NOW - 3_600_000 });
  const task = createTask(data, { project: p.id, title: 'Task' }, { now: FIXED_NOW + 1 });
  assert.equal(p.last, FIXED_NOW + 1);
  applyTaskPatch(data, task, { title: 'Updated title' }, { now: FIXED_NOW + 2 });
  assert.equal(p.last, FIXED_NOW + 2);
  const subtask = addSubtask(data, task, 'Step', { now: FIXED_NOW + 3 });
  assert.equal(p.last, FIXED_NOW + 3);
  updateSubtask(data, task, subtask.id, { note: 'Updated note' }, { now: FIXED_NOW + 4 });
  assert.equal(p.last, FIXED_NOW + 4);
  const comment = addComment(data, task, 'Log', { now: FIXED_NOW + 5 });
  assert.equal(p.last, FIXED_NOW + 5);
  updateComment(data, task, comment.id, { text: 'Corrected log' }, { now: FIXED_NOW + 6 });
  assert.equal(p.last, FIXED_NOW + 6);
  const doc = createDoc(data, { project: p.id, title: 'Runbook' }, { now: FIXED_NOW + 7 });
  assert.equal(p.last, FIXED_NOW + 7);
  updateDoc(data, doc.id, { body: 'Updated runbook' }, { now: FIXED_NOW + 8 });
  assert.equal(formatProjectForApi(state, p, FIXED_NOW + 9).last, FIXED_NOW + 8);
  assert.equal(formatProjectForApi(state, { ...p, last: 0 }, FIXED_NOW + 9).last, FIXED_NOW + 8);
  assert.deepEqual(
    sortProjects(data, [pOld, p], 'recent', FIXED_NOW + 9).map(proj => proj.id),
    [p.id, pOld.id],
  );
});

await test('search limits, duration/completed sorting, and indexed taskFormatter match public contracts', () => {
  const { data } = createDefaultState(FIXED_NOW);
  for (let i = 0; i < 31; i++) {
    const title = `Needle ${String(i)}`;
    const project = createProject(data, { name: title, key: `ND${String(i)}` });
    const task = createTask(data, { project: project.id, title });
    data.members.push({ id: `person${String(i)}`, name: title });
    data.files.push({ id: `file${String(i)}`, name: title, project: project.id });
    data.docs.push({ id: `doc${String(i)}`, title, project: project.id });
    data.comments.push({ id: `comment${String(i)}`, text: title, task: task.id });
  }
  const defaults = searchWorkspace(data, 'needle');
  const limited = searchWorkspace(data, 'needle', { limit: 1 });
  /** @type {readonly ('tasks' | 'people' | 'projects' | 'docs' | 'files' | 'comments')[]} */
  const collections = ['tasks', 'people', 'projects', 'docs', 'files', 'comments'];
  for (const key of collections) {
    assert.equal(defaults[key].length, key === 'tasks' ? 30 : 31, key);
    assert.deepEqual(limited[key], defaults[key].slice(0, 1), key);
  }

  const estProj = createProject(data, { name: 'Estimates', key: 'EST' });
  const tasks = ['2d', '30m', null, '2h', '10h', '100', '20'].map(estimate => createTask(data, { project: estProj.id, title: 'Work', estimate }));
  assert.deepEqual(
    queryTasks(data, { project: estProj.id, sort: 'estimate' }).map(t => t.estimate),
    ['20', '30m', '100', '2h', '10h', '2d', null],
  );
  assert.deepEqual(
    queryTasks(data, { project: estProj.id, sort: 'estimate', dir: -1 }).map(t => t.estimate),
    ['2d', '10h', '2h', '100', '30m', '20', null],
  );
  const done = required(tasks[2]);
  applyTaskPatch(data, done, { status: 'done' });
  for (const dir of [1, -1]) {
    assert.equal(queryTasks(data, { project: estProj.id, sort: 'completed', dir })[0], done);
  }

  // Indexed batch formatter matches single-task formatting across archived links, private projects, and sparse rows.
  const fresh = createDefaultState(FIXED_NOW).data;
  const parent = required(fresh.tasks[0]);
  const child = required(fresh.tasks[1]);
  const archived = required(fresh.tasks[2]);
  child.parent = parent.id;
  child.deps = [parent.id, 'missing', parent.id];
  child.discoveredFrom = parent.id;
  archived.archived = true;
  archived.parent = parent.id;
  archived.deps = [parent.id];
  archived.discoveredFrom = parent.id;
  fresh.comments.push({ id: 'one', task: parent.id, text: 'one' }, { id: 'two', task: child.id, text: 'two' });
  fresh.projects.push({ id: 'hidden', key: 'HID', name: 'Hidden', private: true, members: [] });
  const privateTask = {
    id: 'private',
    key: 'HID-201',
    project: 'hidden',
    discoveredFrom: parent.id,
    title: 'Private',
    status: 'todo',
    labels: [],
    subtasks: [],
    attachments: [],
    deps: [],
  };
  fresh.tasks.push(privateTask);
  const sparse = { ...privateTask, id: 'other' };
  for (const field of ['key', 'status', 'deps', 'labels', 'subtasks', 'attachments']) {
    assert.ok(Reflect.deleteProperty(sparse, field));
  }
  fresh.tasks.push(sparse);
  const indexed = taskFormatter(fresh);
  assert.deepEqual(
    fresh.tasks.map(indexed),
    fresh.tasks.map(task => formatTaskForApi(fresh, task)),
  );
});
