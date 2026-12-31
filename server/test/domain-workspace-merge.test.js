import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addComment, addSubtask, claimTask, updateSubtask } from '../../src/core/domain/actions.js';
import { createDefaultState } from '../../src/core/domain/base.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { applyTaskPatch } from '../../src/core/domain/edit-task.js';
import { attachFileRecord, createDoc, docsOfProject, updateDoc } from '../../src/core/domain/files.js';
import { syncGitHubPullRequests } from '../../src/core/domain/github.js';
import { createLabel, deleteLabel, isTaskReady, resolveLabel } from '../../src/core/domain/lookups.js';
import { applyWorkspacePatch } from '../../src/core/domain/merge.js';
import { createProject, deleteProject } from '../../src/core/domain/projects.js';
import { queryTasks } from '../../src/core/domain/query.js';
import { createTask, deleteTasks } from '../../src/core/domain/tasks.js';
import { FIXED_NOW, createProjectWorkspace, mergePeer } from './domain-helpers.js';
import { required } from './json-helpers.js';

await test('concurrent field, subtask, reaction, key-collision, prefs, and prototype-pollution patches merge safely', () => {
  const { state: base, project: pid } = createProjectWorkspace({ name: 'Pi Durable', key: 'PID', status: 'active' });
  const shared = createTask(base.data, { project: pid.id, title: 'Shared task', priority: 'medium' }, { now: FIXED_NOW });
  const s1 = addSubtask(base.data, shared.id, 'Subtask 1', { now: FIXED_NOW });
  const s2 = addSubtask(base.data, shared.id, 'Subtask 2', { now: FIXED_NOW });
  const c1 = addComment(base.data, shared.id, 'Looks good', { now: FIXED_NOW });
  c1.re = { thumbsup: ['m1'] };

  const server = structuredClone(base);
  const browser = structuredClone(base);

  // Server updates priority, completes s2, creates PID-202 and project WEB.
  applyTaskPatch(server.data, shared.id, { priority: 'urgent' }, { now: FIXED_NOW + 100 });
  updateSubtask(server.data, shared.id, s2.id, { done: true }, { now: FIXED_NOW + 100 });
  createTask(server.data, { project: 'PID', title: 'Agent slice' }, { now: FIXED_NOW + 100 });
  createProject(server.data, { name: 'WebsiteServer', key: 'WEB' }, { now: FIXED_NOW + 100 });

  // Browser concurrently updates status, completes s1, adds s3, creates colliding PID-202 and WEB/WEB-201, plus reaction/prefs/views.
  applyTaskPatch(browser.data, shared.id, { status: 'progress' }, { now: FIXED_NOW + 200 });
  updateSubtask(browser.data, shared.id, s1.id, { done: true }, { now: FIXED_NOW + 200 });
  addSubtask(browser.data, shared.id, 'Subtask 3', { now: FIXED_NOW + 200 });
  const browserTask = createTask(browser.data, { project: 'PID', title: 'Browser slice' }, { now: FIXED_NOW + 200 });
  assert.equal(browserTask.key, 'PID-202');
  const browserProj = createProject(browser.data, { name: 'WebsiteLocal', key: 'WEB' }, { now: FIXED_NOW + 200 });
  const browserWebTask = createTask(browser.data, { project: browserProj.id, title: 'Offline web task' }, { now: FIXED_NOW + 200 });
  required(required(browser.data.comments.find(c => c.id === c1.id)).re)['rocket'] = ['m1'];
  browser.prefs.theme = 'dark';
  browser.views = { p1: { layout: 'board' } };

  const { rekeyed } = mergePeer(base, server, browser);
  assert.equal(rekeyed, true);

  const mergedShared = required(server.data.tasks.find(t => t.id === shared.id));
  assert.equal(mergedShared.priority, 'urgent');
  assert.equal(mergedShared.status, 'progress');
  assert.equal(required(mergedShared.subtasks.find(s => s.id === s1.id)).done, true);
  assert.equal(required(mergedShared.subtasks.find(s => s.id === s2.id)).done, true);
  assert.equal(mergedShared.subtasks.length, 3);
  assert.deepEqual(
    server.data.tasks.filter(t => t.project === pid.id).map(t => `${t.key}:${t.title}`),
    ['PID-201:Shared task', 'PID-202:Agent slice', 'PID-203:Browser slice'],
  );
  assert.equal(required(server.data.projects.find(p => p.id === browserProj.id)).key, 'WEBX');
  assert.equal(required(server.data.tasks.find(t => t.id === browserWebTask.id)).key, 'WEBX-201');
  assert.deepEqual(required(server.data.comments.find(c => c.id === c1.id)).re, { thumbsup: ['m1'], rocket: ['m1'] });
  assert.equal(server.prefs.theme, 'dark');
  assert.deepEqual(server.views, { p1: { layout: 'board' } });

  // Prototype-pollution prefs keys and crafted unsafe row IDs are ignored safely.
  const beforeLabels = server.data.labels.length;
  const beforeProjects = server.data.projects.length;
  applyWorkspacePatch(server, {
    prefs: { set: { ['__proto__']: { polluted: true } } },
    labels: {
      created: [
        { id: '__proto__', name: 'Evil', c: '#111111' },
        { id: 'constructor', name: 'Evil2', c: '#222222' },
        { id: 'prototype', name: 'Evil3', c: '#333333' },
      ],
    },
    projects: { created: [{ id: '__proto__', key: 'EVL', name: 'Evil project' }] },
  });
  assert.equal('polluted' in {}, false);
  assert.equal(server.data.labels.length, beforeLabels);
  assert.equal(server.data.projects.length, beforeProjects);
});

