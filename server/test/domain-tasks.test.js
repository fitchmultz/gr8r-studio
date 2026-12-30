import { test } from 'node:test';
import assert from 'node:assert/strict';
import { required } from './json-helpers.js';
import { DEFAULT_PREFS, DomainError, createDefaultState } from '../../src/core/domain/base.js';
import { addComment, addSubtask, promoteSubtask, removeSubtask, updateComment, updateSubtask } from '../../src/core/domain/actions.js';
import { applyTaskPatch } from '../../src/core/domain/edit-task.js';
import { applyWorkspacePatch } from '../../src/core/domain/merge.js';
import { attachFileRecord, createDoc, updateDoc } from '../../src/core/domain/files.js';
import { childrenOfTask, createLabel, deleteLabel, ensureLabels, removeMember, resolveLabel, updateLabel } from '../../src/core/domain/lookups.js';
import { createProject, deleteProject, duplicateProject, updateProject } from '../../src/core/domain/projects.js';
import { createTask, deleteTasks, duplicateTask } from '../../src/core/domain/tasks.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { formatProjectForApi, formatTaskForApi, taskFormatter, queryTasks, searchWorkspace } from '../../src/core/domain/query.js';

const FIXED_NOW = Date.UTC(2026, 10, 14, 18, 0, 0);

await test('search limits only tasks by default and every collection with an explicit limit', () => {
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
  for (const key of /** @type {const} */ (['tasks', 'people', 'projects', 'docs', 'files', 'comments'])) {
    assert.equal(defaults[key].length, key === 'tasks' ? 30 : 31, key);
    assert.deepEqual(limited[key], defaults[key].slice(0, 1), key);
  }
});

await test('task creation enforces sequential keys, date clamping, validation, and markdown descriptions', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const p = createProject(data, { name: 'Pi Durable', key: 'PID', status: 'active' }, { now: FIXED_NOW });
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
  const afterImport = createTask(data, { project: 'PID', title: 'Next slice' }, { now: FIXED_NOW });
  assert.equal(afterImport.key, 'PID-251');

  assert.throws(() => createTask(data, { project: 'PID', title: 'Bad label', labels: ['nonexistent'] }), DomainError);
  assert.throws(() => createTask(data, { project: 'PID', title: 'Bad status', status: 'doing' }), DomainError);
});

await test('applyTaskPatch preserves completion, recurrence, project-move rekeying, and cascade rules', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const pid = createProject(data, { name: 'Pi Durable', key: 'PID', status: 'active' }, { now: FIXED_NOW });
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
  assert.ok(res.spawned);
  assert.equal(res.spawned.key, 'PID-203');
  assert.equal(res.spawned.status, 'todo');
  assert.equal(res.spawned.due, '2026-11-21');
  assert.equal(required(res.spawned.subtasks[0]).done, false);
  assert.equal(res.spawned.created, FIXED_NOW + 1000);
  applyTaskPatch(data, rec, { status: 'todo' });
  applyTaskPatch(data, rec, { status: 'done' });
  assert.deepEqual(
    data.tasks.filter(t => t.repeatOf === rec.id),
    [res.spawned],
  );

  // Moving to another project assigns a key in the destination project and drops cross-project deps.
  applyTaskPatch(data, res.spawned.id, { project: 'GS', addDeps: [] }, { now: FIXED_NOW + 2000 });
  assert.match(res.spawned.key, /^GS-/);
  assert.deepEqual(res.spawned.deps, []);

  // Deleting a dependency cascades cleanly out of dependent tasks and comments.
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
  const { data } = createDefaultState(FIXED_NOW);
  const alpha = createProject(data, { name: 'Alpha Service', key: 'ALP', status: 'active' }, { now: FIXED_NOW });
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
  assert.ok(moveDone.spawned);
  assert.equal(moveDone.spawned.project, beta.id);
  assert.equal(moveDone.spawned.key, 'BET-202');
  assert.equal(moveDone.spawned.desc, '<p>Hello &amp; world</p>');
});

