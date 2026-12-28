import { test } from 'node:test';
import assert from 'node:assert/strict';
import { required } from './json-helpers.js';
import { DEFAULT_TIME_ZONE, iso, timeZoneId, todayDate } from '../../src/core/dates.js';
import { htmlToMarkdown, markdownToHtml, normalizeDescriptionMarkdown, stripHtml } from '../../src/core/markdown.js';
import {
  DEFAULT_CLAIM_TTL_MS,
  DomainError,
  addComment,
  addSubtask,
  applyTaskPatch,
  applyWorkspacePatch,
  attachFileRecord,
  childrenOfTask,
  claimNextReadyTask,
  claimTask,
  commentsOfTask,
  createDefaultState,
  createDoc,
  createLabel,
  createProject,
  createTask,
  deleteDoc,
  deleteLabel,
  deleteProject,
  deleteTasks,
  deleteWorkspaceFile,
  diffWorkspacePatch,
  docsOfProject,
  duplicateProject,
  duplicateTask,
  ensureLabels,
  ensureTeams,
  extractPullRequestTaskRefs,
  fileTypeFromName,
  formatDocForApi,
  formatProjectForApi,
  formatTaskForApi,
  taskFormatter,
  isClaimActive,
  isTaskBlocked,
  isTaskOverdue,
  isTaskReady,
  markAllNotifsRead,
  mentionsWorkspaceOwner,
  projectProgress,
  promoteSubtask,
  queryInbox,
  queryTasks,
  releaseTask,
  removeMember,
  removeSubtask,
  resolveLabel,
  searchWorkspace,
  setNotifRead,
  sortProjects,
  syncGitHubPullRequests,
  updateComment,
  updateDoc,
  updateLabel,
  updateProject,
  updateSubtask,
} from '../../src/core/domain.js';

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

await test('Boise changes calendar day at midnight Mountain time in winter and summer', () => {
  for (const [midnight, due] of /** @type {const} */ ([
    ['2026-01-02T07:00Z', '2026-01-01'],
    ['2026-07-02T06:00Z', '2026-07-01'],
  ])) {
    const state = createDefaultState(FIXED_NOW);
    const tz = 'America/Boise';
    state.prefs.tz = tz;
    const now = Date.parse(midnight);
    const p = createProject(state.data, { name: 'Boise' }, { now: now - 1, tz });
    assert.equal(p.start, due);
    const t = createTask(state.data, { title: 'Due today', project: p.id, due }, { now: now - 1 });
    assert.deepEqual(queryTasks(state.data, { project: p.id, due: 'today' }, { now: now - 1, tz }), [t]);
    assert.equal(formatProjectForApi(state, p, now - 1).overdueCount, 0);
    assert.deepEqual(queryTasks(state.data, { project: p.id, due: 'overdue' }, { now, tz }), [t]);
    assert.equal(formatProjectForApi(state, p, now).overdueCount, 1);
    assert.equal(t.due, due);
  }
});

await test('saved regions outside the presets keep their calendar day and identifier', () => {
  const now = Date.parse('2026-01-02T07:30Z');
  assert.equal(timeZoneId('America/Denver'), 'America/Denver');
  assert.equal(iso(todayDate(now, 'America/Denver')), '2026-01-02');
  assert.equal(timeZoneId('Invalid/Region'), DEFAULT_TIME_ZONE);
  assert.equal(iso(todayDate(now, 'Invalid/Region')), '2026-01-01');
  assert.equal(timeZoneId('US/Mountain'), 'US/Mountain');
});

await test('legacy time zone labels still select their region', () => {
  assert.equal(timeZoneId('Eastern Time'), 'America/New_York');
  assert.equal(iso(todayDate(Date.parse('2026-01-02T05:30Z'), 'Eastern Time')), '2026-01-02');
  assert.equal(timeZoneId('(GMT-07:00) Pacific Time'), 'America/Los_Angeles');
  assert.equal(timeZoneId('(GMT-08:00) Pacific Time'), 'America/Los_Angeles');
  assert.equal(timeZoneId('(GMT+01:00) Berlin'), 'Europe/Berlin');
});

await test('shared domain and markdown modules run in Node without browser globals', () => {
  assert.equal('document' in globalThis, false);
  const st = createDefaultState(FIXED_NOW);
  assert.equal(required(st.data.projects[0]).key, 'GS');
  assert.equal(st.data.tasks.length, 5);
});