await test('concurrent deletions preserve long activity, rescue moved project records, and restore savedViews on undo', () => {
  // Concurrent deletion succeeds without 404 and preserves >1000 activity entries without truncation.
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
  deleteTasks(delServer.data, [tDel1.id]);
  deleteTasks(delBrowser.data, [tDel1.id]);
  deleteProject(delBrowser.data, pDel.id);
  applyTaskPatch(delBrowser.data, required(delBrowser.data.tasks[0]).id, { status: 'done' }, { now: FIXED_NOW + 500 });
  mergePeer(delBase, delServer, delBrowser);
  assert.equal(
    delServer.data.projects.some(p => p.id === pDel.id),
    false,
  );
  assert.equal(delServer.data.comments.length, 0);
  assert.ok(delServer.data.activity.length > 1200);

  // Same-patch move of task, comment, file, and event out of project P into new project Q survives deleteProject(P).
  const { state: rescueBase, project: pOld } = createProjectWorkspace({ name: 'Old Project', key: 'OLD' });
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

  assert.equal(mergePeer(rescueBase, rescueServer, rescueBrowser).rekeyed, false);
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

  // Deleting a project with a savedView, then undoing and renaming the savedView stays in sync.
  const { state: svBase, project: pView } = createProjectWorkspace({ name: 'View Host', key: 'VWH' });
  const svServer = structuredClone(svBase);
  const svBrowser = structuredClone(svBase);
  svBrowser.data.savedViews.push({ id: 'sv_1', name: 'Triage', project: pView.id, layout: 'board', filters: [] });
  const undoSnapshot = structuredClone(svBrowser);
  deleteProject(svBrowser.data, pView.id);
  mergePeer(svBase, svServer, svBrowser);
  assert.equal(svServer.data.savedViews.length, 0);

  mergePeer(svBrowser, svServer, undoSnapshot);
  assert.equal(svServer.data.savedViews.find(v => v.id === 'sv_1')?.name, 'Triage');
  const renamedBrowser = structuredClone(undoSnapshot);
  required(renamedBrowser.data.savedViews.find(v => v.id === 'sv_1')).name = 'Bug Triage';
  assert.equal(mergePeer(undoSnapshot, svServer, renamedBrowser).rekeyed, false);
  assert.equal(svServer.data.savedViews.find(v => v.id === 'sv_1')?.name, 'Bug Triage');
});

