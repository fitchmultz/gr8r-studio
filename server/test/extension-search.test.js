import assert from 'node:assert/strict';
import test from 'node:test';
import { expectString, startWorkspace } from './extension-harness.js';

await test('search excerpts comment passages, literal whitespace, cross-field docs, and Unicode case expansion', async t => {
  const { api, call } = await startWorkspace(t, { projects: ['AA'] });
  const needleTask = await call({ action: 'task_create', project: 'AA', title: 'Needle in title', description: 'Needle in description' });
  await call({ action: 'comment_add', keys: needleTask.details.keys, text: `${'🧪'.repeat(200)}\nBefore NEEDLE after ${'z'.repeat(300)}` });
  const pageArgs = { action: 'search', query: 'needle', limit: 1 };
  const first = await call(pageArgs);
  assert.match(first.text, /^Task AA-201 \[todo\] Needle in title$/m);
  assert.equal(first.structuredContent.nextOffset, 1);
  const second = await call({ ...pageArgs, offset: first.structuredContent.nextOffset });
  assert.equal(second.structuredContent.nextOffset, undefined);
  assert.equal(second.details.count, 2);
  assert.deepEqual(second.details.keys, needleTask.details.keys);
  const [, commentLine] = second.text.split('\n');
  assert.ok(commentLine !== undefined);
  assert.match(commentLine, /^Comment \S+ on AA-201: ….*Before NEEDLE after .*…$/);
  assert.ok(commentLine.isWellFormed());
  const snippet = commentLine.split(': ')[1];
  assert.ok(snippet !== undefined && snippet.length <= 160);

  // Locate literal passage before folding whitespace for display.
  const wsTask = await call({ action: 'task_create', project: 'AA', title: 'Error  code follow-up' });
  await api('POST', '/github/pull-requests', { repo: 'owner/repo', number: 12, title: 'Restore error code (AA-202)' });
  await call({ action: 'comment_add', keys: wsTask.details.keys, text: `Not the error\ncode. ${'x'.repeat(300)}\n\nActual error code.` });
  const folded = await call({ action: 'search', query: 'error code' });
  assert.match(folded.text, /owner\/repo#12: Restore error code/);
  assert.match(folded.text, /Comment \S+ on AA-202: ….*Actual error code\./);
  assert.doesNotMatch(folded.text, /Not the error/);
  const literal = await call({ action: 'search', query: 'error\ncode' });
  assert.match(literal.text, /Comment \S+ on AA-202: Not the error code\./);
  assert.doesNotMatch(literal.text, /Actual error code/);

  // Multi-word query matching across doc title and body.
  await call({
    action: 'doc_upsert',
    project: 'AA',
    slug: 'deploy-guide',
    title: `Guide ${'x'.repeat(200)} deploy checklist`,
    body: 'Remember rollback steps.',
  });
  assert.match((await call({ action: 'search', query: 'deploy rollback' })).text, /Doc AA\/deploy-guide: .* — body: Remember rollback steps\.$/m);

  // Lowercasing expands Turkish dotted I; excerpt must slice original text offsets.
  const unicodeTask = await call({ action: 'task_create', project: 'AA', title: 'Unicode case' });
  await call({ action: 'comment_add', keys: unicodeTask.details.keys, text: `${'İ'.repeat(200)}needlecase${'🧪'.repeat(200)}` });
  const unicodeResult = await call({ action: 'search', query: 'NEEDLECASE' });
  assert.match(expectString(unicodeResult.structuredContent.text), /…İ+needlecase🧪+…$/u);
});

await test('search preserves task blockers on description matches, identifies linked PRs, and pages past 30 tasks', async t => {
  const { api, call } = await startWorkspace(t, { projects: ['AA'] });
  await call({ action: 'task_create', project: 'AA', title: 'Prerequisite' });
  await call({
    action: 'task_create',
    project: 'AA',
    title: 'Follow-up',
    deps: ['AA-201'],
    description: `${'x'.repeat(300)}\n\nResolved **error** code C++`,
  });
  const descMatch = await call({ action: 'search', query: 'ERROR CODE C++' });
  assert.match(descMatch.text, /^Task AA-202 \[todo\] Follow-up \(blocked by AA-201\) — ….*Resolved error code C\+\+$/m);
  assert.deepEqual(descMatch.details.keys, ['AA-202']);

  await call({ action: 'task_create', project: 'AA', title: 'PR target' });
  await api('POST', '/github/pull-requests', { repo: 'owner/repo', number: 12, title: 'Restore previews (AA-203)', headRef: 'fix/snippets' });
  /** @param {string} query */
  const search = async query => (await call({ action: 'search', query })).text;
  assert.match(await search('previews'), /^Task AA-203 \[review\] PR target — owner\/repo#12: Restore previews \(AA-203\)$/m);
  assert.match(await search('snippets'), /owner\/repo#12: fix\/snippets/);
  assert.match(await search('repo#12'), /PR target — owner\/repo#12$/m);

  // Page past 30 matching tasks without silently dropping task 31.
  for (let i = 0; i < 31; i++) {
    await api('POST', '/tasks', { project: 'AA', title: `Searchable needle ${i}` });
  }
  assert.match((await call({ action: 'search', query: 'Searchable needle' })).text, /\[1-25 of 31\]/);
  assert.match((await call({ action: 'search', query: 'Searchable needle', offset: 25 })).text, /\[26-31 of 31\]/);
});