await test('markdown <-> drawer HTML round-trips losslessly and escapes raw HTML', () => {
  const pidHtml =
    '<h4>Goal</h4><p>Surface native <b>UsageDoc</b> token and cost accounting inside personal <b>Agent</b> chats—matching <code>/review</code>.</p>' +
    '<h4>Files</h4><ul><li><code>src/chat.ts</code> and <a href="https://example.com/docs">docs</a></li><li><i>Fast</i> path</li></ul>' +
    '<ol><li>First</li><li>Second</li></ol><pre><code>const x = a &lt; b &amp;&amp; c &gt; d;</code></pre>';

  const md = htmlToMarkdown(pidHtml);
  assert.match(md, /^#### Goal/m);
  assert.match(md, /\*\*UsageDoc\*\*/);
  assert.match(md, /`\/review`/);
  assert.match(md, /\[docs\]\(https:\/\/example\.com\/docs\)/);
  assert.match(md, /1\. First\n2\. Second/);
  assert.match(md, /```\nconst x = a < b && c > d;\n```/);
  assert.equal(markdownToHtml(md), pidHtml);

  const escaped = markdownToHtml('Check <script>alert(1)</script> & `<b>literal</b>`');
  assert.equal(escaped, '<p>Check &lt;script&gt;alert(1)&lt;/script&gt; &amp; <code>&lt;b&gt;literal&lt;/b&gt;</code></p>');
  assert.equal(stripHtml(pidHtml).includes('Surface native UsageDoc'), true);

  const bareMd =
    'See https://example.com/spec?a=1&b=2. Also (https://en.wikipedia.org/wiki/Foo_(bar)) and `https://code.invalid`! Keep [https://label.example](https://target.example).';
  const bareHtml = markdownToHtml(bareMd);
  assert.equal(
    bareHtml,
    '<p>See <a href="https://example.com/spec?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">https://example.com/spec?a=1&amp;b=2</a>. ' +
      'Also (<a href="https://en.wikipedia.org/wiki/Foo_(bar)" target="_blank" rel="noopener noreferrer">https://en.wikipedia.org/wiki/Foo_(bar)</a>) ' +
      'and <code>https://code.invalid</code>! Keep <a href="https://target.example">https://label.example</a>.</p>',
  );
  assert.equal(htmlToMarkdown(bareHtml), bareMd);

  const nonBoundary = markdownToHtml('foohttps://example.com');
  assert.equal(nonBoundary, '<p>foohttps://example.com</p>');
});

await test('nested inline code round-trips through drawer HTML', async t => {
  /** @type {[string,string][]} */
  const examples = [
    ['bold', '**`foo`**'],
    ['italic', '*bar `baz`*'],
    ['link', '[`code`](https://example.com)'],
    ['bold and italic', '**bold *italic `foo`* text**'],
    ['literal Unicode characters', '\uFDD0 **\uFDD00\uFDD1 `foo`** `\uFDD0`'],
    ['literal HTML entities', '**&lt; `<tag> &lt;`**'],
  ];
  for (const [name, md] of examples) {
    await t.test(name, () => assert.equal(htmlToMarkdown(markdownToHtml(md)), md));
  }
});

await test('drawer HTML preserves inline code across repeated nested emphasis tags', () => {
  const html = '<p><strong>Outer <em>italic <b><a href="https://example.com"><code>foo</code></a></b> text</em> end</strong></p>';
  assert.equal(htmlToMarkdown(html), '**Outer *italic **[`foo`](https://example.com)** text* end**');
});

await test('GFM tables, headings, lists, quotes, and code render and survive drawer HTML conversion', () => {
  const headings = ['# One', '## Two', '### Three', '#### Four', '##### Five', '###### Six'];
  const table = [
    '| Left | Center | Right | Plain |',
    '| :--- | :---: | ---: | --- |',
    '| **Bold** | `a|b` | a\\|b | [spec](https://example.org/a_(b)) |',
    '| A | `a\\|b` | B | C |',
  ].join('\n');
  const list = ['3. Parent', '  Continuation', '  - Nested', '    1. Deep', '  ```ts', '  const x = `<b>`;', '  ```', '4. Next'].join('\n');
  const quote = ['> Quote', '>', '> > A nested quote', '>', '> - [x] Shipped', '> - [ ] Pending'].join('\n');
  const md = [...headings, table, list, quote, '---', '***', '~~~C++ extra info\n<span>\n~~~', '``code with `backticks` ``'].join('\n\n');
  const html = markdownToHtml(md);
  assert.ok(html.startsWith('<h1>One</h1><h2>Two</h2><h3>Three</h3><h4>Four</h4><h5>Five</h5><h6>Six</h6>'));
  assert.ok(
    html.includes(
      '<table><thead><tr><th style="text-align:left">Left</th><th style="text-align:center">Center</th><th style="text-align:right">Right</th><th>Plain</th></tr></thead>' +
        '<tbody><tr><td style="text-align:left"><b>Bold</b></td><td style="text-align:center"><code>a|b</code></td><td style="text-align:right">a|b</td>' +
        '<td><a href="https://example.org/a_(b)">spec</a></td></tr><tr><td style="text-align:left">A</td><td style="text-align:center"><code>a|b</code></td>' +
        '<td style="text-align:right">B</td><td>C</td></tr></tbody></table>',
    ),
  );
  assert.ok(
    html.includes(
      '<ol start="3"><li>Parent<br>Continuation<ul><li>Nested<ol><li>Deep</li></ol></li></ul>' +
        '<pre data-lang="ts"><code class="language-ts">const x = `&lt;b&gt;`;</code></pre></li><li>Next</li></ol>',
    ),
  );
  assert.ok(
    html.includes(
      '<blockquote><p>Quote</p><blockquote><p>A nested quote</p></blockquote><ul>' +
        '<li class="task-li"><input type="checkbox" disabled checked> Shipped</li>' +
        '<li class="task-li"><input type="checkbox" disabled> Pending</li></ul></blockquote><hr><hr>',
    ),
  );
  assert.ok(html.endsWith('<pre data-lang="c++"><code class="language-c++">&lt;span&gt;</code></pre><p><code>code with `backticks` </code></p>'));
  const restored = htmlToMarkdown(html);
  assert.ok(restored.startsWith(headings.join('\n\n')));
  assert.match(restored, /```c\+\+\n<span>\n```/);
  assert.match(restored, /^3\. Parent[\s\S]+^4\. Next$/m);
  assert.equal(markdownToHtml(restored), html);
  assert.equal(markdownToHtml('```ts"onload="bad\n<x>\n```'), '<pre><code>&lt;x&gt;</code></pre>');
  assert.equal(markdownToHtml('[unsafe](javascript:alert(1))'), '<p>[unsafe](javascript:alert(1))</p>');
});

await test('tasks retain exact Markdown while displaying rich HTML, including after legacy client edits', () => {
  const state = createDefaultState(FIXED_NOW);
  const md = ' \r\n# Plan\r\n\r\n| A | B |\r\n| --- | --- |\r\n| 1 | `a|b` |\r\n\r\n~~~js\r\nconst a = 1;\r\n~~~\r\n';
  const task = createTask(state.data, { title: 'Preserve the source', description: md }, { now: FIXED_NOW });
  assert.equal(task.descMd, md);
  assert.match(required(task.desc), /<h1>Plan<\/h1><table>/);
  assert.equal(formatTaskForApi(state.data, task).description, md);
  assert.equal(formatTaskForApi(state.data, task).descMarkdown, md);

  applyTaskPatch(state.data, task, { appendDesc: '> Next step' }, { now: FIXED_NOW + 1 });
  assert.equal(task.descMd, `${md}\n> Next step`);
  assert.match(required(task.desc), /<blockquote><p>Next step<\/p><\/blockquote>$/);
  assert.equal(normalizeDescriptionMarkdown('<h2>Legacy</h2><p>More</p>'), '## Legacy\n\nMore');
  const startsWithHtml = '<p>This is literal Markdown.</p>\n\n```html\n<p>Example</p>\n```';
  assert.equal(normalizeDescriptionMarkdown(startsWithHtml), startsWithHtml);

  const legacy = { ...task, desc: '<h5>Old drawer</h5><p><b>Old text</b></p>' };
  delete legacy.descMd;
  assert.equal(formatTaskForApi(state.data, legacy).description, '##### Old drawer\n\n**Old text**');

  const legacyEdit = structuredClone(state);
  required(legacyEdit.data.tasks.find(t => t.id === task.id)).desc = '<h3>Changed in the drawer</h3><pre data-lang="ts"><code>a &lt; b</code></pre>';
  const legacyApplied = applyWorkspacePatch(state, diffWorkspacePatch(state, legacyEdit), { now: FIXED_NOW + 2 });
  assert.equal(legacyApplied.rekeyed, false);
  assert.equal(legacyApplied.reconciled, true);
  assert.equal(task.descMd, '### Changed in the drawer\n\n```ts\na < b\n```');
  assert.equal(task.desc, '<h3>Changed in the drawer</h3><pre data-lang="ts"><code class="language-ts">a &lt; b</code></pre>');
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

await test('a claim in a task patch checks the destination project and the requested archive state', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const source = createProject(data, { key: 'AA', name: 'Alpha' });
  const target = createProject(data, { key: 'BB', name: 'Beta' });
  const task = createTask(data, { project: source.id, title: 'First' });
  updateProject(data, target, { archived: true });
  const claim = { project: target.id, claimedBy: 'pi:worker' };
  assert.throws(() => applyTaskPatch(data, task, claim), { status: 409, message: /project BB is archived/ });
  assert.throws(() => applyTaskPatch(data, task, { ...claim, archived: true }), { status: 409, message: /archived task .*project BB is also archived/ });
  assert.equal(task.project, source.id);
  assert.ok((task.claimedBy ?? '') === '');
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

await test('syncGitHubPullRequests handles draft/ready/merge, stacked (1/n) PRs, Refs vs Closes, prose safety, and idempotency', () => {
  const state = createDefaultState(FIXED_NOW);
  const pid = createProject(state.data, { name: 'Pi Durable', key: 'PID', status: 'active' }, { now: FIXED_NOW });
  const t1 = createTask(state.data, { project: pid.id, title: 'Slice 1', status: 'backlog' }, { now: FIXED_NOW });
  const t2 = createTask(state.data, { project: pid.id, title: 'Slice 2 (untouched)', status: 'todo' }, { now: FIXED_NOW });
  const t3 = createTask(state.data, { project: pid.id, title: 'Slice 3 (referenced)', status: 'backlog' }, { now: FIXED_NOW });

  // 1. Draft PR on branch feat/pid-201-part1 moves backlog -> progress; prose/code mentions of PID-202 are ignored; Refs PID-203 links non-closing.
  const r1 = syncGitHubPullRequests(
    state.data,
    [
      {
        repo: 'fitchmultz/pi-durable',
        number: 101,
        title: 'Ledger schema (1/2)',
        headRef: 'feat/pid-201-ledger',
        body: 'Avoids colliding with PID-202.\n```\nCloses PID-202\n```\nRefs PID-203',
        state: 'OPEN',
        draft: true,
        updatedAt: '2026-11-15T01:00:00Z',
      },
    ],
    { now: FIXED_NOW + 100 },
  );
  assert.equal(r1.changed, true);
  assert.equal(t1.status, 'progress');
  assert.equal(t2.status, 'todo');
  assert.equal(t2.prs.length, 0);
  assert.equal(t3.status, 'progress');
  assert.equal(required(t3.prs[0]).closing, false);

  // Repeated identical sync is a strict no-op.
  const noop = syncGitHubPullRequests(
    state.data,
    [
      {
        repo: 'fitchmultz/pi-durable',
        number: 101,
        title: 'Ledger schema (1/2)',
        headRef: 'feat/pid-201-ledger',
        body: 'Avoids colliding with PID-202.\n```\nCloses PID-202\n```\nRefs PID-203',
        state: 'open',
        draft: true,
        updatedAt: '2026-11-15T01:00:00Z',
      },
    ],
    { now: FIXED_NOW + 200 },
  );
  assert.equal(noop.changed, false);

  // 2. Marking PR #101 ready moves PID-201 to review; stale older event is ignored.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 101,
      title: 'Ledger schema (1/2)',
      headRef: 'feat/pid-201-ledger',
      body: 'Refs PID-203',
      state: 'open',
      draft: false,
      updatedAt: '2026-11-15T01:05:00Z',
    },
    { now: FIXED_NOW + 300 },
  );
  assert.equal(t1.status, 'review');

  const stale = syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 101,
      title: 'Ledger schema (1/2)',
      headRef: 'feat/pid-201-ledger',
      body: 'Refs PID-203',
      state: 'open',
      draft: true,
      updatedAt: '2026-11-15T01:01:00Z',
    },
    { now: FIXED_NOW + 350 },
  );
  assert.equal(stale.changed, false);
  assert.equal(required(t1.prs[0]).draft, false);

  // 3. Merging part (1/2) alone keeps PID-201 in review (incomplete stack) and keeps Refs-only PID-203 open.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 101,
      title: 'Ledger schema (1/2)',
      headRef: 'feat/pid-201-ledger',
      body: 'Refs PID-203',
      state: 'MERGED',
      merged: true,
      updatedAt: '2026-11-15T01:10:00Z',
    },
    { now: FIXED_NOW + 400 },
  );
  assert.equal(t1.status, 'review');
  assert.equal(t3.status, 'progress');

  // 4. Merging part (2/2) completes the stack and marks PID-201 done; duplicating PID-201 does not copy PR links.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 102,
      title: 'Ledger UI (2/2) (PID-201)',
      headRef: 'feat/ledger-ui',
      body: '',
      state: 'merged',
      merged: true,
      updatedAt: '2026-11-15T01:15:00Z',
    },
    { now: FIXED_NOW + 500 },
  );
  assert.equal(t1.status, 'done');
  assert.equal(t1.prs.length, 2);
  assert.equal(searchWorkspace(state.data, 'pi-durable#102').tasks[0]?.id, t1.id);

  const dup = duplicateTask(state.data, t1.id, { now: FIXED_NOW + 600 });
  assert.deepEqual(dup.prs, []);

  // 5. Prior non-stacked merged PR does not prematurely complete a later follow-up (1/2) stack;
  //    and completing a recurring task via PR merge spawns the next occurrence with prs: [].
  const tRecur = createTask(state.data, { project: pid.id, title: 'Weekly audit', status: 'todo', recur: 'Weekly', due: '2026-11-18' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 201,
      title: `Initial audit (${tRecur.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T01:20:00Z',
    },
    { now: FIXED_NOW + 700 },
  );
  assert.equal(tRecur.status, 'done');
  const nextOcc = state.data.tasks.find(x => x.id !== tRecur.id && x.title === 'Weekly audit');
  assert.ok(nextOcc);
  assert.deepEqual(nextOcc.prs, []);

  // Follow-up stacked PR (1/2) created after completion reopens tRecur -> review, and merging (1/2) alone keeps it in review.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 202,
      title: `Audit follow-up (1/2) (${tRecur.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T02:00:00Z',
      updatedAt: '2026-11-15T02:00:00Z',
    },
    { now: FIXED_NOW + 800 },
  );
  assert.equal(tRecur.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 202,
      title: `Audit follow-up (1/2) (${tRecur.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T02:00:00Z',
      updatedAt: '2026-11-15T02:10:00Z',
    },
    { now: FIXED_NOW + 900 },
  );
  assert.equal(tRecur.status, 'review');

  // 6. Prior completed (1/2)+(2/2) stack whose (2/2) later gets a comment/label updatedAt bump (and CLI flag-shape
  //    new (1/2) without createdAt) still keeps a new follow-up (1/2) incomplete until its own (2/2) merges.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 203,
      title: `Audit follow-up (2/2) (${tRecur.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T02:05:00Z',
      updatedAt: '2026-11-15T02:20:00Z',
    },
    { now: FIXED_NOW + 1000 },
  );
  assert.equal(tRecur.status, 'done');

  // Open new stack C (1/2), then bump old #203 (2/2) updatedAt via post-merge comment/label, then merge C (1/2).
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 210,
      title: `Second stack (1/2) (${tRecur.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T03:00:00Z',
      updatedAt: '2026-11-15T03:00:00Z',
    },
    { now: FIXED_NOW + 1100 },
  );
  assert.equal(tRecur.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 203,
      title: `Audit follow-up (2/2) (${tRecur.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T02:05:00Z',
      updatedAt: '2026-11-15T03:05:00Z',
    },
    { now: FIXED_NOW + 1200 },
  );
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 210,
      title: `Second stack (1/2) (${tRecur.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T03:00:00Z',
      updatedAt: '2026-11-15T03:10:00Z',
    },
    { now: FIXED_NOW + 1300 },
  );
  assert.equal(tRecur.status, 'review');

  // Also verify timestamp-less CLI shape on a reopened task with a pre-existing merged (2/2).
  applyTaskPatch(state.data, t1.id, { status: 'review' }, { now: FIXED_NOW + 1400 });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 150,
      title: `CLI flag stack (1/2) (${t1.key})`,
      state: 'merged',
      merged: true,
    },
    { now: FIXED_NOW + 1400 },
  );
  assert.equal(t1.status, 'review');

  // Backfilling a prior cycle's (2/2) without timestamps after a new follow-up (1/2) is already open
  // does not synthesize a fake mergedAt that prematurely completes the follow-up (1/2) on merge.
  const tBackfill = createTask(state.data, { project: pid.id, title: 'Backfill order guard', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 303,
      title: `Follow-up (1/2) (${tBackfill.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T03:00:00Z',
      updatedAt: '2026-11-15T03:00:00Z',
    },
    { now: Date.parse('2026-11-15T12:00:00Z') },
  );
  assert.equal(tBackfill.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 302,
      title: `Prior cycle (2/2) (${tBackfill.key})`,
      state: 'merged',
      merged: true,
    },
    { now: Date.parse('2026-11-15T12:00:20Z') },
  );
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 303,
      title: `Follow-up (1/2) (${tBackfill.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T03:00:00Z',
      updatedAt: '2026-11-15T03:10:00Z',
    },
    { now: Date.parse('2026-11-15T12:00:40Z') },
  );
  assert.equal(tBackfill.status, 'review');

  // 7. Stale webhook redelivery after a newer body edit unlinked KEY-123 does not re-link the PR or flip status.
  const tUnlink = createTask(state.data, { project: pid.id, title: 'Unlink redelivery guard', status: 'todo' }, { now: FIXED_NOW });
  const openWithKey = {
    repo: 'fitchmultz/pi-durable',
    number: 401,
    title: 'Refactor router',
    body: `Closes ${tUnlink.key}`,
    state: 'open',
    draft: false,
    updatedAt: '2026-11-15T01:00:00Z',
  };
  syncGitHubPullRequests(state.data, openWithKey, { now: FIXED_NOW + 2000 });
  assert.equal(tUnlink.status, 'review');
  assert.equal(tUnlink.prs.length, 1);

  syncGitHubPullRequests(state.data, { ...openWithKey, body: 'Removed accidental task ref', updatedAt: '2026-11-15T01:05:00Z' }, { now: FIXED_NOW + 2100 });
  assert.equal(tUnlink.prs.length, 0);
  assert.equal(tUnlink.status, 'progress');
  applyTaskPatch(state.data, tUnlink.id, { status: 'todo' }, { now: FIXED_NOW + 2200 });

  const staleRedelivery = syncGitHubPullRequests(state.data, openWithKey, { now: FIXED_NOW + 2300 });
  assert.equal(staleRedelivery.changed, false);
  assert.equal(tUnlink.prs.length, 0);
  assert.equal(tUnlink.status, 'todo');

  // 8. Re-syncing a timestamp-less prior (2/2) with a late updatedAt does not turn it into a new stack's completion;
  //    and syncing same-stack #4 (2/2) merged without timestamps before #3 (1/2) merges still completes the stack.
  const tLate = createTask(state.data, { project: pid.id, title: 'Late updatedAt guard', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    { repo: 'fitchmultz/pi-durable', number: 2, title: `Prior (2/2) (${tLate.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-14T10:00:00Z') },
  );
  assert.equal(tLate.status, 'done');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 3,
      title: `Follow-up (1/2) (${tLate.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T01:00:00Z',
    },
    { now: Date.parse('2026-11-15T01:00:00Z') },
  );
  assert.equal(tLate.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 2,
      title: `Prior (2/2) (${tLate.key})`,
      state: 'merged',
      merged: true,
      updatedAt: '2026-11-15T02:00:00Z',
    },
    { now: Date.parse('2026-11-15T02:00:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 3,
      title: `Follow-up (1/2) (${tLate.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T02:30:00Z',
    },
    { now: Date.parse('2026-11-15T02:30:00Z') },
  );
  assert.equal(tLate.status, 'review');
  // Backfilling the prior PR's historical mergedAt (< follow-up createdAt) after the follow-up (1/2) merged stays review.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 2,
      title: `Prior (2/2) (${tLate.key})`,
      state: 'merged',
      merged: true,
      mergedAt: '2026-11-14T10:00:00Z',
      updatedAt: '2026-11-15T03:00:00Z',
    },
    { now: Date.parse('2026-11-15T03:00:00Z') },
  );
  assert.equal(tLate.status, 'review');

  // Out-of-order same-cycle #6 (2/2) synced merged without timestamps while #5 (1/2) is open completes when #5 merges.
  const tOutOrder = createTask(state.data, { project: pid.id, title: 'Out-of-order (2/2) first', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 5,
      title: `Stack part A (1/2) (${tOutOrder.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T01:00:00Z',
    },
    { now: Date.parse('2026-11-15T01:00:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    { repo: 'fitchmultz/pi-durable', number: 6, title: `Stack part B (2/2) (${tOutOrder.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T02:00:00Z') },
  );
  assert.equal(tOutOrder.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'fitchmultz/pi-durable',
      number: 5,
      title: `Stack part A (1/2) (${tOutOrder.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T03:00:00Z',
    },
    { now: Date.parse('2026-11-15T03:00:00Z') },
  );
  assert.equal(tOutOrder.status, 'done');

  // Current-cycle cross-repo (2/2) first synced without timestamps and later re-synced with real mergedAt >= (1/2) createdAt completes the stack.
  const tCross = createTask(state.data, { project: pid.id, title: 'Cross-repo mergedAt backfill', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/front',
      number: 10,
      title: `Feature UI (1/2) (${tCross.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T01:00:00Z',
    },
    { now: Date.parse('2026-11-15T01:00:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/back', number: 20, title: `Feature API (2/2) (${tCross.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T02:00:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/front',
      number: 10,
      title: `Feature UI (1/2) (${tCross.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T03:00:00Z',
    },
    { now: Date.parse('2026-11-15T03:00:00Z') },
  );
  assert.equal(tCross.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/back',
      number: 20,
      title: `Feature API (2/2) (${tCross.key})`,
      state: 'merged',
      merged: true,
      mergedAt: '2026-11-15T02:30:00Z',
      updatedAt: '2026-11-15T04:00:00Z',
    },
    { now: Date.parse('2026-11-15T04:00:00Z') },
  );
  assert.equal(tCross.status, 'done');

  // Cross-repo stack whose (1/2) was synced merged without timestamps at 03:00 completes when (2/2) syncs at 03:05 with mergedAt 02:30.
  const tCrossCli = createTask(state.data, { project: pid.id, title: 'Cross-repo timestamp-less partial', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/front', number: 30, title: `Feature UI (1/2) (${tCrossCli.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T03:00:00Z') },
  );
  assert.equal(tCrossCli.status, 'progress');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/back',
      number: 40,
      title: `Feature API (2/2) (${tCrossCli.key})`,
      state: 'merged',
      merged: true,
      mergedAt: '2026-11-15T02:30:00Z',
      updatedAt: '2026-11-15T02:31:00Z',
    },
    { now: Date.parse('2026-11-15T03:05:00Z') },
  );
  assert.equal(tCrossCli.status, 'done');

  // Cross-repo stack whose (1/2) opens without timestamps, (2/2) merges while (1/2) is open, then (1/2) merges without timestamps reaches done.
  const tCrossOpenCli = createTask(state.data, { project: pid.id, title: 'Cross-repo open CLI partial', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/front', number: 50, title: `Feature UI (1/2) (${tCrossOpenCli.key})`, state: 'open', draft: false },
    { now: Date.parse('2026-11-15T03:10:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/back', number: 60, title: `Feature API (2/2) (${tCrossOpenCli.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T03:15:00Z') },
  );
  assert.equal(tCrossOpenCli.status, 'review');
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/front', number: 50, title: `Feature UI (1/2) (${tCrossOpenCli.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T03:20:00Z') },
  );
  assert.equal(tCrossOpenCli.status, 'done');

  // Timestamp-less cross-repo backfill of a prior (2/2) after a timestamped follow-up (1/2) merged stays review until a real mergedAt >= createdAt arrives.
  const tCrossBackfill = createTask(state.data, { project: pid.id, title: 'Cross-repo timestamp-less backfill guard', status: 'todo' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/front',
      number: 70,
      title: `Follow-up UI (1/2) (${tCrossBackfill.key})`,
      state: 'open',
      draft: false,
      createdAt: '2026-11-15T01:00:00Z',
      updatedAt: '2026-11-15T01:00:00Z',
    },
    { now: Date.parse('2026-11-15T01:00:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/front',
      number: 70,
      title: `Follow-up UI (1/2) (${tCrossBackfill.key})`,
      state: 'merged',
      merged: true,
      createdAt: '2026-11-15T01:00:00Z',
      mergedAt: '2026-11-15T02:00:00Z',
      updatedAt: '2026-11-15T02:00:00Z',
    },
    { now: Date.parse('2026-11-15T02:00:00Z') },
  );
  assert.equal(tCrossBackfill.status, 'review');
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/back', number: 5, title: `Prior cycle (2/2) (${tCrossBackfill.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T03:00:00Z') },
  );
  assert.equal(tCrossBackfill.status, 'review');

  // Timestamp-less cross-repo (1/2) opened and merged on 11-15 stays review when a prior-cycle (2/2) with 11-14 mergedAt is linked afterward.
  const tCrossPrior = createTask(
    state.data,
    { project: pid.id, title: 'Cross-repo prior mergedAt guard', status: 'todo', recur: 'Weekly', due: '2026-11-18' },
    { now: FIXED_NOW },
  );
  const tasksBefore = state.data.tasks.length;
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/front', number: 80, title: `Feature UI (1/2) (${tCrossPrior.key})`, state: 'open', draft: false },
    { now: Date.parse('2026-11-15T03:00:00Z') },
  );
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/front', number: 80, title: `Feature UI (1/2) (${tCrossPrior.key})`, state: 'merged', merged: true },
    { now: Date.parse('2026-11-15T03:05:00Z') },
  );
  assert.equal(tCrossPrior.status, 'review');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/back',
      number: 8,
      title: `Prior cycle (2/2) (${tCrossPrior.key})`,
      state: 'merged',
      merged: true,
      mergedAt: '2026-11-14T10:00:00Z',
      updatedAt: '2026-11-15T03:10:00Z',
    },
    { now: Date.parse('2026-11-15T03:15:00Z') },
  );
  assert.equal(tCrossPrior.status, 'review');
  assert.equal(state.data.tasks.length, tasksBefore);
});

await test('canceled status excludes tasks from open/overdue counts and progress denominator without counting as done', () => {
  const state = createDefaultState(FIXED_NOW);
  const p = createProject(state.data, { name: 'Cancelation Semantics', key: 'CAN' }, { now: FIXED_NOW });
  const tDone = createTask(state.data, { project: p.id, title: 'Shipped slice', status: 'done' }, { now: FIXED_NOW });
  const tTodo = createTask(state.data, { project: p.id, title: 'Superseded slice', status: 'progress', due: '2026-11-10' }, { now: FIXED_NOW });

  assert.equal(isTaskOverdue(tTodo, FIXED_NOW), true);
  assert.equal(projectProgress(state.data, p.id), 50);

  // Cancel via British spelling alias as well to prevent agent spelling errors.
  applyTaskPatch(state.data, tTodo, { status: 'cancelled' }, { now: FIXED_NOW + 100 });
  assert.equal(tTodo.status, 'canceled');
  assert.equal(tTodo.canceledAt, FIXED_NOW + 100);
  assert.equal(tTodo.prevStatus, 'progress');
  assert.equal(isTaskOverdue(tTodo, FIXED_NOW + 100), false);

  // Canceled tasks are not open, not overdue, and excluded from progress denominator.
  const apiProj = formatProjectForApi(state, p, FIXED_NOW + 100);
  assert.equal(apiProj.taskCount, 2);
  assert.equal(apiProj.doneCount, 1);
  assert.equal(apiProj.canceledCount, 1);
  assert.equal(apiProj.openCount, 0);
  assert.equal(apiProj.overdueCount, 0);
  assert.equal(apiProj.progress, 100);

  assert.deepEqual(
    queryTasks(state.data, { project: p.id, status: 'open' }, { now: FIXED_NOW + 100 }).map(t => t.key),
    [],
  );
  assert.deepEqual(
    queryTasks(state.data, { project: p.id, status: 'canceled' }, { now: FIXED_NOW + 100 }).map(t => t.key),
    [tTodo.key],
  );
  assert.deepEqual(
    queryTasks(state.data, { project: p.id, status: 'done' }, { now: FIXED_NOW + 100 }).map(t => t.key),
    [tDone.key],
  );

  // Reopening clears canceledAt.
  applyTaskPatch(state.data, tTodo, { status: 'todo' }, { now: FIXED_NOW + 200 });
  assert.equal(tTodo.canceledAt, null);
  assert.equal(projectProgress(state.data, p.id), 50);

  // Timestamp-less or updatedAt-only merge syncs do not overwrite an explicit cancellation;
  // only an explicit mergedAt after canceledAt completes the task.
  syncGitHubPullRequests(state.data, { repo: 'acme/app', number: 12, title: `feat: attempt (${tTodo.key})`, state: 'open' }, { now: FIXED_NOW + 1000 });
  applyTaskPatch(state.data, tTodo, { status: 'canceled' }, { now: FIXED_NOW + 2000 });
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/app', number: 12, title: `feat: attempt (${tTodo.key})`, state: 'merged', merged: true },
    { now: FIXED_NOW + 3000 },
  );
  assert.equal(tTodo.status, 'canceled');
  assert.equal(tTodo.canceledAt, FIXED_NOW + 2000);

  // Resyncing PR #12 with an authoritative mergedAt older than canceledAt keeps the task canceled.
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 12,
      title: `feat: attempt (${tTodo.key})`,
      state: 'merged',
      merged: true,
      mergedAt: new Date(FIXED_NOW + 1500).toISOString(),
    },
    { now: FIXED_NOW + 3500 },
  );
  assert.equal(tTodo.status, 'canceled');
  assert.equal(tTodo.canceledAt, FIXED_NOW + 2000);

  // Resyncing PR #15 with an authoritative mergedAt after canceledAt completes the task even after an earlier timestamp-less merge.
  const tResync = createTask(state.data, { project: p.id, title: 'Resync slice', status: 'progress' }, { now: FIXED_NOW });
  syncGitHubPullRequests(state.data, { repo: 'acme/app', number: 15, title: `feat: resync (${tResync.key})`, state: 'open' }, { now: FIXED_NOW + 1000 });
  applyTaskPatch(state.data, tResync, { status: 'canceled' }, { now: FIXED_NOW + 2000 });
  syncGitHubPullRequests(
    state.data,
    { repo: 'acme/app', number: 15, title: `feat: resync (${tResync.key})`, state: 'merged', merged: true },
    { now: FIXED_NOW + 3000 },
  );
  assert.equal(tResync.status, 'canceled');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 15,
      title: `feat: resync (${tResync.key})`,
      state: 'merged',
      merged: true,
      mergedAt: new Date(FIXED_NOW + 2500).toISOString(),
    },
    { now: FIXED_NOW + 4000 },
  );
  assert.equal(tResync.status, 'done');
  assert.equal(tResync.prs.find(x => x.number === 15)?.mergedAt, FIXED_NOW + 2500);

  // Deliberately reopened tasks with a pre-existing merged link lacking mergedAtExact stay reopened on timestamped resync.
  const tReopened = createTask(
    state.data,
    { project: p.id, title: 'Reopened recurring slice', status: 'done', recur: 'Weekly', due: '2026-11-20' },
    { now: FIXED_NOW },
  );
  tReopened.prs = [
    {
      repo: 'acme/app',
      number: 16,
      title: `feat: legacy (${tReopened.key})`,
      url: 'https://github.com/acme/app/pull/16',
      headRef: 'feat/legacy',
      state: 'merged',
      draft: false,
      closing: true,
      updatedAt: FIXED_NOW + 500,
      linkedSeq: 1,
      mergedSeq: 1,
      mergedAt: FIXED_NOW + 500,
    },
  ];
  applyTaskPatch(state.data, tReopened, { status: 'todo' }, { now: FIXED_NOW + 1000 });
  const countBeforeResync = state.data.tasks.length;
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 16,
      title: `feat: legacy (${tReopened.key})`,
      state: 'merged',
      merged: true,
      mergedAt: new Date(FIXED_NOW + 500).toISOString(),
      updatedAt: new Date(FIXED_NOW + 6000).toISOString(),
    },
    { now: FIXED_NOW + 6000 },
  );
  assert.equal(tReopened.status, 'todo');
  assert.equal(state.data.tasks.length, countBeforeResync);

  // Two-PR canceled task: closing PR #80 merges after canceledAt while sibling PR #81 is still open;
  // once #81 closes unmerged, the deferred post-cancel merge completes the task deterministically.
  const tSibling = createTask(state.data, { project: p.id, title: 'Sibling PR slice', status: 'progress' }, { now: FIXED_NOW });
  syncGitHubPullRequests(
    state.data,
    [
      { repo: 'acme/app', number: 80, title: `feat: attempt A (${tSibling.key})`, state: 'open' },
      { repo: 'acme/app', number: 81, title: `feat: attempt B (${tSibling.key})`, state: 'open' },
    ],
    { now: FIXED_NOW + 500 },
  );
  applyTaskPatch(state.data, tSibling, { status: 'canceled' }, { now: FIXED_NOW + 1000 });
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 80,
      title: `feat: attempt A (${tSibling.key})`,
      state: 'merged',
      merged: true,
      mergedAt: new Date(FIXED_NOW + 1800).toISOString(),
      updatedAt: new Date(FIXED_NOW + 2000).toISOString(),
    },
    { now: FIXED_NOW + 2000 },
  );
  assert.equal(tSibling.status, 'canceled');
  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 81,
      title: `feat: attempt B (${tSibling.key})`,
      state: 'closed',
      merged: false,
      updatedAt: new Date(FIXED_NOW + 3000).toISOString(),
    },
    { now: FIXED_NOW + 3000 },
  );
  assert.equal(tSibling.status, 'done');

  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 13,
      title: `feat: superseded (${tTodo.key})`,
      state: 'merged',
      merged: true,
      updatedAt: new Date(FIXED_NOW + 4000).toISOString(),
    },
    { now: FIXED_NOW + 4000 },
  );
  assert.equal(tTodo.status, 'canceled');

  syncGitHubPullRequests(
    state.data,
    {
      repo: 'acme/app',
      number: 14,
      title: `feat: replacement (${tTodo.key})`,
      state: 'merged',
      merged: true,
      mergedAt: new Date(FIXED_NOW + 5000).toISOString(),
    },
    { now: FIXED_NOW + 5000 },
  );
  assert.equal(tTodo.status, 'done');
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
  assert.deepEqual(required(state.views[`p:${p.id}`]).filters, []);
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
  assert.deepEqual(required(state.views[`p:${p.id}`]).filters, []);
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