await test('stale dependencies, removed members, and archived project queries preserve invariants cleanly', () => {
  const { data } = createDefaultState(FIXED_NOW);
  data.members.push({ id: 'm2', name: 'Sam Rivera', email: 'sam@example.com', role: 'Member' });

  const alpha = createProject(data, { name: 'Alpha', key: 'ALP', lead: 'm2', members: ['m2'], status: 'active' }, { now: FIXED_NOW });
  const beta = createProject(data, { name: 'Beta', key: 'BET', status: 'active' }, { now: FIXED_NOW });

  const depArchived = createTask(data, { project: alpha.id, title: 'Dep Archived' }, { now: FIXED_NOW });
  const depMoved = createTask(data, { project: alpha.id, title: 'Dep Moved' }, { now: FIXED_NOW });
  const rec = createTask(
    data,
    {
      project: alpha.id,
      title: 'Weekly Rollup',
      assignee: 'm2',
      deps: [depArchived.id, depMoved.id],
      due: '2026-11-14',
      recur: 'Weekly',
      subtasks: [{ title: 'Check logs', assignee: 'm2' }],
    },
    { now: FIXED_NOW },
  );

  applyTaskPatch(data, depArchived.id, { archived: true }, { now: FIXED_NOW + 100 });
  assert.equal(rec.deps.includes(depArchived.id), false);
  applyTaskPatch(data, depMoved.id, { project: beta.id }, { now: FIXED_NOW + 200 });
  assert.equal(rec.deps.includes(depMoved.id), false);

  // Atomic project milestone mutations preserve concurrent milestones.
  updateProject(data, alpha.id, { addMilestones: [{ name: 'M1', date: '2026-11-20' }] }, { now: FIXED_NOW + 210 });
  updateProject(data, alpha.id, { addMilestones: [{ name: 'M2', date: '2026-11-25' }] }, { now: FIXED_NOW + 220 });
  updateProject(data, alpha.id, { removeMilestones: ['m1'] }, { now: FIXED_NOW + 230 });
  assert.deepEqual(alpha.milestones, [{ name: 'M2', date: '2026-11-25' }]);

  removeMember(data, 'm2');
  assert.equal(alpha.lead, data.me);
  assert.equal(rec.assignee, null);
  assert.equal(required(rec.subtasks[0]).assignee, null);

  alpha.lead = 'm_legacy_removed';
  const alphaDup = duplicateProject(data, alpha.id, { now: FIXED_NOW + 300 });
  assert.equal(alphaDup.lead, data.me);

  const recDup = duplicateTask(data, rec.id, { now: FIXED_NOW + 400 });
  assert.deepEqual(recDup.deps, []);

  const doneRes = applyTaskPatch(data, rec.id, { status: 'done' }, { now: FIXED_NOW + 500 });
  assert.equal(doneRes.completed, true);
  assert.ok(doneRes.spawned);
  assert.deepEqual(doneRes.spawned.deps, []);

  updateProject(data, beta.id, { archived: true }, { now: FIXED_NOW + 600 });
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

await test('subtask lifecycle, promotion, and workspace queries share identical invariants', () => {
  const { data } = createDefaultState(FIXED_NOW);
  createProject(data, { name: 'Pi Durable', key: 'PID', status: 'active' }, { now: FIXED_NOW });
  const parent = createTask(data, { project: 'PID', title: 'Parent slice', priority: 'high', labels: ['backend'], assignee: 'me' }, { now: FIXED_NOW });

  const s1 = addSubtask(data, 'PID-201', { title: 'Wire SSE', note: 'Use `text/event-stream`' }, { now: FIXED_NOW });
  const s2 = addSubtask(data, 'PID-201', 'Add tests', { now: FIXED_NOW });
  updateSubtask(data, 'PID-201', s1.id, { done: true, due: '2026-11-15' }, { now: FIXED_NOW + 500 });
  assert.equal(s1.done, true);
  assert.equal(s1.due, '2026-11-15');

  const promoted = promoteSubtask(data, 'PID-201', s1.id, { now: FIXED_NOW + 1000 });
  assert.equal(promoted.key, 'PID-202');
  assert.equal(promoted.status, 'done');
  assert.equal(promoted.desc, '<p>Use <code>text/event-stream</code></p>');
  assert.equal(parent.subtasks.length, 1);

  removeSubtask(data, 'PID-201', s2.id, { now: FIXED_NOW + 1500 });
  assert.equal(parent.subtasks.length, 0);

  updateProject(data, 'PID', { status: 'risk' }, { now: FIXED_NOW + 2000 });
  assert.equal(required(data.activity[0]).verb, 'changed status of project');

  const openPid = queryTasks(data, { project: 'PID', status: 'open' }, { now: FIXED_NOW });
  assert.deepEqual(
    openPid.map(t => t.key),
    ['PID-201'],
  );

  const hits = searchWorkspace(data, 'event-stream');
  assert.deepEqual(
    hits.tasks.map(t => t.key),
    ['PID-202'],
  );
});

await test('diffWorkspacePatch and applyWorkspacePatch merge concurrent field, subtask, reaction, and colliding key edits', () => {
  const base = createDefaultState(FIXED_NOW);
  createProject(base.data, { name: 'Pi Durable', key: 'PID', status: 'active' }, { now: FIXED_NOW });
  const shared = createTask(base.data, { project: 'PID', title: 'Shared task', priority: 'medium' }, { now: FIXED_NOW });
  const s1 = addSubtask(base.data, shared.id, 'Subtask 1', { now: FIXED_NOW });
  const s2 = addSubtask(base.data, shared.id, 'Subtask 2', { now: FIXED_NOW });
  const c1 = addComment(base.data, shared.id, 'Looks good', { now: FIXED_NOW });
  c1.re = { '👍': ['m1'] };

  const serverState = structuredClone(base);
  const browserState = structuredClone(base);

  // Agent on server updates priority + completes s2 + creates PID-202 + creates project WEB.
  applyTaskPatch(serverState.data, shared.id, { priority: 'urgent' }, { now: FIXED_NOW + 100 });
  updateSubtask(serverState.data, shared.id, s2.id, { done: true }, { now: FIXED_NOW + 100 });
  createTask(serverState.data, { project: 'PID', title: 'Agent slice' }, { now: FIXED_NOW + 100 });
  createProject(serverState.data, { name: 'WebsiteServer', key: 'WEB' }, { now: FIXED_NOW + 100 });

  // Browser concurrently updates status + completes s1 + adds s3 + creates colliding PID-202 + colliding WEB/WEB-201 + toggles reaction & prefs.
  applyTaskPatch(browserState.data, shared.id, { status: 'progress' }, { now: FIXED_NOW + 200 });
  updateSubtask(browserState.data, shared.id, s1.id, { done: true }, { now: FIXED_NOW + 200 });
  addSubtask(browserState.data, shared.id, 'Subtask 3', { now: FIXED_NOW + 200 });
  const browserTask = createTask(browserState.data, { project: 'PID', title: 'Browser slice' }, { now: FIXED_NOW + 200 });
  assert.equal(browserTask.key, 'PID-202');
  const browserProj = createProject(browserState.data, { name: 'WebsiteLocal', key: 'WEB' }, { now: FIXED_NOW + 200 });
  const browserWebTask = createTask(browserState.data, { project: browserProj.id, title: 'Offline web task' }, { now: FIXED_NOW + 200 });
  assert.equal(browserWebTask.key, 'WEB-201');
  required(required(browserState.data.comments.find(c => c.id === c1.id)).re)['🎉'] = ['m1'];
  browserState.prefs.theme = 'dark';
  browserState.views = { p1: { layout: 'board' } };

  const patch = diffWorkspacePatch(base, browserState);
  const { rekeyed } = applyWorkspacePatch(serverState, patch);
  assert.equal(rekeyed, true);

  const mergedShared = required(serverState.data.tasks.find(t => t.id === shared.id));
  assert.equal(mergedShared.priority, 'urgent');
  assert.equal(mergedShared.status, 'progress');
  assert.equal(required(mergedShared.subtasks.find(s => s.id === s1.id)).done, true);
  assert.equal(required(mergedShared.subtasks.find(s => s.id === s2.id)).done, true);
  assert.equal(mergedShared.subtasks.length, 3);

  const pidTasks = serverState.data.tasks.filter(t => t.project === required(base.data.projects.find(p => p.key === 'PID')).id);
  assert.deepEqual(
    pidTasks.map(t => `${t.key}:${t.title}`),
    ['PID-201:Shared task', 'PID-202:Agent slice', 'PID-203:Browser slice'],
  );

  const mergedBrowserProj = required(serverState.data.projects.find(p => p.id === browserProj.id));
  assert.equal(mergedBrowserProj.key, 'WEBX');
  assert.equal(required(serverState.data.tasks.find(t => t.id === browserWebTask.id)).key, 'WEBX-201');
  assert.deepEqual(required(serverState.data.comments.find(c => c.id === c1.id)).re, { '👍': ['m1'], '🎉': ['m1'] });
  assert.equal(serverState.prefs.theme, 'dark');
  assert.deepEqual(serverState.views, { p1: { layout: 'board' } });

  // Prototype-pollution keys in untrusted JSON patches are ignored safely.
  applyWorkspacePatch(serverState, { prefs: { set: { ['__proto__']: { polluted: true } } } });
  assert.equal('polluted' in {}, false);

  // Deleting tasks or projects that own comments (or concurrent deletion) succeeds without 404,
  // and activity histories larger than 1000 entries are preserved intact without silent truncation.
  const delBase = createDefaultState(FIXED_NOW);
  delBase.data.activity = Array.from({ length: 1200 }, (_, i) => ({
    id: `a_seed_${String(i)}`,
    by: 'm1',
    verb: 'updated task',
    task: null,
    project: null,
    at: FIXED_NOW - i,
    extra: '',
  }));
  const pDel = createProject(delBase.data, { name: 'Cleanup', key: 'CLN' }, { now: FIXED_NOW });
  const tDel1 = createTask(delBase.data, { project: pDel.id, title: 'Has comments' }, { now: FIXED_NOW });
  const tDel2 = createTask(delBase.data, { project: pDel.id, title: 'Project cascade' }, { now: FIXED_NOW });
  addComment(delBase.data, tDel1.id, 'Comment A', { now: FIXED_NOW });
  addComment(delBase.data, tDel2.id, 'Comment B', { now: FIXED_NOW });

  const delServer = structuredClone(delBase);
  const delBrowser = structuredClone(delBase);
  // Server already deleted tDel1 concurrently while browser deletes both tDel1 and project CLN + logs new activity.
  deleteTasks(delServer.data, [tDel1.id]);
  deleteTasks(delBrowser.data, [tDel1.id]);
  deleteProject(delBrowser.data, pDel.id);
  applyTaskPatch(delBrowser.data, required(delBrowser.data.tasks[0]).id, { status: 'done' }, { now: FIXED_NOW + 500 });

  const delPatch = diffWorkspacePatch(delBase, delBrowser);
  applyWorkspacePatch(delServer, delPatch);
  assert.equal(
    delServer.data.projects.some(p => p.id === pDel.id),
    false,
  );
  assert.equal(delServer.data.comments.length, 0);
  assert.ok(delServer.data.activity.length > 1200);

  // Concurrent addDeps on server while browser moves or archives the dependency target cleans dependents' deps.
  const depBase = createDefaultState(FIXED_NOW);
  const pAlp = createProject(depBase.data, { name: 'Alpha', key: 'ALP' }, { now: FIXED_NOW });
  const pBet = createProject(depBase.data, { name: 'Beta', key: 'BET' }, { now: FIXED_NOW });
  const tMove = createTask(depBase.data, { project: pBet.id, title: 'Moved target' }, { now: FIXED_NOW });
  const tArch = createTask(depBase.data, { project: pBet.id, title: 'Archived target' }, { now: FIXED_NOW });
  const tDependent = createTask(depBase.data, { project: pBet.id, title: 'Dependent task' }, { now: FIXED_NOW });

  const depServer = structuredClone(depBase);
  const depBrowser = structuredClone(depBase);
  applyTaskPatch(depServer.data, tDependent.id, { addDeps: [tMove.id, tArch.id] }, { now: FIXED_NOW + 100 });
  applyTaskPatch(depBrowser.data, tMove.id, { project: pAlp.id }, { now: FIXED_NOW + 200 });
  applyTaskPatch(depBrowser.data, tArch.id, { archived: true }, { now: FIXED_NOW + 200 });

  applyWorkspacePatch(depServer, diffWorkspacePatch(depBase, depBrowser));
  assert.deepEqual(required(depServer.data.tasks.find(t => t.id === tDependent.id)).deps, []);

  // Single-patch order independence: when dependent C precedes target B in data.tasks and one patch
  // moves B into C's project and links C -> B, C.deps retains [B] without premature per-entry stripping.
  const singleBase = createDefaultState(FIXED_NOW);
  const sAlp = createProject(singleBase.data, { name: 'Alpha', key: 'ALP' }, { now: FIXED_NOW });
  const sBet = createProject(singleBase.data, { name: 'Beta', key: 'BET' }, { now: FIXED_NOW });
  const taskC = createTask(singleBase.data, { project: sAlp.id, title: 'Created first (dependent)' }, { now: FIXED_NOW });
  const taskB = createTask(singleBase.data, { project: sBet.id, title: 'Created second (target)' }, { now: FIXED_NOW + 10 });
  const singleServer = structuredClone(singleBase);
  const singleBrowser = structuredClone(singleBase);
  applyTaskPatch(singleBrowser.data, taskB.id, { project: sAlp.id }, { now: FIXED_NOW + 100 });
  applyTaskPatch(singleBrowser.data, taskC.id, { addDeps: [taskB.id] }, { now: FIXED_NOW + 200 });
  const singleRes = applyWorkspacePatch(singleServer, diffWorkspacePatch(singleBase, singleBrowser));
  assert.equal(singleRes.rekeyed, false);
  assert.deepEqual(required(singleServer.data.tasks.find(t => t.id === taskC.id)).deps, [taskB.id]);

  // Same-patch move task T (with comment + file) out of project P into newly created project Q, then delete P:
  // T, its comment, and its file survive in Q without being cascade-deleted by deleteProject(P).
  const rescueBase = createDefaultState(FIXED_NOW);
  const pOld = createProject(rescueBase.data, { name: 'Old Project', key: 'OLD' }, { now: FIXED_NOW });
  const rescuedTask = createTask(rescueBase.data, { project: pOld.id, title: 'Rescue me' }, { now: FIXED_NOW });
  const rescuedComment = addComment(rescueBase.data, rescuedTask.id, 'Keep this comment', { now: FIXED_NOW });
  rescueBase.data.files.push({ id: 'f_rescue', name: 'spec.md', project: pOld.id, task: rescuedTask.id });
  rescueBase.data.events.push({ id: 'moved', project: pOld.id }, { id: 'deleted', project: pOld.id });

  const rescueServer = structuredClone(rescueBase);
  const rescueBrowser = structuredClone(rescueBase);
  const pDest = createProject(rescueBrowser.data, { name: 'Fresh Home', key: 'OLD_NEXT' }, { now: FIXED_NOW + 50 });
  applyTaskPatch(rescueBrowser.data, rescuedTask.id, { project: pDest.id }, { now: FIXED_NOW + 100 });
  required(rescueBrowser.data.files.find(f => f.id === 'f_rescue')).project = pDest.id;
  required(rescueBrowser.data.events.find(e => e.id === 'moved')).project = pDest.id;
  deleteProject(rescueBrowser.data, pOld.id);

  const rescueOut = applyWorkspacePatch(rescueServer, diffWorkspacePatch(rescueBase, rescueBrowser));
  assert.equal(rescueOut.rekeyed, false);
  assert.equal(
    rescueServer.data.projects.some(p => p.id === pOld.id),
    false,
  );
  assert.equal(rescueServer.data.tasks.find(t => t.id === rescuedTask.id)?.project, pDest.id);
  assert.equal(
    rescueServer.data.comments.some(c => c.id === rescuedComment.id),
    true,
  );
  assert.equal(rescueServer.data.files.find(f => f.id === 'f_rescue')?.project, pDest.id);
  assert.equal(rescueServer.data.events.find(e => e.id === 'moved')?.project, pDest.id);
  assert.equal(
    rescueServer.data.events.some(e => e.id === 'deleted'),
    false,
  );

  // Creating a savedView on project P, deleting P in the same patch, then undoing and renaming the savedView
  // keeps client and server in sync throughout without dropping the savedView.
  const svBase = createDefaultState(FIXED_NOW);
  const pView = createProject(svBase.data, { name: 'View Host', key: 'VWH' }, { now: FIXED_NOW });
  const svServer = structuredClone(svBase);
  const svBrowser = structuredClone(svBase);
  svBrowser.data.savedViews.push({ id: 'sv_1', name: 'Triage', project: pView.id, layout: 'board', filters: [] });
  const undoSnapshot = structuredClone(svBrowser);
  deleteProject(svBrowser.data, pView.id);
  assert.equal(svBrowser.data.savedViews.length, 0);

  applyWorkspacePatch(svServer, diffWorkspacePatch(svBase, svBrowser));
  assert.equal(
    svServer.data.projects.some(p => p.id === pView.id),
    false,
  );
  assert.equal(svServer.data.savedViews.length, 0);

  // Undo restores both project VWH and savedView sv_1, then renaming sv_1 propagates cleanly to server.
  applyWorkspacePatch(svServer, diffWorkspacePatch(svBrowser, undoSnapshot));
  assert.equal(svServer.data.savedViews.find(v => v.id === 'sv_1')?.name, 'Triage');
  const renamedBrowser = structuredClone(undoSnapshot);
  required(renamedBrowser.data.savedViews.find(v => v.id === 'sv_1')).name = 'Bug Triage';
  const renameOut = applyWorkspacePatch(svServer, diffWorkspacePatch(undoSnapshot, renamedBrowser));
  assert.equal(renameOut.rekeyed, false);
  assert.equal(svServer.data.savedViews.find(v => v.id === 'sv_1')?.name, 'Bug Triage');
});

await test('custom workspace labels and parent/child sub-issues enforce cycle, cascade, and concurrent patch invariants', () => {
  const state = createDefaultState(FIXED_NOW);
  // Simulate a pre-migration workspace without data.labels on disk.
  assert.ok(Reflect.deleteProperty(state.data, 'labels'));
  const baseSnap = structuredClone(state);
  ensureLabels(state.data);
  // Pure lazy initialization emits no spurious workspace diff.
  assert.deepEqual(diffWorkspacePatch(baseSnap, state), {});

  const infra = createLabel(state.data, { name: 'Infra', color: 'indigo' });
  assert.equal(infra.id, 'infra');
  assert.throws(() => createLabel(state.data, { name: 'infra' }), DomainError);
  assert.throws(() => createLabel(state.data, { name: 'Poison', color: 'constructor' }), DomainError);
  assert.throws(() => createLabel(state.data, { id: 'prototype', name: 'Bad Explicit Id' }), DomainError);
  updateLabel(state.data, 'Infra', { name: 'Infrastructure', color: '#2288dd' });
  assert.equal(infra.c, '#2288DD');

  // Ordinary label names like "Prototype" get a safe non-colliding id and survive diff/applyWorkspacePatch.
  const protoSnap = structuredClone(state);
  const protoLbl = createLabel(state.data, { name: 'Prototype', color: 'teal' });
  assert.equal(protoLbl.id, 'label-prototype');
  const protoSynced = structuredClone(protoSnap);
  applyWorkspacePatch(protoSynced, diffWorkspacePatch(protoSnap, state));
  assert.equal(resolveLabel(protoSynced.data, 'Prototype')?.id, 'label-prototype');

  const p = createProject(state.data, { name: 'Agent Hierarchy', key: 'AGH' }, { now: FIXED_NOW });
  const pOther = createProject(state.data, { name: 'Other Project', key: 'OTH' }, { now: FIXED_NOW });
  const epic = createTask(state.data, { project: p.id, title: 'Epic: Linear Parity', labels: ['Infrastructure'] }, { now: FIXED_NOW });
  assert.deepEqual(epic.labels, ['infra']);

  const childA = createTask(state.data, { project: p.id, parent: epic.key, title: 'Slice A', status: 'done' }, { now: FIXED_NOW });
  const childB = createTask(state.data, { project: p.id, parent: epic.id, title: 'Slice B', status: 'todo' }, { now: FIXED_NOW });
  const childCanceled = createTask(state.data, { project: p.id, parent: epic.id, title: 'Canceled slice', status: 'canceled' }, { now: FIXED_NOW });

  // Self-parent, ancestor cycles, and cross-project parents are rejected.
  assert.throws(() => applyTaskPatch(state.data, epic, { parent: epic.id }), DomainError);
  assert.throws(() => applyTaskPatch(state.data, epic, { parent: childA.id }), DomainError);
  const otherTask = createTask(state.data, { project: pOther.id, title: 'Foreign task' }, { now: FIXED_NOW });
  assert.throws(() => applyTaskPatch(state.data, childA, { parent: otherTask.id }), DomainError);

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

  // Promoting a subtask attaches it as a child sub-issue of the parent task.
  const sub = addSubtask(state.data, childB, 'Promoted piece', { now: FIXED_NOW });
  const promoted = promoteSubtask(state.data, childB, sub.id, { now: FIXED_NOW });
  assert.equal(promoted.parent, childB.id);

  // Duplicating a project remaps parent links across copied tasks.
  const pDup = duplicateProject(state.data, p, { now: FIXED_NOW });
  const dupTasks = queryTasks(state.data, { project: pDup.id });
  const dupEpic = required(dupTasks.find(t => t.title === epic.title));
  const dupChildA = required(dupTasks.find(t => t.title === childA.title));
  assert.equal(dupChildA.parent, dupEpic.id);

  // Moving a parent task to another project detaches children left behind; deleting a label strips it from tasks.
  const preDeleteSnap = structuredClone(state);
  state.views = { [`p:${p.id}`]: { filters: [{ f: 'labels', op: 'is', v: ['infra'] }] } };
  state.data.savedViews.push({ id: 'sv-infra', name: 'Infra only', project: p.id, filters: [{ f: 'labels', op: 'is', v: ['infra'] }] });
  deleteLabel(state.data, 'infra', { views: state.views });
  assert.deepEqual(epic.labels, []);
  assert.deepEqual(required(state.views[`p:${p.id}`])['filters'], []);
  assert.deepEqual(required(state.data.savedViews.find(v => v.id === 'sv-infra')).filters, []);
  const offlineClient = structuredClone(preDeleteSnap);
  offlineClient.data.savedViews.push({
    id: 'sv-offline',
    name: 'Offline infra',
    project: p.id,
    filters: [{ f: 'labels', op: 'is', v: ['infra', 'bug'] }],
  });
  offlineClient.views = { [`p:${p.id}`]: { filters: [{ f: 'labels', op: 'is', v: ['infra'] }] } };
  applyWorkspacePatch(state, diffWorkspacePatch(preDeleteSnap, offlineClient));
  assert.deepEqual(required(state.data.savedViews.find(v => v.id === 'sv-offline')).filters, [{ f: 'labels', op: 'is', v: ['bug'] }]);
  assert.deepEqual(required(state.views[`p:${p.id}`])['filters'], []);
  applyTaskPatch(state.data, childB, { project: pOther.id }, { now: FIXED_NOW });
  assert.equal(childB.parent, null);
  assert.equal(promoted.parent, null);

  // Concurrent offline cycle (A.parent = B and B.parent = A) is sanitized on applyWorkspacePatch.
  assert.equal(childrenOfTask(state.data, epic.id).length, 2);
  const tab2 = structuredClone(state);
  const res = applyWorkspacePatch(tab2, {
    tasks: {
      updated: {
        [epic.id]: { fields: { set: { parent: childA.id } } },
      },
    },
  });
  assert.equal(res.rekeyed, true);
  assert.equal(
    Boolean(required(tab2.data.tasks.find(x => x.id === epic.id)).parent) && Boolean(required(tab2.data.tasks.find(x => x.id === childA.id)).parent),
    false,
  );
  deleteTasks(state.data, [epic.id]);
  assert.equal(childA.parent, null);
});

await test('dependency writes reject cycles and sync drops only the concurrent edge that closes a cycle', () => {
  const state = createDefaultState(FIXED_NOW);
  const p = createProject(state.data, { name: 'Cycle test', key: 'CYC' }, { now: FIXED_NOW });
  const [a, b, c] = ['A', 'B', 'C'].map(title => createTask(state.data, { project: p.id, title }, { now: FIXED_NOW }));
  assert.ok(a);
  assert.ok(b);
  assert.ok(c);
  /** @param {string[]} keys */
  const cycle = keys => ({ name: 'DomainError', status: 400, message: `Dependency cycle detected: ${keys.join(' -> ')}` });
  assert.throws(() => createTask(state.data, { id: 'self', project: p.id, key: 'CYC-999', title: 'Self', deps: ['self'] }), cycle(['CYC-999', 'CYC-999']));
  applyTaskPatch(state.data, a, { deps: [b.id] }, { now: FIXED_NOW + 1 });
  assert.throws(() => applyTaskPatch(state.data, b, { addDeps: [a.key] }), cycle([b.key, a.key, b.key]));
  applyTaskPatch(state.data, b, { deps: [c.id] }, { now: FIXED_NOW + 2 });
  assert.throws(() => applyTaskPatch(state.data, c, { deps: [a.key], title: 'No partial update' }), cycle([c.key, a.key, b.key, c.key]));
  assert.equal(c.title, 'C');
  assert.deepEqual(c.deps, []);

  applyTaskPatch(state.data, b, { deps: [] }, { now: FIXED_NOW + 3 });
  const client = structuredClone(state);
  const server = structuredClone(state);
  applyTaskPatch(client.data, b.key, { addDeps: [c.id] }, { now: FIXED_NOW + 4 });
  applyTaskPatch(server.data, c.key, { addDeps: [a.id] }, { now: FIXED_NOW + 5 });
  const { rekeyed } = applyWorkspacePatch(server, diffWorkspacePatch(state, client), { now: FIXED_NOW + 6 });
  assert.equal(rekeyed, true);
  assert.deepEqual(
    queryTasks(server.data, { project: p.id }).map(t => t.deps),
    [[b.id], [], [a.id]],
  );
});

await test('project last activity uses epoch milliseconds for tasks, subtasks, comments, and docs', () => {
  const state = createDefaultState(FIXED_NOW);
  const { data } = state;
  const p = createProject(data, { name: 'Activity', key: 'ACT' }, { now: FIXED_NOW });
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
});

await test('indexed task responses match single-task formatting, including archived links and private projects', () => {
  const { data } = createDefaultState();
  const [parent, child, archived] = data.tasks;
  assert.ok(parent);
  assert.ok(child);
  assert.ok(archived);
  child.parent = parent.id;
  child.deps = [parent.id, 'missing', parent.id];
  child.discoveredFrom = parent.id;
  archived.archived = true;
  archived.parent = parent.id;
  archived.deps = [parent.id];
  archived.discoveredFrom = parent.id;
  data.comments.push({ id: 'one', task: parent.id, text: 'one' }, { id: 'two', task: child.id, text: 'two' });
  data.projects.push({ id: 'hidden', key: 'HID', name: 'Hidden', private: true, members: [] });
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
  data.tasks.push(privateTask);
  // Older workspaces can contain private task rows with just the link and title.
  const sparse = { ...privateTask, id: 'other' };
  for (const field of ['key', 'status', 'deps', 'labels', 'subtasks', 'attachments']) {
    assert.ok(Reflect.deleteProperty(sparse, field));
  }
  data.tasks.push(sparse);
  const indexed = taskFormatter(data);
  assert.deepEqual(
    data.tasks.map(indexed),
    data.tasks.map(task => formatTaskForApi(data, task)),
  );
});

await test('createTask and subtask normalization coerce non-string titles instead of throwing TypeError', () => {
  const { data } = createDefaultState();
  const project = required(data.projects[0]);
  /** @type {import('../../types/fork-domain.js').SubtaskInput} */
  const rawSub = { title: '' };
  Reflect.set(rawSub, 'title', 456);
  /** @type {import('../../types/fork-domain.js').TaskInput} */
  const rawTask = { project: project.id, title: '', subtasks: [rawSub] };
  Reflect.set(rawTask, 'title', 123);
  const task = createTask(data, rawTask);
  assert.equal(task.title, '123');
  assert.equal(required(task.subtasks[0]).title, '456');
  assert.throws(() => addSubtask(data, task.id, { title: '   ' }), DomainError);
  /** @type {import('../../types/fork-domain.js').SubtaskInput} */
  const numericSub = { title: '' };
  Reflect.set(numericSub, 'title', 789);
  const sub = addSubtask(data, task.id, numericSub);
  assert.equal(sub.title, '789');
  /** @type {import('../../types/fork-domain.js').TaskInput} */
  const arrayTitleTask = { project: project.id, title: '' };
  Reflect.set(arrayTitleTask, 'title', ['Release notes']);
  assert.equal(createTask(data, arrayTitleTask).title, 'Release notes');
});

await test('concurrent task list edits preserve standalone attachments and send full fields for older peers', () => {
  const base = createDefaultState();
  const a = createTask(base.data, { title: 'A' });
  const b = createTask(base.data, { title: 'B' });
  const task = createTask(base.data, { title: 'Target', attachments: [{ id: 'local', name: 'note' }] });
  const red = createLabel(base.data, { name: 'Red', color: 'rose' });
  const blue = createLabel(base.data, { name: 'Blue', color: 'blue' });
  const server = structuredClone(base);
  const browser = structuredClone(base);
  applyTaskPatch(server.data, task.id, { addLabels: [red.id], addDeps: [a.id] });
  applyTaskPatch(browser.data, task.id, { addLabels: [blue.id], addDeps: [b.id] });
  attachFileRecord(server.data, { task: task.id, name: 'one.txt' });
  attachFileRecord(browser.data, { task: task.id, name: 'two.txt' });
  browser.data.unreadInboxCount = 5;
  const patch = diffWorkspacePatch(base, browser);
  assert.equal(patch.extraData, undefined);
  const set = required(patch.tasks?.updated?.[task.id]?.fields?.set);
  assert.deepEqual(set['labels'], [blue.id]);
  assert.deepEqual(set['deps'], [b.id]);
  assert.deepEqual(set['attachments'], browser.data.tasks.find(t => t.id === task.id)?.attachments);
  const oldClientTarget = structuredClone(server);
  applyWorkspacePatch(oldClientTarget, { files: required(patch.files), tasks: { updated: { [task.id]: { fields: { set } } } } });
  const files = required(oldClientTarget.data.tasks.find(t => t.id === task.id)).attachments;
  assert.deepEqual(new Set(files.map(f => f.name)), new Set(['note', 'one.txt', 'two.txt']));
  applyWorkspacePatch(server, patch);
  const merged = required(server.data.tasks.find(t => t.id === task.id));
  assert.deepEqual(merged.labels, [red.id, blue.id]);
  assert.deepEqual(merged.deps, [a.id, b.id]);
  assert.deepEqual(
    merged.attachments.map(f => f.name),
    ['note', 'one.txt', 'two.txt'],
  );
});

await test('task sorting compares durations and keeps missing values last in either direction', () => {
  const { data } = createDefaultState();
  const p = createProject(data, { name: 'Estimates' });
  const tasks = ['2d', '30m', null, '2h', '10h', '100', '20'].map(estimate => createTask(data, { project: p.id, title: 'Work', estimate }));
  assert.deepEqual(
    queryTasks(data, { project: p.id, sort: 'estimate' }).map(t => t.estimate),
    ['20', '30m', '100', '2h', '10h', '2d', null],
  );
  assert.deepEqual(
    queryTasks(data, { project: p.id, sort: 'estimate', dir: -1 }).map(t => t.estimate),
    ['2d', '10h', '2h', '100', '30m', '20', null],
  );
  const done = required(tasks[2]);
  applyTaskPatch(data, done, { status: 'done' });
  for (const dir of [1, -1]) {
    assert.equal(queryTasks(data, { project: p.id, sort: 'completed', dir })[0], done);
  }
});

await test('offline recurring merge deduplicates untouched follow-ups without dropping edited or chained follow-ups', () => {
  const base = createDefaultState(FIXED_NOW);
  const p = createProject(base.data, { name: 'Ops', key: 'OPS' }, { now: FIXED_NOW });
  const recurTask = createTask(base.data, { project: p.id, title: 'Weekly sync', recur: 'Weekly', due: '2026-12-28' }, { now: FIXED_NOW });

  // Case 1: Two browsers complete the same recurring task offline without editing the spawned follow-up -> 1 follow-up
  const a1 = structuredClone(base);
  const b1 = structuredClone(base);
  applyTaskPatch(a1.data, recurTask.id, { status: 'done' }, { now: FIXED_NOW + 1000 });
  applyTaskPatch(b1.data, recurTask.id, { status: 'done' }, { now: FIXED_NOW + 1500 });
  applyWorkspacePatch(a1, diffWorkspacePatch(base, b1), { now: FIXED_NOW + 2000 });
  const untouchedFollowups = a1.data.tasks.filter(t => t.repeatOf === recurTask.id && t.archived !== true && t.status !== 'canceled');
  assert.equal(untouchedFollowups.length, 1);

  // Case 2: Second browser edits and completes its follow-up (spawning a grandchild) -> edits and grandchild survive intact
  const a2 = structuredClone(base);
  const b2 = structuredClone(base);
  applyTaskPatch(a2.data, recurTask.id, { status: 'done' }, { now: FIXED_NOW + 1000 });
  const bSpawn = required(applyTaskPatch(b2.data, recurTask.id, { status: 'done' }, { now: FIXED_NOW + 1500 }).spawned);
  const bGrand = required(applyTaskPatch(b2.data, bSpawn.id, { title: 'Edited follow-up', status: 'done' }, { now: FIXED_NOW + 1600 }).spawned);
  applyWorkspacePatch(a2, diffWorkspacePatch(base, b2), { now: FIXED_NOW + 2000 });
  const survivingEdited = required(a2.data.tasks.find(t => t.id === bSpawn.id));
  const survivingGrand = required(a2.data.tasks.find(t => t.id === bGrand.id));
  assert.equal(survivingEdited.title, 'Edited follow-up');
  assert.equal(survivingEdited.status, 'done');
  assert.equal(survivingGrand.repeatOf, bSpawn.id);
});

await test('DEFAULT_PREFS is frozen and createDefaultState isolates hiddenProjects across instances', () => {
  assert.equal(Object.isFrozen(DEFAULT_PREFS), true);
  assert.equal(Object.isFrozen(DEFAULT_PREFS.hiddenProjects), true);
  const s1 = createDefaultState(FIXED_NOW);
  const s2 = createDefaultState(FIXED_NOW);
  assert.notEqual(s1.prefs.hiddenProjects, s2.prefs.hiddenProjects);
  required(s1.prefs.hiddenProjects).push('p1');
  assert.deepEqual(s2.prefs.hiddenProjects, []);
  assert.deepEqual(DEFAULT_PREFS.hiddenProjects, []);
});

await test('applyWorkspacePatch rejects crafted __proto__ and constructor IDs in created rows', () => {
  const state = createDefaultState(FIXED_NOW);
  const beforeLabels = state.data.labels.length;
  const beforeProjects = state.data.projects.length;
  applyWorkspacePatch(state, {
    labels: {
      created: [
        { id: '__proto__', name: 'Evil', c: '#111111' },
        { id: 'constructor', name: 'Evil2', c: '#222222' },
        { id: 'prototype', name: 'Evil3', c: '#333333' },
      ],
    },
    projects: {
      created: [{ id: '__proto__', key: 'EVL', name: 'Evil project' }],
    },
  });
  assert.equal(state.data.labels.length, beforeLabels);
  assert.equal(state.data.projects.length, beforeProjects);
});

await test('createProject validates starterTasks before mutating data.projects and malformed inputs throw DomainError', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const beforeCount = data.projects.length;
  const beforeTasks = data.tasks.length;
  assert.throws(
    () => createProject(data, { name: 'Atomic', key: 'ATM' }, { starterTasks: ['Valid task', '   '] }),
    err => err instanceof DomainError && err.status === 400,
  );
  assert.equal(data.projects.length, beforeCount);
  assert.equal(data.tasks.length, beforeTasks);

  /** @type {import('../../types/fork-domain.js').TaskInput} */
  const badPatch = {};
  Reflect.set(badPatch, 'title', 123);
  assert.throws(
    () => applyTaskPatch(data, required(data.tasks[0]), badPatch),
    err => err instanceof DomainError && err.status === 400,
  );
});