await test('concurrent list edits merge standalone attachments, support older peers, and omit unreadInboxCount', () => {
  const base = createDefaultState(FIXED_NOW);
  const a = createTask(base.data, { title: 'A' }, { now: FIXED_NOW });
  const b = createTask(base.data, { title: 'B' }, { now: FIXED_NOW });
  const task = createTask(base.data, { title: 'Target', attachments: [{ id: 'local', name: 'note' }] }, { now: FIXED_NOW });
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
  const oldFiles = required(oldClientTarget.data.tasks.find(t => t.id === task.id)).attachments;
  assert.deepEqual(new Set(oldFiles.map(f => f.name)), new Set(['note', 'one.txt', 'two.txt']));

  applyWorkspacePatch(server, patch);
  const merged = required(server.data.tasks.find(t => t.id === task.id));
  assert.deepEqual(merged.labels, [red.id, blue.id]);
  assert.deepEqual(merged.deps, [a.id, b.id]);
  assert.deepEqual(
    merged.attachments.map(f => f.name),
    ['note', 'one.txt', 'two.txt'],
  );
});

await test('dependency, parent, and label filter invariants hold across concurrent patches', () => {
  // Concurrent addDeps vs move/archive strips invalid deps; single-patch move+link is order-independent.
  const { state: depBase, project: pAlp } = createProjectWorkspace({ name: 'Alpha', key: 'ALP' });
  const pBet = createProject(depBase.data, { name: 'Beta', key: 'BET' }, { now: FIXED_NOW });
  const tMove = createTask(depBase.data, { project: pBet.id, title: 'Moved target' }, { now: FIXED_NOW });
  const tArch = createTask(depBase.data, { project: pBet.id, title: 'Archived target' }, { now: FIXED_NOW });
  const tDependent = createTask(depBase.data, { project: pBet.id, title: 'Dependent task' }, { now: FIXED_NOW });
  const tOrderDep = createTask(depBase.data, { project: pAlp.id, title: 'First (dependent)' }, { now: FIXED_NOW });
  const tOrderTarget = createTask(depBase.data, { project: pBet.id, title: 'Second (target)' }, { now: FIXED_NOW + 10 });

  const depServer = structuredClone(depBase);
  const depBrowser = structuredClone(depBase);
  applyTaskPatch(depServer.data, tDependent.id, { addDeps: [tMove.id, tArch.id] }, { now: FIXED_NOW + 100 });
  applyTaskPatch(depBrowser.data, tMove.id, { project: pAlp.id }, { now: FIXED_NOW + 200 });
  applyTaskPatch(depBrowser.data, tArch.id, { archived: true }, { now: FIXED_NOW + 200 });
  applyTaskPatch(depBrowser.data, tOrderTarget.id, { project: pAlp.id }, { now: FIXED_NOW + 210 });
  applyTaskPatch(depBrowser.data, tOrderDep.id, { addDeps: [tOrderTarget.id] }, { now: FIXED_NOW + 220 });
  mergePeer(depBase, depServer, depBrowser);
  assert.deepEqual(required(depServer.data.tasks.find(t => t.id === tDependent.id)).deps, []);
  assert.deepEqual(required(depServer.data.tasks.find(t => t.id === tOrderDep.id)).deps, [tOrderTarget.id]);

  // Concurrent dependency cycle drops only the closing edge; concurrent parent cycle breaks safely.
  const { state: cycBase, project: pCyc } = createProjectWorkspace({ name: 'Cycle', key: 'CYC' });
  const a = createTask(cycBase.data, { project: pCyc.id, title: 'A' }, { now: FIXED_NOW });
  const b = createTask(cycBase.data, { project: pCyc.id, title: 'B' }, { now: FIXED_NOW });
  const c = createTask(cycBase.data, { project: pCyc.id, title: 'C' }, { now: FIXED_NOW });
  applyTaskPatch(cycBase.data, a, { deps: [b.id] }, { now: FIXED_NOW + 1 });
  applyTaskPatch(cycBase.data, b, { parent: a.id }, { now: FIXED_NOW + 1 });

  const cycServer = structuredClone(cycBase);
  const cycClient = structuredClone(cycBase);
  applyTaskPatch(cycClient.data, b.key, { addDeps: [c.id] }, { now: FIXED_NOW + 2 });
  applyTaskPatch(cycServer.data, c.key, { addDeps: [a.id] }, { now: FIXED_NOW + 3 });
  assert.equal(mergePeer(cycBase, cycServer, cycClient, { now: FIXED_NOW + 4 }).rekeyed, true);
  assert.deepEqual(
    queryTasks(cycServer.data, { project: pCyc.id }).map(t => t.deps),
    [[b.id], [], [a.id]],
  );

  assert.equal(applyWorkspacePatch(cycServer, { tasks: { updated: { [a.id]: { fields: { set: { parent: b.id } } } } } }).rekeyed, true);
  const aParent = required(cycServer.data.tasks.find(x => x.id === a.id)).parent ?? '';
  const bParent = required(cycServer.data.tasks.find(x => x.id === b.id)).parent ?? '';
  assert.equal(aParent !== '' && bParent !== '', false);

  // Deleted label scrubs offline savedViews/views filters; safe Prototype label survives diff/apply.
  const { state: lblBase, project: pLbl } = createProjectWorkspace({ name: 'Labels', key: 'LBL' });
  createLabel(lblBase.data, { name: 'Infra', color: 'indigo' });
  const lblServer = structuredClone(lblBase);
  const lblClient = structuredClone(lblBase);
  deleteLabel(lblServer.data, 'infra', { views: lblServer.views });
  createLabel(lblClient.data, { name: 'Prototype', color: 'teal' });
  lblClient.data.savedViews.push({
    id: 'sv-offline',
    name: 'Offline infra',
    project: pLbl.id,
    filters: [{ f: 'labels', op: 'is', v: ['infra', 'bug'] }],
  });
  lblClient.views = { [`p:${pLbl.id}`]: { filters: [{ f: 'labels', op: 'is', v: ['infra'] }] } };
  mergePeer(lblBase, lblServer, lblClient);
  assert.equal(resolveLabel(lblServer.data, 'Prototype')?.id, 'label-prototype');
  assert.deepEqual(required(lblServer.data.savedViews.find(v => v.id === 'sv-offline')).filters, [{ f: 'labels', op: 'is', v: ['bug'] }]);
  assert.deepEqual(required(lblServer.views[`p:${pLbl.id}`])['filters'], []);
});