await test('agent claims, --ready queue ordering, dependency unblocking, and claim cleanup enforce multi-agent invariants', () => {
  const state = createDefaultState(FIXED_NOW);
  const p = createProject(state.data, { name: 'Swarm Queue', key: 'SWM' }, { now: FIXED_NOW });
  const blocker = createTask(state.data, { project: p.id, title: 'Step 1: Schema', priority: 'medium', status: 'todo' }, { now: FIXED_NOW });
  const blocked = createTask(state.data, { project: p.id, title: 'Step 2: API', priority: 'urgent', status: 'todo', deps: [blocker.key] }, { now: FIXED_NOW });
  const urgentReady = createTask(state.data, { project: p.id, title: 'Hotfix', priority: 'high', status: 'todo' }, { now: FIXED_NOW });

  assert.equal(isTaskBlocked(state.data, blocked), true);
  assert.equal(isTaskReady(state.data, blocked), false);
  assert.equal(isTaskReady(state.data, blocker), true);

  // --ready orders urgent/high before medium and excludes blocked tasks.
  assert.deepEqual(
    queryTasks(state.data, { project: p.id, ready: true, status: 'open' }).map(t => t.key),
    [urgentReady.key, blocker.key],
  );

  // Claiming a blocked task without --force fails with 409.
  assert.throws(() => claimTask(state.data, blocked, { agent: 'pi:worker-1', now: FIXED_NOW + 10 }), DomainError);

  // claimNextReadyTask atomically claims the highest-priority ready slice.
  const firstClaimed = claimNextReadyTask(state.data, { project: p.id }, { agent: 'pi:worker-1', now: FIXED_NOW + 20 });
  assert.ok(firstClaimed);
  assert.equal(firstClaimed.key, urgentReady.key);
  assert.equal(firstClaimed.status, 'progress');
  assert.equal(firstClaimed.claimedBy, 'pi:worker-1');

  // Idempotent re-claim by the same agent succeeds; competing agent gets 409 unless --force.
  const actLenBeforeReclaim = state.data.activity.length;
  const reclaimedSame = claimTask(state.data, urgentReady, { agent: 'pi:worker-1', now: FIXED_NOW + 30 });
  assert.equal(reclaimedSame.claimedBy, 'pi:worker-1');
  assert.equal(reclaimedSame.claimedAt, FIXED_NOW + 20);
  assert.equal(reclaimedSame.updated, FIXED_NOW + 20);
  assert.equal(state.data.activity.length, actLenBeforeReclaim);
  assert.throws(() => claimTask(state.data, urgentReady, { agent: 'pi:worker-2', now: FIXED_NOW + 40 }), DomainError);
  assert.equal(claimTask(state.data, urgentReady, { agent: 'pi:worker-2', force: true, now: FIXED_NOW + 50 }).claimedBy, 'pi:worker-2');
  assert.equal(urgentReady.claimedAt, FIXED_NOW + 50);

  // Next worker gets blocker; third worker sees empty queue (null).
  const secondClaimed = claimNextReadyTask(state.data, { project: p.id }, { agent: 'pi:worker-3', now: FIXED_NOW + 60 });
  assert.ok(secondClaimed);
  assert.equal(secondClaimed.key, blocker.key);
  assert.equal(claimNextReadyTask(state.data, { project: p.id }, { agent: 'pi:worker-4', now: FIXED_NOW + 70 }), null);

  // Completing blocker clears its claim AND unblocks Step 2 in the ready queue.
  applyTaskPatch(state.data, blocker, { status: 'done' }, { agent: 'pi:worker-3', now: FIXED_NOW + 80 });
  assert.equal(blocker.claimedBy, null);
  assert.equal(isTaskReady(state.data, blocked), true);

  const cmt = addComment(state.data, blocked, 'Ready to start', { agent: 'pi:worker-4', now: FIXED_NOW + 90 });
  assert.equal(cmt.agent, 'pi:worker-4');

  // Explicit release returns task to todo and clears claim.
  releaseTask(state.data, urgentReady, { status: 'todo', agent: 'pi:worker-2', now: FIXED_NOW + 100 });
  assert.equal(urgentReady.claimedBy, null);
  assert.equal(urgentReady.status, 'todo');

  // Fractional drag-drop orders sort numerically in --ready, and concurrent todo patches scrub claims.
  const pOrder = createProject(state.data, { name: 'Order Tie-Break', key: 'ORD' }, { now: FIXED_NOW });
  const ordA = createTask(state.data, { project: pOrder.id, title: 'Ord 5', priority: 'medium', status: 'todo', order: 5 }, { now: FIXED_NOW });
  const midDrag = createTask(state.data, { project: pOrder.id, title: 'Ord 5.001', priority: 'medium', status: 'todo', order: 5.001 }, { now: FIXED_NOW });
  const lateInt = createTask(state.data, { project: pOrder.id, title: 'Ord 6', priority: 'medium', status: 'todo', order: 6 }, { now: FIXED_NOW });
  createTask(state.data, { project: pOrder.id, title: 'In review', priority: 'urgent', status: 'review' }, { now: FIXED_NOW });
  assert.deepEqual(
    queryTasks(state.data, { project: pOrder.id, ready: true, status: 'open' }).map(t => t.key),
    [ordA.key, midDrag.key, lateInt.key],
  );
  claimTask(state.data, midDrag, { agent: 'pi:worker-9', now: FIXED_NOW + 110 });
  applyWorkspacePatch(state, { tasks: { updated: { [midDrag.id]: { fields: { set: { status: 'todo' } } } } } });
  assert.equal(midDrag.claimedBy, null);
  assert.equal(isTaskReady(state.data, midDrag), true);

  const sub = addSubtask(state.data, ordA, 'Wire subtask attribution', { agent: 'pi:worker-9', now: FIXED_NOW + 120 });
  updateSubtask(state.data, ordA, sub.id, { assignee: 'me', due: '2026-12-01' }, { agent: 'pi:worker-9', now: FIXED_NOW + 121 });
  assert.equal(required(state.data.activity[0]).agent, 'pi:worker-9');
  assert.equal(required(state.data.activity[1]).agent, 'pi:worker-9');
});

