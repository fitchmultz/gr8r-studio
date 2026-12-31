import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultState } from '../../src/core/domain/base.js';
import { applyTaskPatch } from '../../src/core/domain/edit-task.js';
import { formatTaskForApi } from '../../src/core/domain/query.js';
import { createTask } from '../../src/core/domain/tasks.js';
import { stripHtml } from '../../src/core/markdown/plain-text.js';
import { markdownToHtml } from '../../src/core/markdown/to-html.js';
import { htmlToMarkdown, normalizeDescriptionMarkdown } from '../../src/core/markdown/to-markdown.js';
import { FIXED_NOW } from './domain-helpers.js';
import { required } from './json-helpers.js';

// Measure parser CPU work, excluding OS scheduling wait time.
/** @param {string} markdown @param {number} budgetMs */
function renderWithinCpuBudget(markdown, budgetMs) {
  const start = process.cpuUsage();
  const html = markdownToHtml(markdown);
  const { user, system } = process.cpuUsage(start);
  const elapsedMs = (user + system) / 1000;
  assert.ok(elapsedMs < budgetMs, `Markdown used ${String(elapsedMs)} ms CPU (budget: ${String(budgetMs)} ms)`);
  return html;
}

await test('markdown <-> drawer HTML round-trips losslessly, escapes raw HTML, and autolinks bare URLs safely', () => {
  const pidHtml =
    '<h4>Goal</h4><p>Surface native <b>UsageDoc</b> token and cost accounting inside personal <b>Agent</b> chats—matching <code>/review</code>.</p>' +
    '<h4>Files</h4><ul><li><code>src/chat.ts</code> and <a href="https://example.com/docs">docs</a></li><li><i>Fast</i> path</li></ul>' +
    '<ol><li>First</li><li>Second</li></ol><pre><code>const x = a &lt; b &amp;&amp; c &gt; d;</code></pre>';

  const md = htmlToMarkdown(pidHtml);
  assert.match(md, /^#### Goal/m);
  assert.match(md, /```\nconst x = a < b && c > d;\n```/);
  assert.equal(markdownToHtml(md), pidHtml);

  assert.equal(
    markdownToHtml('Check <script>alert(1)</script> & `<b>literal</b>`'),
    '<p>Check &lt;script&gt;alert(1)&lt;/script&gt; &amp; <code>&lt;b&gt;literal&lt;/b&gt;</code></p>',
  );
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
  assert.equal(markdownToHtml('foohttps://example.com'), '<p>foohttps://example.com</p>');
});

await test('nested inline code, sentinels, entities, and repeated emphasis round-trip through drawer HTML', () => {
  /** @type {readonly [string, string][]} */
  const examples = [
    ['bold', '**`foo`**'],
    ['italic', '*bar `baz`*'],
    ['link', '[`code`](https://example.com)'],
    ['bold and italic', '**bold *italic `foo`* text**'],
    ['literal Unicode sentinel', '\uFDD0 **\uFDD00\uFDD1 `foo`** `\uFDD0`'],
    ['literal HTML entities', '**&lt; `<tag> &lt;`**'],
  ];
  for (const [name, md] of examples) {
    assert.equal(htmlToMarkdown(markdownToHtml(md)), md, name);
  }
  const nestedHtml = '<p><strong>Outer <em>italic <b><a href="https://example.com"><code>foo</code></a></b> text</em> end</strong></p>';
  assert.equal(htmlToMarkdown(nestedHtml), '**Outer *italic **[`foo`](https://example.com)** text* end**');
});

await test('GFM tables, headings, lists, quotes, fences, and unsafe scheme/info guards round-trip cleanly', () => {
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

await test('tasks retain exact Markdown source, normalize legacy HTML, and preserve literal block-marker paragraphs', () => {
  const { data } = createDefaultState(FIXED_NOW);
  const md = ' \r\n# Plan\r\n\r\n| A | B |\r\n| --- | --- |\r\n| 1 | `a|b` |\r\n\r\n~~~js\r\nconst a = 1;\r\n~~~\r\n';
  const task = createTask(data, { title: 'Preserve the source', description: md }, { now: FIXED_NOW });
  assert.equal(task.descMd, md);
  assert.match(required(task.desc), /<h1>Plan<\/h1><table>/);
  assert.equal(formatTaskForApi(data, task).description, md);
  assert.equal(formatTaskForApi(data, task).descMarkdown, md);

  applyTaskPatch(data, task, { appendDesc: '> Next step' }, { now: FIXED_NOW + 1 });
  assert.equal(task.descMd, `${md}\n> Next step`);
  assert.match(required(task.desc), /<blockquote><p>Next step<\/p><\/blockquote>$/);

  assert.equal(normalizeDescriptionMarkdown('<h2>Legacy</h2><p>More</p>'), '## Legacy\n\nMore');
  const startsWithHtml = '<p>This is literal Markdown.</p>\n\n```html\n<p>Example</p>\n```';
  assert.equal(normalizeDescriptionMarkdown(startsWithHtml), startsWithHtml);

  const legacy = { ...task, desc: '<h5>Old drawer</h5><p><b>Old text</b></p>' };
  delete legacy.descMd;
  assert.equal(formatTaskForApi(data, legacy).description, '##### Old drawer\n\n**Old text**');

  const literalHtml =
    '<p>Steps:</p><p>- rotate the secret</p><p>+ plus line</p><p>&gt; quoted note</p><p>1. first</p><p>2) second</p><p># tag</p><p>---</p><p>| Name | <code>a|b</code> |<br>| --- | --- |<br>| a | 1 |</p>';
  const tLiteral = createTask(data, { title: 'Literal markers', descHtml: literalHtml }, { now: FIXED_NOW });
  assert.equal(tLiteral.desc, literalHtml);
});

await test('markdown parser stays linear on unmatched delimiters/links and bounded on deep nesting', () => {
  assert.ok(renderWithinCpuBudget('[x]('.repeat(40000), 200).includes('[x]('));
  assert.ok(renderWithinCpuBudget('int a = *p; int b = *q; '.repeat(4000), 150).includes('int a = *p;'));
  assert.ok(markdownToHtml('> '.repeat(10000) + 'deep-quote').includes('deep-quote'));
  assert.ok(markdownToHtml('- '.repeat(2000) + 'deep-list').includes('deep-list'));
});

await test('stripHtml skips quoted attribute values containing > and separates block breaks', () => {
  assert.equal(stripHtml('<a title="1 > 0">x</a>'), 'x');
  assert.equal(stripHtml('<a title=\'a > b\' data-x="1 > 0">ok</a>'), 'ok');
  assert.equal(stripHtml('<p>Hello<br/>World</p><p>Next</p>'), 'Hello World Next');
});