await test('offline recurring merge deduplicates untouched follow-ups without dropping edited or chained ones', () => {
  const { state: base, project: p } = createProjectWorkspace({ name: 'Ops', key: 'OPS' });
  const recurTask = createTask(base.data, { project: p.id, title: 'Weekly sync', recur: 'Weekly', due: '2026-12-28' }, { now: FIXED_NOW });

  const a1 = structuredClone(base);
  const b1 = structuredClone(base);
  applyTaskPatch(a1.data, recurTask.id, { status: 'done' }, { now: FIXED_NOW + 1000 });
  applyTaskPatch(b1.data, recurTask.id, { status: 'done' }, { now: FIXED_NOW + 1500 });
  mergePeer(base, a1, b1, { now: FIXED_NOW + 2000 });
  assert.equal(a1.data.tasks.filter(t => t.repeatOf === recurTask.id && t.archived !== true && t.status !== 'canceled').length, 1);

  const a2 = structuredClone(base);
  const b2 = structuredClone(base);
  applyTaskPatch(a2.data, recurTask.id, { status: 'done' }, { now: FIXED_NOW + 1000 });
  const bSpawn = required(applyTaskPatch(b2.data, recurTask.id, { status: 'done' }, { now: FIXED_NOW + 1500 }).spawned);
  const bGrand = required(applyTaskPatch(b2.data, bSpawn.id, { title: 'Edited follow-up', status: 'done' }, { now: FIXED_NOW + 1600 }).spawned);
  mergePeer(base, a2, b2, { now: FIXED_NOW + 2000 });
  const survivingEdited = required(a2.data.tasks.find(t => t.id === bSpawn.id));
  assert.equal(survivingEdited.title, 'Edited follow-up');
  assert.equal(survivingEdited.status, 'done');
  assert.equal(required(a2.data.tasks.find(t => t.id === bGrand.id)).repeatOf, bSpawn.id);
});