await test('live inbox keeps blockers, mentions, and human or GitHub updates without routine agent noise', () => {
  const state = createDefaultState(FIXED_NOW);
  const p = createProject(state.data, { name: 'Inbox Flow', key: 'IBX' }, { now: FIXED_NOW });
  const t = createTask(state.data, { project: p.id, title: 'Rotate webhook secret', assignee: state.data.me }, { now: FIXED_NOW });

  // Owner's own interactive comments/edits (no agent, no --needs-owner) produce zero Inbox noise.
  addComment(state.data, t, 'Checking current secret store', { now: FIXED_NOW + 10 });
  applyTaskPatch(state.data, t, { status: 'progress' }, { now: FIXED_NOW + 20 });
  assert.equal(queryInbox(state.data).length, 0);

  // Code-fenced `@owner` does not trigger a false mention; real `@owner` does.
  assert.equal(mentionsWorkspaceOwner(state.data, 'Run `@owner` in shell'), false);
  assert.equal(mentionsWorkspaceOwner(state.data, 'Install @fitchmultz/pi-subagents, @earendil-works/pi-ai, or @mitch.tools/package'), false);
  assert.equal(mentionsWorkspaceOwner(state.data, 'Please confirm, @owner.'), true);
  createTask(state.data, { project: p.id, title: 'Code span desc', descMarkdown: 'Run `@owner` in shell' }, { agent: 'pi:worker-1', now: FIXED_NOW + 25 });
  assert.equal(queryInbox(state.data, { type: 'mention' }).length, 0);
  addComment(state.data, t, 'Please confirm, @owner.', { agent: 'pi:worker-1', now: FIXED_NOW + 30 });
  assert.equal(queryInbox(state.data, { type: 'mention', unread: true }).length, 1);
  addComment(state.data, t, 'Installed @fitchmultz/pi-subagents', { agent: 'pi:worker-1', now: FIXED_NOW + 31 });
  assert.equal(queryInbox(state.data, { task: t.id }).length, 1);
  assert.equal(required(state.data.activity[0]).verb, 'commented on');
  assert.equal(required(state.data.activity[0]).agent, 'pi:worker-1');

  // Completing a recurring task as an agent emits neither a routine update nor an assign for the next occurrence.
  const rec = createTask(
    state.data,
    { project: p.id, title: 'Weekly audit', assignee: state.data.me, due: '2026-04-20', recur: 'Weekly' },
    { now: FIXED_NOW + 31 },
  );
  applyTaskPatch(state.data, rec, { status: 'done' }, { agent: 'pi:worker-1', now: FIXED_NOW + 32 });
  assert.equal(queryInbox(state.data, { type: 'assign' }).length, 0);
  assert.equal(queryInbox(state.data, { type: 'update' }).length, 0);

  // push_mention and push_assign preferences gate mention and assign Inbox notifications consistently.
  state.data.notifPrefs = { ...state.data.notifPrefs, push_mention: false, push_assign: false };
  addComment(state.data, t, 'Ping @owner.', { agent: 'pi:worker-1', now: FIXED_NOW + 35 });
  createTask(state.data, { project: p.id, title: 'Muted assign', assignee: state.data.me }, { agent: 'pi:worker-1', now: FIXED_NOW + 36 });
  assert.equal(queryInbox(state.data, { type: 'mention', unread: true }).length, 1);
  assert.equal(queryInbox(state.data, { type: 'comment' }).length, 0);
  assert.equal(queryInbox(state.data, { type: 'assign' }).length, 0);
  state.data.notifPrefs = { ...state.data.notifPrefs, push_mention: false, push_assign: true };
  const assignedWithMention = createTask(
    state.data,
    { project: p.id, title: 'Assigned handoff', assignee: state.data.me, descMarkdown: 'Please review @owner.' },
    { agent: 'pi:worker-1', now: FIXED_NOW + 36.5 },
  );
  const assignNotifs = queryInbox(state.data, { type: 'assign', task: assignedWithMention.id });
  assert.equal(assignNotifs.length, 0);
  deleteTasks(state.data, [assignedWithMention.id]);
  state.data.notifPrefs = { ...state.data.notifPrefs, push_mention: true, push_assign: true };

  // Member-authored updates still notify; skipStatusNotif and default snippets behave as before.
  state.data.members.push({ id: 'm2', name: 'Sam Rivera' });
  const tNoStatusNotif = createTask(state.data, { project: p.id, title: 'Atomic comment close' }, { now: FIXED_NOW + 36.7 });
  applyTaskPatch(state.data, tNoStatusNotif, { status: 'done' }, { by: 'm2', skipStatusNotif: true, now: FIXED_NOW + 36.8 });
  assert.equal(queryInbox(state.data, { task: tNoStatusNotif.id }).length, 0);
  const tCleanDone = createTask(state.data, { project: p.id, title: 'Clean done snippet' }, { now: FIXED_NOW + 36.85 });
  applyTaskPatch(state.data, tCleanDone, { status: 'done' }, { by: 'm2', now: FIXED_NOW + 36.9 });
  assert.equal(required(queryInbox(state.data, { task: tCleanDone.id })[0]).snippet, '');
  deleteTasks(state.data, [tNoStatusNotif.id, tCleanDone.id]);

  // Claiming an unassigned ready task does not emit spurious "assigned you" notifications.
  createTask(state.data, { project: p.id, title: 'Ready slice', assignee: null }, { now: FIXED_NOW + 37 });
  const claimed = claimNextReadyTask(state.data, { project: p.id, assignee: 'none' }, { agent: 'pi:worker-2', now: FIXED_NOW + 38 });
  assert.ok(claimed);
  assert.equal(claimed.claimedBy, 'pi:worker-2');
  createTask(state.data, { project: p.id, title: 'Already done', status: 'done', assignee: state.data.me }, { agent: 'pi:worker-2', now: FIXED_NOW + 39 });
  assert.equal(queryInbox(state.data, { type: 'assign' }).length, 0);

  // Explicit --needs-owner creates a blocker notification.
  const blockerText = 'Blocked on production DNS approval. '.repeat(10).trim();
  const blockerComment = addComment(state.data, t, blockerText, { agent: 'pi:worker-1', needsOwner: true, now: FIXED_NOW + 40 });
  const blockers = queryInbox(state.data, { type: 'blocker', unread: true });
  assert.equal(blockers.length, 1);
  assert.equal(required(blockers[0]).agent, 'pi:worker-1');
  assert.equal(required(blockers[0]).snippet, blockerText.slice(0, 240));
  assert.equal(blockerComment.text, blockerText);

  // GitHub PR opening ready -> moves task to review AND notifies Inbox with PR snippet.
  syncGitHubPullRequests(
    state.data,
    [{ repo: 'fitchmultz/gr8r-studio', number: 99, title: 'feat: rotate secret', body: `Closes ${t.key}`, state: 'open', draft: false }],
    { now: FIXED_NOW + 50 },
  );
  const updates = queryInbox(state.data, { type: 'update', task: t.id, unread: true });
  assert.equal(updates.length, 1);
  assert.match(required(required(updates[0]).snippet), /gr8r-studio#99/);

  // Marking individual and all notifications read updates unread counts; deleting the task cascades its notifications.
  setNotifRead(state.data, required(blockers[0]).id, true);
  assert.equal(queryInbox(state.data, { unread: true }).length, 2);
  assert.equal(markAllNotifsRead(state.data, { project: p.id }), 2);
  assert.equal(queryInbox(state.data, { unread: true }).length, 0);
  deleteTasks(
    state.data,
    state.data.tasks.map(x => x.id),
  );
  assert.equal(queryInbox(state.data).length, 0);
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

await test('cross-project follow-ups, structured completion receipts, and comment editing share the task domain', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const origin = createProject(data, { name: 'Overwatch', key: 'OVR' }, { now: FIXED_NOW });
  const target = createProject(data, { name: 'Pi Fork', key: 'PIF' }, { now: FIXED_NOW });
  const task = createTask(data, { project: origin.id, title: 'Main task' }, { now: FIXED_NOW });
  const followup = createTask(
    data,
    { project: target.id, title: 'Follow-up', discoveredFrom: task.key.toLowerCase(), receipt: { verified: false } },
    { now: FIXED_NOW },
  );
  assert.equal(followup.discoveredFrom, task.id);
  assert.equal(formatTaskForApi(data, followup).discoveredFromKey, task.key);
  assert.deepEqual(formatTaskForApi(data, task).spawnedTasks, [{ id: followup.id, key: followup.key, title: followup.title, status: 'todo' }]);
  assert.throws(() => applyTaskPatch(data, followup, { discoveredFrom: 'OVR-999' }), /Task not found: OVR-999/);
  assert.equal(followup.discoveredFrom, task.id);
  const seq = target.seq;
  assert.throws(() => createTask(data, { project: target.id, title: 'Bad ref', discoveredFrom: 'OVR-999' }), /Task not found: OVR-999/);
  assert.equal(target.seq, seq);
  applyTaskPatch(data, followup, { discoveredFrom: null }, { now: FIXED_NOW + 1 });
  assert.deepEqual(formatTaskForApi(data, task).spawnedTasks, []);
  applyTaskPatch(data, followup, { discoveredFrom: task.id, receipt: { commit: 'abc123' } }, { now: FIXED_NOW + 2 });
  assert.equal(followup.discoveredFrom, task.id);
  assert.deepEqual(followup.receipt, { commit: 'abc123', verified: false });

  const completion = 'Verified the follow-up. '.repeat(15).trim();
  applyTaskPatch(
    data,
    followup,
    { status: 'done', verified: true, pr: 'https://github.com/fitchmultz/pi/pull/6', sessionId: 'run-1' },
    { agent: 'pi:worker', comment: `${completion}\nLogs and additional context.`, now: FIXED_NOW + 3 },
  );
  assert.deepEqual(formatTaskForApi(data, followup).receipt, {
    summary: completion.slice(0, 240),
    commit: 'abc123',
    pr: 'https://github.com/fitchmultz/pi/pull/6',
    verified: true,
    sessionId: 'run-1',
    agent: 'pi:worker',
    at: FIXED_NOW + 3,
  });
  applyTaskPatch(data, followup, { status: 'todo' }, { agent: 'pi:worker', now: FIXED_NOW + 3.5 });
  assert.equal(followup.receipt, null);
  applyTaskPatch(data, followup, { status: 'done', commit: 'def456' }, { agent: 'pi:worker-2', comment: 'Second completion summary', now: FIXED_NOW + 3.8 });
  assert.deepEqual(formatTaskForApi(data, followup).receipt, {
    summary: 'Second completion summary',
    commit: 'def456',
    agent: 'pi:worker-2',
    at: FIXED_NOW + 3.8,
  });

  const longUnmatched = renderWithinCpuBudget('int a = *p; int b = *q; '.repeat(4000), 150);
  assert.ok(longUnmatched.includes('int a = *p;'));
  const imported = createTask(
    data,
    { project: origin.id, title: 'Completed import', status: 'done', receipt: { summary: 'Preserve the supplied summary' }, comment: 'Other text' },
    { agent: 'pi:importer', now: FIXED_NOW + 4 },
  );
  assert.deepEqual(imported.receipt, { summary: 'Preserve the supplied summary', agent: 'pi:importer', at: FIXED_NOW + 4 });

  const comment = addComment(data, followup, 'Draft notes', { agent: 'pi:worker', now: FIXED_NOW + 5 });
  assert.throws(() => updateComment(data, task, comment.id, { text: 'Wrong task' }), { status: 404 });
  assert.throws(() => updateComment(data, followup, comment.id, { text: '  ' }), /Comment text cannot be empty/);
  updateComment(data, followup, comment.id, { text: 'Needs review', needsOwner: true }, { agent: 'pi:worker', now: FIXED_NOW + 6 });
  assert.equal(comment.text, 'Needs review');
  assert.equal(comment.agent, 'pi:worker');
  assert.equal(comment.at, FIXED_NOW + 5);
  assert.equal(comment.editedAt, FIXED_NOW + 6);
  assert.equal(comment.needsOwner, true);
  assert.equal(required(queryInbox(data, { task: followup.id, type: 'blocker' })[0]).snippet, 'Needs review');
  updateComment(data, followup, comment.id, { needsOwner: false }, { now: FIXED_NOW + 7 });
  assert.equal(comment.needsOwner, false);
});

await test('only the original unnamed Pi session can upgrade its legacy UUIDv7 claim', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const project = createProject(data, { name: 'Claim upgrade', key: 'UP' }, { now: FIXED_NOW });
  const task = createTask(data, { project: project.id, title: 'Resume work' }, { now: FIXED_NOW });
  const sessionId = '019b7e01-1234-7123-89ab-1234deadbeef';
  const agent = 'pi:019b7e01-deadbeef';
  claimTask(data, task, { agent: 'pi:019b7e01', sessionId, now: FIXED_NOW });
  assert.throws(() => claimTask(data, task, { agent: 'pi:019b7e01-cafefeed', sessionId: '019b7e01-1234-7123-89ab-1234cafefeed', now: FIXED_NOW + 1 }), {
    status: 409,
  });
  assert.throws(() => claimTask(data, task, { agent: 'pi:explicit', sessionId, now: FIXED_NOW + 1 }), { status: 409 });
  const upgraded = claimTask(data, task, { agent, sessionId, now: FIXED_NOW + 2 });
  assert.equal(upgraded.claimedBy, agent);
  assert.equal(upgraded.claimedSessionId, sessionId);
  assert.throws(() => claimTask(data, task, { agent: 'pi:explicit', sessionId, now: FIXED_NOW + 3 }), { status: 409 });
});

await test('claims expire at their TTL and clear on review, completion, cancellation, and a closing PR merge', () => {
  const state = createDefaultState(FIXED_NOW);
  const p = createProject(state.data, { name: 'Expiring claims', key: 'TTL' }, { now: FIXED_NOW });
  const t = createTask(state.data, { project: p.id, title: 'Expiring ready claim' }, { now: FIXED_NOW });
  claimTask(state.data, t, { agent: 'pi:one', sessionId: 'run-1', status: 'todo', ttlMs: 10, now: FIXED_NOW });
  assert.equal(t.claimExpiresAt, FIXED_NOW + 10);
  assert.equal(t.claimedSessionId, 'run-1');
  assert.equal(isClaimActive(t, FIXED_NOW + 9), true);
  assert.equal(isTaskReady(state.data, t, FIXED_NOW + 9), false);
  assert.throws(() => claimTask(state.data, t, { agent: 'pi:two', now: FIXED_NOW + 9 }), { status: 409 });
  assert.equal(isClaimActive(t, FIXED_NOW + 10), false);
  assert.equal(isTaskReady(state.data, t, FIXED_NOW + 10), true);
  assert.deepEqual(queryTasks(state.data, { project: p.id, ready: true, claimed: 'none' }, { now: FIXED_NOW + 10 }), [t]);
  const expired = formatTaskForApi(state.data, t, FIXED_NOW + 10);
  assert.equal(expired.claimExpired, true);
  assert.equal(expired.claimedBy, null);
  assert.equal(expired.claimedSessionId, null);
  assert.equal(expired.ready, true);
  claimTask(state.data, t, { agent: 'pi:two', now: FIXED_NOW + 10 });
  assert.equal(t.claimedBy, 'pi:two');
  assert.equal(t.claimExpiresAt, FIXED_NOW + 10 + DEFAULT_CLAIM_TTL_MS);
  assert.equal(t.claimedSessionId, null);

  /** @param {import('../../types/fork-domain.js').WorkspaceTask} task @param {string} claimant */
  function assertReleased(task, claimant) {
    assert.equal(task.claimedBy, null);
    assert.equal(task.claimedAt, null);
    assert.equal(task.claimExpiresAt, null);
    assert.equal(task.claimedSessionId, null);
    assert.equal(task.lastAgent, claimant);
  }
  applyTaskPatch(state.data, t, { status: 'review' }, { agent: 'pi:reviewer', now: FIXED_NOW + 11 });
  assertReleased(t, 'pi:two');

  for (const status of ['done', 'canceled']) {
    const slice = createTask(state.data, { project: p.id, title: status }, { now: FIXED_NOW });
    claimTask(state.data, slice, { agent: 'pi:one', sessionId: 'run-1', now: FIXED_NOW });
    applyTaskPatch(state.data, slice, { status }, { now: FIXED_NOW + 1 });
    assertReleased(slice, 'pi:one');
  }
  const offline = createTask(state.data, { project: p.id, title: 'Offline review' }, { now: FIXED_NOW });
  claimTask(state.data, offline, { agent: 'pi:one', sessionId: 'run-1', now: FIXED_NOW });
  applyWorkspacePatch(state, { tasks: { updated: { [offline.id]: { fields: { set: { status: 'review', claimedBy: null } } } } } }, { now: FIXED_NOW + 1 });
  assertReleased(offline, 'pi:one');

  const merge = createTask(state.data, { project: p.id, title: 'Merge release' }, { now: FIXED_NOW });
  claimTask(state.data, merge, { agent: 'pi:one', sessionId: 'run-1', now: FIXED_NOW });
  syncGitHubPullRequests(state.data, { repo: 'fitchmultz/app', number: 19, title: `Fix ${merge.key}`, state: 'merged' }, { now: FIXED_NOW + 1 });
  assert.equal(merge.status, 'done');
  assertReleased(merge, 'pi:one');
});

await test('GitHub refs recognize Gr8r and decorated keys outside fenced code and comments', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const p = createProject(data, { name: 'Personal Skills', key: 'PAS' }, { now: FIXED_NOW });
  const t = createTask(data, { project: p.id, title: 'Reference', key: 'PAS-220' }, { now: FIXED_NOW });
  for (const [body, closing] of /** @type {const} */ ([
    ['Gr8r: **PAS-220**', false],
    ['Closes `PAS-220`', true],
    ['Completes Gr8r: PAS-220', true],
  ])) {
    assert.deepEqual(extractPullRequestTaskRefs(data, { body }).get(t.id), { closing });
  }
  const fenced = '````md\n```\nCloses `PAS-220`\n````\n<!-- Completes Gr8r: PAS-220 -->\n~~~\nGr8r: **PAS-220**\n~~~\n> ```\n> Closes PAS-220\n> ```';
  assert.equal(extractPullRequestTaskRefs(data, { body: fenced }).size, 0);
});

