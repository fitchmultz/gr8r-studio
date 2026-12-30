import { test } from 'node:test';
import assert from 'node:assert/strict';
import { required } from './json-helpers.js';
import { DEFAULT_TIME_ZONE, formatDateWith, iso, timeZoneId, todayDate } from '../../src/core/dates.js';
import { stripHtml } from '../../src/core/markdown/plain-text.js';
import { markdownToHtml } from '../../src/core/markdown/to-html.js';
import { htmlToMarkdown, normalizeDescriptionMarkdown } from '../../src/core/markdown/to-markdown.js';
import { applyTaskPatch } from '../../src/core/domain/edit-task.js';
import { applyWorkspacePatch } from '../../src/core/domain/merge.js';
import { createDefaultState } from '../../src/core/domain/base.js';
import { createLabel, ensureLabels, ensureTeams } from '../../src/core/domain/lookups.js';
import { createProject } from '../../src/core/domain/projects.js';
import { createTask } from '../../src/core/domain/tasks.js';
import { diffWorkspacePatch } from '../../src/core/domain/diff.js';
import { formatProjectForApi, formatTaskForApi, queryTasks } from '../../src/core/domain/query.js';
import { sortProjects } from '../../src/core/domain/activity.js';
import { syncGitHubPullRequests } from '../../src/core/domain/github.js';

const FIXED_NOW = Date.UTC(2026, 10, 14, 18, 0, 0);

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

await test('stripHtml skips quoted attribute values containing > and formatDateWith rejects invalid dates', () => {
  assert.equal(stripHtml('<a title="1 > 0">x</a>'), 'x');
  assert.equal(stripHtml('<a title=\'a > b\' data-x="1 > 0">ok</a>'), 'ok');
  assert.equal(stripHtml('<p>Hello<br/>World</p><p>Next</p>'), 'Hello World Next');
  assert.equal(formatDateWith('not-a-date'), '');
  assert.equal(formatDateWith(new Date('invalid')), '');
  assert.equal(formatDateWith('2026-99'), '');

  const zones = Intl.supportedValuesOf('timeZone').slice(0, 80);
  for (const zone of zones) {
    assert.equal(timeZoneId(zone), zone);
  }
  const firstZone = required(zones[0]);
  assert.equal(timeZoneId(firstZone), firstZone);
});