await test('legacy drawer HTML edits reconcile descMd without mangling literal block-marker paragraphs', () => {
  const state = createDefaultState(FIXED_NOW);
  const task = createTask(state.data, { title: 'Rich source', description: '# Plan\n\nBody' }, { now: FIXED_NOW });
  const richEdit = structuredClone(state);
  required(richEdit.data.tasks.find(t => t.id === task.id)).desc = '<h3>Changed in the drawer</h3><pre data-lang="ts"><code>a &lt; b</code></pre>';
  const richRes = mergePeer(state, state, richEdit, { now: FIXED_NOW + 2 });
  assert.equal(richRes.rekeyed, false);
  assert.equal(richRes.reconciled, true);
  assert.equal(task.descMd, '### Changed in the drawer\n\n```ts\na < b\n```');
  assert.equal(task.desc, '<h3>Changed in the drawer</h3><pre data-lang="ts"><code class="language-ts">a &lt; b</code></pre>');

  const literal = createTask(state.data, { title: 'Literal markers', descHtml: '<p>- keep literal</p>' }, { now: FIXED_NOW + 3 });
  const legacyBase = structuredClone(state);
  const legacyTask = required(legacyBase.data.tasks.find(x => x.id === literal.id));
  delete legacyTask.descMd;
  const legacyEdited = structuredClone(legacyBase);
  required(legacyEdited.data.tasks.find(x => x.id === literal.id)).desc = '<p>- keep literal</p><p>&gt; still quote char</p>';
  const litRes = mergePeer(state, legacyBase, legacyEdited);
  assert.equal(litRes.rekeyed, false);
  assert.equal(litRes.reconciled, true);
  assert.equal(required(legacyBase.data.tasks.find(x => x.id === literal.id)).desc, '<p>- keep literal</p><p>&gt; still quote char</p>');
});