await test('pasted PR links deduplicate, enrich without a task key in GitHub, and backfill older comments', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const url = 'https://github.com/fitchmultz/gr8r-studio/pull/';
  const task = createTask(data, { title: 'Track delivery', description: `See [PR](${url}1).` }, { now: FIXED_NOW });
  applyTaskPatch(data, task, { appendDesc: `See also ${url}2.` }, { now: FIXED_NOW + 1 });
  const comment = addComment(data, task, `New ${url}3) and duplicate ${url.toUpperCase()}1.`, { now: FIXED_NOW + 2 });
  updateComment(data, task, comment.id, { text: `Added ${url}4#discussion` }, { now: FIXED_NOW + 3 });
  assert.deepEqual(
    task.prs.map(pr => pr.number),
    [1, 2, 3, 4],
  );
  assert.ok(task.prs.every(pr => pr.source === 'mention' && (pr.closing === false || pr.closing === undefined) && pr.state === 'open' && pr.title === ''));
  assert.equal(required(task.prs[0]).url, `${url}1`);

  const repo = 'fitchmultz/gr8r-studio';
  syncGitHubPullRequests(data, { repo, number: 1, title: 'PR without a key', body: 'No task ref', draft: true, state: 'open' }, { now: FIXED_NOW + 4 });
  assert.equal(required(task.prs[0]).title, 'PR without a key');
  assert.equal(required(task.prs[0]).draft, true);
  assert.equal(required(task.prs[0]).source, 'mention');
  syncGitHubPullRequests(
    data,
    { repo, number: 1, title: 'Merged without a key', state: 'merged', createdAt: FIXED_NOW, mergedAt: FIXED_NOW + 5, updatedAt: FIXED_NOW + 5 },
    { now: FIXED_NOW + 5 },
  );
  assert.equal(required(task.prs[0]).title, 'Merged without a key');
  assert.equal(required(task.prs[0]).state, 'merged');
  assert.equal(required(task.prs[0]).mergedAt, FIXED_NOW + 5);
  assert.equal(required(task.prs[0]).createdAt, FIXED_NOW);
  assert.equal(required(task.prs[0]).updatedAt, FIXED_NOW + 5);
  assert.equal(required(task.prs[0]).source, 'mention');
  assert.equal(required(task.prs[0]).closing, false);
  assert.equal(task.status, 'todo');

  const oldTask = createTask(data, { title: 'Old delivery', status: 'done' }, { now: FIXED_NOW });
  data.comments.push({ id: 'legacy-comment', task: oldTask.id, text: `Merged ${url}5.` });
  syncGitHubPullRequests(data, { repo, number: 5, title: 'Old PR without a key', body: '', state: 'merged' }, { now: FIXED_NOW + 6 });
  assert.equal(required(oldTask.prs[0]).title, 'Old PR without a key');
  assert.equal(required(oldTask.prs[0]).source, 'mention');
  assert.equal(required(oldTask.prs[0]).closing, false);
  addComment(data, oldTask, `Another delivery: ${url}6`, { now: FIXED_NOW + 7 });
  assert.equal(required(oldTask.prs[1]).state, 'merged');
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

await test('syncing a browser PR mention does not overwrite GitHub metadata received in the meantime', () => {
  const base = createDefaultState(FIXED_NOW);
  const task = createTask(base.data, { title: 'PR sync race' }, { now: FIXED_NOW });
  const server = structuredClone(base);
  const client = structuredClone(base);
  const repo = 'fitchmultz/gr8r-studio';
  addComment(client.data, task.id, `https://github.com/${repo}/pull/7`, { now: FIXED_NOW + 1 });
  syncGitHubPullRequests(
    server.data,
    [
      { repo, number: 7, title: `Ship the fix (${task.key})`, state: 'open', updatedAt: FIXED_NOW + 2 },
      { repo, number: 8, title: `Follow-up (${task.key})`, state: 'open', updatedAt: FIXED_NOW + 2 },
    ],
    { now: FIXED_NOW + 2 },
  );
  applyWorkspacePatch(server, diffWorkspacePatch(base, client), { now: FIXED_NOW + 3 });
  const merged = required(server.data.tasks.find(t => t.id === task.id));
  assert.ok(merged.prs);
  assert.equal(merged.prs.length, 2);
  assert.equal(required(merged.prs[0]).source, 'mention');
  assert.equal(required(merged.prs[0]).closing, true);
  assert.equal(required(merged.prs[0]).title, `Ship the fix (${task.key})`);
  assert.equal(required(merged.prs[1]).title, `Follow-up (${task.key})`);
});

await test('persisted attachment records and Markdown Project Docs round-trip, search, sync, and cascade cleanly', () => {
  const state = createDefaultState(FIXED_NOW);
  const p = createProject(state.data, { name: 'Docs & Blobs', key: 'DCB' }, { now: FIXED_NOW });
  const t = createTask(state.data, { project: p.id, title: 'QA UI flow' }, { now: FIXED_NOW });

  const sha = 'a'.repeat(64);
  const fileRec = attachFileRecord(
    state.data,
    { task: t.key, name: 'qa-shot.png', blobId: sha, sizeBytes: 4096, mime: 'image/png', url: 'blob:http://localhost/dead' },
    { agent: 'pi:qa-agent', now: FIXED_NOW + 10 },
  );
  assert.equal(required(state.data.activity[0]).extra, '“qa-shot.png”');
  assert.equal(fileRec.url, `/api/blobs/${sha}?name=qa-shot.png&mime=image%2Fpng`);
  assert.equal(t.attachments.length, 1);
  assert.equal(required(t.attachments[0]).blobId, sha);
  assert.equal(fileTypeFromName('bundle.tgz'), 'zip');
  assert.equal(fileTypeFromName('App.tsx'), 'code');
  const localOnly = attachFileRecord(state.data, { project: p.id, name: 'local.png', url: 'blob:http://localhost/ephemeral' }, { now: FIXED_NOW + 15 });
  assert.equal(localOnly.url, undefined);

  deleteWorkspaceFile(state.data, fileRec.id, { now: FIXED_NOW + 20 });
  assert.equal(required(state.data.activity[0]).extra, '“qa-shot.png”');
  assert.equal(t.attachments.length, 0);

  // formatTaskForApi exposes reverse dependency keys via blocksKeys for non-archived dependents.
  const blocker = createTask(state.data, { project: p.id, title: 'Blocker task' }, { now: FIXED_NOW + 21 });
  const dependent = createTask(state.data, { project: p.id, title: 'Blocked task', deps: [blocker.id] }, { now: FIXED_NOW + 22 });
  assert.deepEqual(formatTaskForApi(state.data, blocker).blocksKeys, [dependent.key]);
  applyTaskPatch(state.data, dependent, { archived: true }, { now: FIXED_NOW + 23 });
  assert.deepEqual(formatTaskForApi(state.data, blocker).blocksKeys, []);

  const notesDoc = createDoc(state.data, { project: p.id, title: 'Notes', bodyMarkdown: 'Existing base doc' }, { now: FIXED_NOW + 25 });
  const snapBeforeDoc = structuredClone(state);
  const doc = createDoc(
    state.data,
    {
      project: p.id,
      title: 'Runbook & Architecture',
      pinned: true,
      bodyMarkdown: '#### Deploy\n\nRun `docker compose up -d --build`.',
    },
    { agent: 'pi:arch-agent', now: FIXED_NOW + 30 },
  );
  assert.equal(doc.slug, 'runbook-architecture');
  assert.match(formatDocForApi(state.data, doc).bodyMarkdown, /docker compose up -d --build/);
  assert.equal(searchWorkspace(state.data, 'docker compose').docs.length, 1);

  updateDoc(state.data, 'runbook-architecture', { appendBody: '#### Rollback\n\nCheckout previous tag.' }, { project: p.id, now: FIXED_NOW + 40 });
  assert.match(formatDocForApi(state.data, doc).bodyMarkdown, /Rollback/);

  const peer = structuredClone(snapBeforeDoc);
  const peerExistingDoc = createDoc(
    peer.data,
    { project: p.id, title: 'Runbook & Architecture', bodyMarkdown: 'Peer established doc' },
    { now: FIXED_NOW + 35 },
  );
  applyWorkspacePatch(peer, diffWorkspacePatch(snapBeforeDoc, state));
  const peerDocsAfter = docsOfProject(peer.data, p.id);
  assert.equal(peerDocsAfter.find(d => d.id === peerExistingDoc.id)?.slug, 'runbook-architecture');
  assert.equal(peerDocsAfter.find(d => d.id === doc.id)?.slug, 'runbook-architecture-2');

  deleteDoc(state.data, doc.id, { now: FIXED_NOW + 50 });
  deleteDoc(state.data, notesDoc.id, { now: FIXED_NOW + 51 });
  assert.equal(docsOfProject(state.data, p.id).length, 0);

  // Renaming a doc title and creating a new doc with the old title keeps the original slug resolvable.
  const d1 = createDoc(state.data, { project: p.id, title: 'Alpha' }, { now: FIXED_NOW + 60 });
  updateDoc(state.data, d1.id, { title: 'Beta' }, { now: FIXED_NOW + 61 });
  const d2 = createDoc(state.data, { project: p.id, title: 'Alpha' }, { now: FIXED_NOW + 62 });
  assert.equal(updateDoc(state.data, 'alpha', {}, { project: p.id }).id, d1.id);
  // Updating d2's slug via diffWorkspacePatch to collide with d1's untouched 'alpha' slug keeps d1='alpha' and assigns d2='alpha-3' (or 'alpha-2').
  const slugUpdBase = structuredClone(state);
  const slugUpdLocal = structuredClone(state);
  required(slugUpdLocal.data.docs.find(x => x.id === d2.id)).slug = 'alpha';
  applyWorkspacePatch(slugUpdBase, diffWorkspacePatch(state, slugUpdLocal));
  assert.equal(slugUpdBase.data.docs.find(x => x.id === d1.id)?.slug, 'alpha');
  assert.equal(slugUpdBase.data.docs.find(x => x.id === d2.id)?.slug, 'alpha-2');

  // Moving a doc out of a concurrently deleted project into p does not steal p's untouched doc slug.
  const pRescueSrc = createProject(state.data, { name: 'Rescue Src', key: 'RSC' }, { now: FIXED_NOW + 63 });
  const dRescueMoved = createDoc(state.data, { project: pRescueSrc.id, title: 'Alpha' }, { now: FIXED_NOW + 64 });
  const rescueBase = structuredClone(state);
  const rescuePeer = structuredClone(state);
  required(rescuePeer.data.docs.find(x => x.id === dRescueMoved.id)).project = p.id;
  deleteProject(rescuePeer.data, pRescueSrc.id);
  applyWorkspacePatch(rescueBase, diffWorkspacePatch(state, rescuePeer));
  assert.equal(rescueBase.data.docs.find(x => x.id === d1.id)?.slug, 'alpha');
  assert.equal(rescueBase.data.docs.find(x => x.id === dRescueMoved.id)?.slug, 'alpha-3');
  deleteDoc(state.data, dRescueMoved.id, { now: FIXED_NOW + 64 });
  deleteProject(state.data, pRescueSrc.id);

  // attachFileRecord supports { project, target: <project-ref> } without misclassifying project ref as task.
  const projFile = attachFileRecord(state.data, { project: 'DCB', target: 'DCB', name: 'spec.pdf', blobId: sha }, { now: FIXED_NOW + 65 });
  assert.equal(projFile.project, p.id);
  assert.equal(projFile.task, null);

  // Duplicating a task or project mints distinct attachment IDs and data.files rows so deleting from the copy keeps the original intact.
  const origAttach = attachFileRecord(state.data, { task: t.id, name: 'qa-shot.png', blobId: sha, sizeBytes: 42 }, { now: FIXED_NOW + 70 });
  const tCopy = duplicateTask(state.data, t.id, { now: FIXED_NOW + 71 });
  assert.equal(tCopy.attachments.length, 1);
  const copyId = required(required(tCopy.attachments[0]).id);
  assert.notEqual(copyId, origAttach.id);
  assert.equal(
    state.data.files.some(f => f.id === copyId && f.task === tCopy.id),
    true,
  );
  deleteWorkspaceFile(state.data, copyId, { now: FIXED_NOW + 72 });
  assert.equal(tCopy.attachments.length, 0);
  assert.equal(t.attachments.length, 1);
  assert.equal(
    state.data.files.some(f => f.id === origAttach.id && f.task === t.id),
    true,
  );

  const pCopy = duplicateProject(state.data, p.id, { now: FIXED_NOW + 73 });
  const pCopyFiles = state.data.files.filter(f => f.project === pCopy.id);
  assert.equal(
    pCopyFiles.some(f => (f.task ?? '') === '' && f.name === 'spec.pdf' && f.id !== projFile.id),
    true,
  );
  assert.equal(
    pCopyFiles.some(f => (f.task ?? '') !== '' && f.name === 'qa-shot.png' && f.id !== origAttach.id),
    true,
  );
});

// Measure parser work, excluding time the test process spends waiting to be scheduled.
/** @param {string} markdown @param {number} budgetMs */
function renderWithinCpuBudget(markdown, budgetMs) {
  const start = process.cpuUsage();
  const html = markdownToHtml(markdown);
  const { user, system } = process.cpuUsage(start);
  const elapsedMs = (user + system) / 1000;
  assert.ok(elapsedMs < budgetMs, `Markdown used ${String(elapsedMs)} ms CPU (budget: ${String(budgetMs)} ms)`);
  return html;
}

await test('markdown stays linear on unmatched link parens and bounded on deep block nesting; legacy claims and agent PR sync preserve contracts', () => {
  const unclosedLinks = renderWithinCpuBudget('[x]('.repeat(40000), 200);
  assert.ok(unclosedLinks.includes('[x]('));

  assert.ok(markdownToHtml('> '.repeat(10000) + 'deep-quote').includes('deep-quote'));
  assert.ok(markdownToHtml('- '.repeat(2000) + 'deep-list').includes('deep-list'));

  const state = createDefaultState();
  const proj = createProject(state.data, { name: 'PR Sync', key: 'PRS' }, { now: FIXED_NOW });
  const task = createTask(state.data, { project: proj.id, title: 'Ship PR', status: 'todo' }, { now: FIXED_NOW });

  // Pre-TTL persisted claim without claimExpiresAt expires after DEFAULT_CLAIM_TTL_MS (4h).
  task.claimedBy = 'pi:legacy-orphan';
  task.claimedAt = FIXED_NOW - 73 * 60 * 60 * 1000;
  delete task.claimExpiresAt;
  assert.equal(
    queryTasks(state.data, { ready: true }, { now: FIXED_NOW }).some(x => x.id === task.id),
    true,
  );

  // Running syncGitHubPullRequests with an agent identity still emits Inbox milestone notifications for review/merge.
  state.data.notifs = [];
  syncGitHubPullRequests(state.data, [{ repo: 'fitchmultz/gr8r-studio', number: 99, title: `${task.key}: ship it`, state: 'open', draft: false }], {
    now: FIXED_NOW + 1000,
    agent: 'pi:sync-worker',
  });
  assert.equal(task.status, 'review');
  assert.equal(
    state.data.notifs.some(n => n.task === task.id && required(n.text).includes('In Review')),
    true,
  );
});

await test('htmlToMarkdown preserves literal block-marker paragraphs and sortProjects orders newest epoch-ms activity first', () => {
  const state = createDefaultState(FIXED_NOW);
  const pOld = createProject(state.data, { name: 'Older Project', key: 'OLD' }, { now: FIXED_NOW - 3_600_000 });
  const pNew = createProject(state.data, { name: 'Newer Project', key: 'NEW' }, { now: FIXED_NOW });
  const literalHtml =
    '<p>Steps:</p><p>- rotate the secret</p><p>+ plus line</p><p>&gt; quoted note</p><p>1. first</p><p>2) second</p><p># tag</p><p>---</p><p>| Name | <code>a|b</code> |<br>| --- | --- |<br>| a | 1 |</p>';
  const tLiteral = createTask(state.data, { project: pNew.id, title: 'Literal markers', descHtml: literalHtml }, { now: FIXED_NOW });
  assert.equal(tLiteral.desc, literalHtml);

  // Drawer desc-only patch on a legacy task without descMd keeps literal paragraph lines literal.
  const legacyBase = structuredClone(state);
  const legacyTask = required(legacyBase.data.tasks.find(x => x.id === tLiteral.id));
  delete legacyTask.descMd;
  legacyTask.desc = '<p>- keep literal</p>';
  const legacyEdited = structuredClone(legacyBase);
  required(legacyEdited.data.tasks.find(x => x.id === tLiteral.id)).desc = '<p>- keep literal</p><p>&gt; still quote char</p>';
  const patchedRes = applyWorkspacePatch(legacyBase, diffWorkspacePatch(state, legacyEdited));
  assert.equal(patchedRes.rekeyed, false);
  assert.equal(patchedRes.reconciled, true);
  assert.equal(required(legacyBase.data.tasks.find(x => x.id === tLiteral.id)).desc, '<p>- keep literal</p><p>&gt; still quote char</p>');

  // Projects page default 'recent' sort lists newest epoch-ms project ahead of older project.
  const sorted = sortProjects(state.data, [pOld, pNew], 'recent', FIXED_NOW);
  assert.deepEqual(
    sorted.map(p => p.id),
    [pNew.id, pOld.id],
  );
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

await test('ensureTeams and ensureLabels do not mutate data on read, and timezone resolution stays pure', () => {
  /** @type {Partial<import('../../types/fork-domain.js').WorkspaceData>} */
  const data = {};
  const teams = ensureTeams(data);
  const labels = ensureLabels(data);
  assert.ok(Array.isArray(teams));
  assert.ok(Array.isArray(labels));
  assert.equal(Object.hasOwn(data, 'teams'), false);
  assert.equal(Object.hasOwn(data, 'labels'), false);
  createLabel(data, { name: 'Custom', color: 'teal' });
  assert.equal(Array.isArray(data.labels), true);

  assert.equal(timeZoneId('Pacific Time'), DEFAULT_TIME_ZONE);
  assert.equal(timeZoneId('(GMT+01:00) Berlin'), 'Europe/Berlin');
  assert.equal(timeZoneId('Asia/Tokyo'), 'Asia/Tokyo');
  assert.equal(timeZoneId('Invalid/Zone'), DEFAULT_TIME_ZONE);
  assert.match(iso(todayDate(Date.UTC(2026, 0, 1, 2, 0, 0), 'Asia/Tokyo')), /^2026-01-01$/);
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

await test('commentsOfTask handles sparse snapshots missing comments cleanly', () => {
  const { data } = createDefaultState();
  const task = required(data.tasks[0]);
  const sparse = { ...data };
  assert.ok(Reflect.deleteProperty(sparse, 'comments'));
  assert.deepEqual(commentsOfTask(sparse, task.id), []);
  deleteTasks(sparse, [task.id]);
  assert.deepEqual(sparse.comments, []);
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
  assert.deepEqual(set.labels, [blue.id]);
  assert.deepEqual(set.deps, [b.id]);
  assert.deepEqual(set.attachments, browser.data.tasks.find(t => t.id === task.id)?.attachments);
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

await test('closing a follow-up PR only considers merges from its own review cycle', () => {
  const { data } = createDefaultState();
  const t = createTask(data, { title: 'Delivery' });
  const pr = { repo: 'acme/app', title: t.key };
  syncGitHubPullRequests(data, { ...pr, number: 10, state: 'merged' }, { now: FIXED_NOW });
  assert.equal(t.status, 'done');
  syncGitHubPullRequests(data, { ...pr, number: 11, state: 'open', createdAt: FIXED_NOW + 1 });
  assert.equal(t.status, 'review');
  syncGitHubPullRequests(data, { ...pr, number: 11, state: 'closed' });
  assert.equal(t.status, 'progress');
  syncGitHubPullRequests(data, [
    { ...pr, number: 12, state: 'open' },
    { ...pr, number: 13, state: 'open' },
  ]);
  syncGitHubPullRequests(data, { ...pr, number: 12, state: 'merged' });
  assert.equal(t.status, 'review');
  syncGitHubPullRequests(data, { ...pr, number: 13, state: 'closed' });
  assert.equal(t.status, 'done');
});

await test('explicit Refs hold completion even after a mention, and metadata refreshes respect a manual reopen', () => {
  const { data } = createDefaultState();
  const t = createTask(data, { title: 'Release', descMd: 'See https://github.com/acme/app/pull/1' });
  const ref = { repo: 'acme/app', number: 1 };
  const closing = { repo: 'acme/app', number: 2 };
  syncGitHubPullRequests(data, { ...ref, body: `Refs ${t.key}`, state: 'open' });
  syncGitHubPullRequests(data, { ...closing, title: t.key, headRef: 'feature', draft: true });
  syncGitHubPullRequests(data, { ...closing, body: 'Ready', draft: false });
  assert.equal(t.status, 'review');
  syncGitHubPullRequests(data, { ...closing, state: 'merged' }, { agent: 'pi' });
  assert.equal(t.status, 'review');
  assert.equal(data.activity.find(a => a.verb === 'merged PR on')?.agent, 'pi');
  syncGitHubPullRequests(data, { ...ref, state: 'closed' });
  assert.equal(t.status, 'done');
  applyTaskPatch(data, t, { status: 'todo' });
  syncGitHubPullRequests(data, { ...closing, title: '', merged: false });
  const link = required(t.prs.find(x => x.number === 2));
  assert.deepEqual([link.title, link.state, link.headRef, t.status], ['', 'merged', 'feature', 'todo']);
});

await test('an exact post-cancellation merge time counts even when it matches the earlier estimate', () => {
  const { data } = createDefaultState();
  const t = createTask(data, { title: 'Release', status: 'canceled', canceledAt: FIXED_NOW });
  const pr = { repo: 'acme/app', number: 1, title: t.key, state: 'merged', updatedAt: FIXED_NOW + 100 };
  syncGitHubPullRequests(data, pr);
  assert.equal(t.status, 'canceled');
  syncGitHubPullRequests(data, { ...pr, mergedAt: pr.updatedAt });
  assert.equal(t.status, 'done');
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