await test('concurrent doc slug collisions, doc rescues across deleted projects, PR mention races, and offline claim releases merge cleanly', () => {
  const { state, project: p } = createProjectWorkspace({ name: 'Docs & Sync', key: 'DSY' });
  const snapBeforeDoc = structuredClone(state);
  const doc = createDoc(state.data, { project: p.id, title: 'Runbook & Architecture', bodyMarkdown: 'Primary' }, { now: FIXED_NOW + 10 });

  const peer = structuredClone(snapBeforeDoc);
  const peerDoc = createDoc(peer.data, { project: p.id, title: 'Runbook & Architecture', bodyMarkdown: 'Peer established' }, { now: FIXED_NOW + 15 });
  mergePeer(snapBeforeDoc, peer, state);
  const peerDocs = docsOfProject(peer.data, p.id);
  assert.equal(peerDocs.find(d => d.id === peerDoc.id)?.slug, 'runbook-architecture');
  assert.equal(peerDocs.find(d => d.id === doc.id)?.slug, 'runbook-architecture-2');

  // Updating a doc slug to collide with an untouched doc keeps the untouched doc's slug; rescuing a doc from a deleted project also avoids stealing slugs.
  const d1 = createDoc(state.data, { project: p.id, title: 'Alpha' }, { now: FIXED_NOW + 20 });
  updateDoc(state.data, d1.id, { title: 'Beta' }, { now: FIXED_NOW + 21 });
  const d2 = createDoc(state.data, { project: p.id, title: 'Alpha' }, { now: FIXED_NOW + 22 });
  const slugBase = structuredClone(state);
  const slugLocal = structuredClone(state);
  required(slugLocal.data.docs.find(x => x.id === d2.id)).slug = 'alpha';
  mergePeer(state, slugBase, slugLocal);
  assert.equal(slugBase.data.docs.find(x => x.id === d1.id)?.slug, 'alpha');
  assert.equal(slugBase.data.docs.find(x => x.id === d2.id)?.slug, 'alpha-2');

  const pRescueSrc = createProject(state.data, { name: 'Rescue Src', key: 'RSC' }, { now: FIXED_NOW + 25 });
  const dMoved = createDoc(state.data, { project: pRescueSrc.id, title: 'Alpha' }, { now: FIXED_NOW + 26 });
  const rescueBase = structuredClone(state);
  const rescuePeer = structuredClone(state);
  required(rescuePeer.data.docs.find(x => x.id === dMoved.id)).project = p.id;
  deleteProject(rescuePeer.data, pRescueSrc.id);
  mergePeer(state, rescueBase, rescuePeer);
  assert.equal(rescueBase.data.docs.find(x => x.id === d1.id)?.slug, 'alpha');
  assert.equal(rescueBase.data.docs.find(x => x.id === dMoved.id)?.slug, 'alpha-3');

  // Browser PR mention sync does not clobber GitHub metadata received concurrently on server.
  const prBase = createDefaultState(FIXED_NOW);
  const prTask = createTask(prBase.data, { title: 'PR sync race' }, { now: FIXED_NOW });
  const prServer = structuredClone(prBase);
  const prClient = structuredClone(prBase);
  const repo = 'fitchmultz/gr8r-studio';
  addComment(prClient.data, prTask.id, `https://github.com/${repo}/pull/7`, { now: FIXED_NOW + 1 });
  syncGitHubPullRequests(
    prServer.data,
    [
      { repo, number: 7, title: `Ship the fix (${prTask.key})`, state: 'open', updatedAt: FIXED_NOW + 2 },
      { repo, number: 8, title: `Follow-up (${prTask.key})`, state: 'open', updatedAt: FIXED_NOW + 2 },
    ],
    { now: FIXED_NOW + 2 },
  );
  mergePeer(prBase, prServer, prClient, { now: FIXED_NOW + 3 });
  const mergedPrTask = required(prServer.data.tasks.find(t => t.id === prTask.id));
  const prs = required(mergedPrTask.prs);
  assert.equal(prs.length, 2);
  assert.equal(required(prs[0]).source, 'mention');
  assert.equal(required(prs[0]).closing, true);
  assert.equal(required(prs[0]).title, `Ship the fix (${prTask.key})`);
  assert.equal(required(prs[1]).title, `Follow-up (${prTask.key})`);

  // Offline todo/review patches scrub claims and preserve lastAgent.
  const todoClaimed = createTask(state.data, { project: p.id, title: 'Offline todo' }, { now: FIXED_NOW + 30 });
  claimTask(state.data, todoClaimed, { agent: 'pi:worker-9', now: FIXED_NOW + 31 });
  applyWorkspacePatch(state, { tasks: { updated: { [todoClaimed.id]: { fields: { set: { status: 'todo' } } } } } });
  assert.equal(todoClaimed.claimedBy, null);
  assert.equal(isTaskReady(state.data, todoClaimed), true);

  const reviewClaimed = createTask(state.data, { project: p.id, title: 'Offline review' }, { now: FIXED_NOW + 32 });
  claimTask(state.data, reviewClaimed, { agent: 'pi:one', sessionId: 'run-1', now: FIXED_NOW + 33 });
  applyWorkspacePatch(
    state,
    { tasks: { updated: { [reviewClaimed.id]: { fields: { set: { status: 'review', claimedBy: null } } } } } },
    { now: FIXED_NOW + 34 },
  );
  assert.equal(reviewClaimed.claimedBy, null);
  assert.equal(reviewClaimed.claimedSessionId, null);
  assert.equal(reviewClaimed.lastAgent, 'pi:one');
});
