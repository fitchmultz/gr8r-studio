import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Gr8rClient } from '../../cli/client.js';
import { parseToolArgs } from '../../extensions/gr8r-action-args.js';
import { executeGr8rAction } from '../../extensions/gr8r-action-core.js';
import {
  createBlankTheme,
  expectRecord,
  expectString,
  expectNumber,
  expectArray,
  expectStringArray,
  expectToolResult,
  firstText,
  expectTask,
  expectComment,
  expectDoc,
  isJsonValue,
  isRecord,
  originalGr8rRequest,
  register,
  startWorkspace,
} from './extension-harness.js';

/** @import { PiToolDefinition, ToolResult } from './extension-harness.js' */

await test('action arguments reject mixed lists and invalid integers at the tool boundary', async () => {
  for (const [args, pattern] of /** @type {const} */ ([
    [{ action: 'task_update', keys: ['AA-201', 2] }, /keys must be an array of strings/],
    [{ action: 'task_update', keys: ['AA-201'], labels: ['ui', false] }, /labels must be an array of strings/],
    [{ action: 'task_claim', keys: ['AA-201'], ttlMs: 0 }, /ttlMs must be an integer/],
    [{ action: 'task_claim', keys: ['AA-201'], ttlMs: 1.5 }, /ttlMs must be an integer/],
    [{ action: 'tasks', offset: -1 }, /offset must be an integer/],
    [{ action: 'tasks', offset: 0.5 }, /offset must be an integer/],
    [{ action: 'tasks', limit: 0 }, /limit must be an integer/],
    [{ action: 'tasks', limit: '1' }, /limit must be an integer/],
  ])) {
    assert.throws(() => parseToolArgs(args), pattern);
  }
  const parsed = parseToolArgs({ action: 'tasks', offset: 0, limit: 1, labels: ['ui'] });
  assert.equal(parsed.offset, 0);
  assert.equal(parsed.limit, 1);
  assert.deepEqual(parsed.labels, ['ui']);
});

await test('Pi inbox pages reach notifications past the first server page', async t => {
  const { api, call } = await startWorkspace(t);
  const notifs = Array.from({ length: 201 }, (_, i) => ({ id: `n${i}`, at: i, read: false, text: `Item ${i}` }));
  await api('POST', '/sync', { baseRev: 0, state: { data: { tasks: [], notifs } } });
  const page = await call({ action: 'inbox', offset: 199, limit: 1 });
  assert.match(page.text, /200-200 of 201/);
  assert.equal(page.structuredContent.nextOffset, 200);
  const last = await call({ action: 'inbox', offset: page.structuredContent.nextOffset });
  assert.match(last.text, /201-201 of 201/);
  assert.match(last.text, /Item 0/);
  assert.equal(last.structuredContent.nextOffset, undefined);
});

await test('Pi inbox forwards a default limit of 25 to the server and keeps explicit limits', async t => {
  const { call } = await startWorkspace(t);
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  await call({ action: 'inbox' });
  await call({ action: 'inbox', offset: 10, limit: 5 });
  assert.deepEqual(
    requests.mock.calls.map(c => [expectString(c.arguments[0]), expectString(c.arguments[1])]),
    [
      ['GET', '/inbox?limit=25'],
      ['GET', '/inbox?offset=10&limit=5'],
    ],
  );
});

await test('native gr8r runs workspace actions against the server and attributes changes to the current Pi session', async t => {
  const { api, ctx, call, invoke } = await startWorkspace(t);
  assert.match((await call({ action: 'status' })).text, /connected/);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  assert.match((await call({ action: 'projects' })).text, /AA \[planning\] Alpha/);
  const created = await call({ action: 'task_create', project: 'AA', title: 'Gr8r integration test', subtasks: ['First step', 'Second step'] });
  assert.deepEqual(created.details.keys, ['AA-201']);
  const dependent = await call({ action: 'task_create', project: 'AA', title: 'Follow-up test', deps: ['AA-201'], discoveredFrom: 'AA-201' });
  const listed = await call({ action: 'tasks', project: 'AA', limit: 1 });
  assert.equal(listed.details.count, 2);
  assert.equal(listed.structuredContent.nextOffset, 1);
  assert.match(listed.text, /"offset":1/);
  assert.match((await call({ action: 'tasks', project: 'AA', offset: 1, limit: 1 })).text, /Follow-up test \(blocked by AA-201\)/);
  assert.match((await call({ action: 'tasks', project: 'AA', offset: 20 })).text, /End of 2/);
  assert.match((await call({ action: 'search', query: 'integration test' })).text, /Task AA-201/);

  const claim = await call({ action: 'task_claim', keys: ['AA-201'], ttlMs: 60000 });
  assert.match(claim.text, /pi:Slice worker/);
  const task = expectTask((await api('GET', '/tasks/AA-201'))['task']);
  assert.equal(task.claimedBy, 'pi:Slice worker');
  assert.equal(task.claimedSessionId, ctx.sessionManager.getSessionId());
  assert.equal(expectNumber(task.claimExpiresAt) - expectNumber(task.claimedAt), 60000);
  assert.match((await call({ action: 'task_release', keys: ['AA-201'], status: 'todo' })).text, /Released AA-201 \[todo\]/);
  assert.equal(expectTask((await api('GET', '/tasks/AA-201'))['task']).claimedBy, null);

  const comment = await call({ action: 'comment_add', keys: ['AA-201'], text: 'Need a decision', needsOwner: true });
  const commentMatch = /Posted comment (\S+)/.exec(comment.text);
  assert.ok(commentMatch !== null && commentMatch[1] !== undefined);
  const commentId = commentMatch[1];
  assert.match((await call({ action: 'inbox', project: 'AA', unread: true })).text, /Need a decision/);
  await call({ action: 'comment_update', keys: ['AA-201'], commentId, text: 'Decision made', needsOwner: false });
  const comments = expectArray((await api('GET', '/tasks/AA-201'))['comments']).map(expectComment);
  assert.ok(comments[0]);
  assert.equal(comments[0].text, 'Decision made');
  assert.equal(comments[0].needsOwner, false);
  assert.equal(comments[0].agent, 'pi:Slice worker');
  const override = await call({ action: 'comment_add', keys: ['AA-201'], text: 'Explicit attribution', agent: 'someone-else' });
  assert.deepEqual(override.details.keys, ['AA-201']);
  const fallback = await invoke({ action: 'comment_add', keys: ['AA-201'], text: 'From session ID' }, undefined, {
    sessionManager: { ...ctx.sessionManager, getSessionName: () => undefined },
  });
  assert.equal(fallback.isError, undefined, firstText(fallback));
  const depKey = dependent.details.keys?.[0];
  assert.ok(depKey !== undefined);
  const detail = await call({ action: 'task_view', keys: ['AA-201', depKey] });
  assert.match(detail.text, /\[someone-else\].*Explicit attribution/);
  assert.match(detail.text, /\[pi:27cfbbe8\].*From session ID/);
  assert.match(detail.text, /Spawned follow-ups: AA-202/);

  await call({ action: 'subtask_done', keys: ['AA-201'], targets: ['2'] });
  const subtasks = await call({ action: 'subtask_done', keys: ['AA-201'], all: true });
  assert.match(subtasks.text, /Completed 1 subtask.*2\/2 done/);
  const updated = await call({ action: 'task_update', keys: ['AA-201', 'AA-202'], priority: 'high' });
  assert.deepEqual(updated.details.keys, ['AA-201', 'AA-202']);
  const done = await call({ action: 'task_done', keys: ['AA-201'], commit: 'abc', verified: 'Checked real server' });
  assert.match(done.text, /Unblocked: AA-202 \(Follow-up test\)/);
  assert.equal(expectTask((await api('GET', '/tasks/AA-201'))['task']).receipt?.sessionId, ctx.sessionManager.getSessionId());
  assert.match((await call({ action: 'task_cancel', keys: ['AA-202'] })).text, /AA-202 \[canceled\]/);

  const doc = await call({ action: 'doc_upsert', project: 'AA', title: 'Runbook', body: 'Initial body' });
  const edited = await call({ action: 'doc_upsert', project: 'AA', doc: 'runbook', body: 'New **body**' });
  assert.deepEqual(edited.details.keys, doc.details.keys);
  assert.match((await call({ action: 'doc_view', project: 'AA', doc: 'runbook' })).text, /New \*\*body\*\*/);

  // Concurrent doc_upsert for the same new document resolves atomically on the server without creating deploy-notes-2.
  await Promise.all([
    call({ action: 'doc_upsert', project: 'AA', title: 'Deploy Notes', body: 'Version A' }),
    call({ action: 'doc_upsert', project: 'AA', title: 'Deploy Notes', body: 'Version B' }),
  ]);
  const allDocs = expectArray((await api('GET', '/docs?project=AA'))['docs'])
    .map(expectDoc)
    .filter(d => d.slug.startsWith('deploy-notes'));
  assert.equal(allDocs.length, 1);

  // Search pages past 30 matching tasks without silently dropping task 31.
  for (let i = 0; i < 31; i++) {
    await api('POST', '/tasks', { project: 'AA', title: `Searchable needle ${i}` });
  }
  const searchPage1 = await call({ action: 'search', query: 'Searchable needle' });
  assert.match(searchPage1.text, /\[1-25 of 31\]/);
  const searchPage2 = await call({ action: 'search', query: 'Searchable needle', offset: 25 });
  assert.match(searchPage2.text, /\[26-31 of 31\]/);
});

await test('task receipts show one unchecked result from the returned task without extra reads or implicit completion', async t => {
  const { call, api } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const subtasks = ['Build', `Check\n  rollout ${'🧪'.repeat(100)}`, 'Publish', 'Later'];
  const created = await call({ action: 'task_create', project: 'AA', title: 'Release', subtasks });
  const keys = created.details.keys;
  assert.ok(keys);
  assert.match(created.text, /subtasks 0\/4 · unchecked #1: Build/);
  assert.doesNotMatch(created.text, /Check|Publish|Later/);
  assert.match((await call({ action: 'task_claim', keys })).text, /subtasks 0\/4 · unchecked #1: Build/);
  const marked = await call({ action: 'subtask_done', keys, targets: ['1', 'Publish'] });
  assert.match(marked.text, /Completed 2 subtasks .*2\/4 done\) · rev \d+ · unchecked #2: Check rollout 🧪+…$/u);
  assert.doesNotMatch(marked.text, /Build|Publish|Later|\n|\p{Surrogate}/u);
  assert.ok(marked.text.length < 160);
  const milestone = await call({ action: 'task_update', keys, verified: 'Build and publish passed' });
  assert.match(milestone.text, /AA-201 \[progress\] Release · subtasks 2\/4 · rev \d+ · unchecked #2: Check rollout/);
  const done = await call({ action: 'task_done', keys });
  assert.match(done.text, /AA-201 \[done\] Release · subtasks 2\/4 · rev \d+ · unchecked #2: Check rollout/);
  assert.deepEqual(
    requests.mock.calls.map(c => expectString(c.arguments[0])),
    ['POST', 'POST', 'GET', 'PATCH', 'PATCH', 'PATCH', 'PATCH'],
  );
  const task = expectTask((await api('GET', '/tasks/AA-201'))['task']);
  assert.equal(task.status, 'done');
  assert.deepEqual(
    task.subtasks.map(s => s.done),
    [true, false, true, false],
  );
  assert.deepEqual(
    Object.keys(marked.details).sort((a, b) => a.localeCompare(b)),
    ['action', 'apiBase', 'count', 'keys', 'rev'],
  );
});

await test('parallel completion receipts show which checklist is newer when the second call commits first', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const created = await call({ action: 'task_create', project: 'AA', title: 'Release', subtasks: ['Build', 'Publish', 'Verify'] });
  const keys = created.details.keys;
  assert.ok(keys);
  await call({ action: 'subtask_done', keys, targets: ['1', '2'] });

  // Pi presents results in call order. Hold only the final subtask write until the close commits.
  /** @type {PromiseWithResolvers<void>} */
  const closed = Promise.withResolvers();
  /**
   * @this {Gr8rClient}
   * @param {string} method
   * @param {string} reqPath
   * @param {unknown} [body]
   * @param {AbortSignal} [signal]
   */
  async function delayedRequest(method, reqPath, body, signal) {
    if (reqPath.includes('/subtasks/')) {
      await closed.promise;
    }
    /** @type {unknown} */
    const res = await originalGr8rRequest.call(this, method, reqPath, body, signal);
    return res;
  }
  const requests = t.mock.method(Gr8rClient.prototype, 'request', delayedRequest);
  const [marked, done] = await Promise.all([
    call({ action: 'subtask_done', keys, targets: ['3'] }),
    call({ action: 'task_done', keys }).finally(() => {
      closed.resolve();
    }),
  ]);
  assert.equal(requests.mock.callCount(), 3);
  const markedRev = expectNumber(marked.details.rev);
  const doneRev = expectNumber(done.details.rev);
  assert.ok(markedRev > doneRev);
  assert.equal(marked.text, `Completed 1 subtask on AA-201 (3/3 done) · rev ${markedRev}.`);
  assert.equal(done.text, `Updated 1 task.\nAA-201 [done] Release · subtasks 2/3 · rev ${doneRev} · unchecked #3: Verify`);
});

await test('batch closures keep unchecked items with their own task and stay quiet for one-offs and completed lists', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  /**
   * @param {string} title
   * @param {string[]} [subtasks]
   */
  const create = (title, subtasks) => call({ action: 'task_create', project: 'AA', title, subtasks });
  const one = await create('One-off');
  assert.doesNotMatch(one.text, /subtasks|unchecked/);
  await create('Ready', ['Check']);
  await create('Deferred', ['Run audit']);
  await create('Follow-up', ['Notify']);
  const complete = await call({ action: 'subtask_done', keys: ['AA-202'], all: true });
  assert.match(complete.text, /1\/1 done\) · rev \d+\.$/);
  const batch = await call({ action: 'task_update', keys: ['AA-201', 'AA-202', 'AA-203', 'AA-204'], status: 'done' });
  const rev = expectNumber(batch.details.rev);
  assert.deepEqual(batch.text.split('\n'), [
    'Updated 4 tasks.',
    'AA-201 [done] One-off',
    'AA-202 [done] Ready',
    `AA-203 [done] Deferred · subtasks 0/1 · rev ${rev - 1} · unchecked #1: Run audit`,
    `AA-204 [done] Follow-up · subtasks 0/1 · rev ${rev} · unchecked #1: Notify`,
  ]);
});

await test('search shows the matching comment passage on its own page', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const { details } = await call({ action: 'task_create', project: 'AA', title: 'Needle in title', description: 'Needle in description' });
  const text = `${'🧪'.repeat(200)}\nBefore NEEDLE after ${'z'.repeat(300)}`;
  await call({ action: 'comment_add', keys: details.keys, text });
  const args = { action: 'search', query: 'needle', limit: 1 };
  const first = await call(args);
  assert.match(first.text, /^Task AA-201 \[todo\] Needle in title$/m);
  assert.equal(first.structuredContent.nextOffset, 1);
  const second = await call({ ...args, offset: first.structuredContent.nextOffset });
  assert.equal(second.structuredContent.nextOffset, undefined);
  assert.equal(second.details.count, 2);
  assert.deepEqual(second.details.keys, details.keys);
  const [, line] = second.text.split('\n');
  assert.ok(line !== undefined);
  assert.match(line, /^Comment \S+ on AA-201: ….*Before NEEDLE after .*…$/);
  assert.ok(line.isWellFormed());
  const snippet = line.split(': ')[1];
  assert.ok(snippet !== undefined);
  assert.ok(snippet.length <= 160);
});

await test('search locates the literal passage before folding whitespace for display', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const { details } = await call({ action: 'task_create', project: 'AA', title: 'Error  code follow-up' });
  await api('POST', '/github/pull-requests', { repo: 'owner/repo', number: 12, title: 'Restore error code (AA-201)' });
  const text = `Not the error\ncode. ${'x'.repeat(300)}\n\nActual error code.`;
  await call({ action: 'comment_add', keys: details.keys, text });
  const result = await call({ action: 'search', query: 'error code' });
  assert.match(result.text, /owner\/repo#12: Restore error code/);
  assert.match(result.text, /Comment \S+ on AA-201: ….*Actual error code\./);
  assert.doesNotMatch(result.text, /Not the error/);
  const early = await call({ action: 'search', query: 'error\ncode' });
  assert.match(early.text, /Comment \S+ on AA-201: Not the error code\./);
  assert.doesNotMatch(early.text, /Actual error code/);
});

await test('search shows a relevant excerpt when a multi-word query matches across fields', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await call({
    action: 'doc_upsert',
    project: 'AA',
    slug: 'deploy-guide',
    title: `Guide ${'x'.repeat(200)} deploy checklist`,
    body: 'Remember rollback steps.',
  });
  const result = await call({ action: 'search', query: 'deploy rollback' });
  assert.match(result.text, /Doc AA\/deploy-guide: .* — body: Remember rollback steps\.$/m);
});

await test('search uses original text offsets when lowercasing expands a character', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const { details } = await call({ action: 'task_create', project: 'AA', title: 'Follow-up' });
  const text = `${'İ'.repeat(200)}needle${'🧪'.repeat(200)}`;
  await call({ action: 'comment_add', keys: details.keys, text });
  const result = await call({ action: 'search', query: 'NEEDLE' });
  assert.match(expectString(result.structuredContent.text), /…İ+needle🧪+…$/u);
});

await test('search adds the matching description without replacing the task title, status or blockers', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await call({ action: 'task_create', project: 'AA', title: 'Prerequisite' });
  const description = `${'x'.repeat(300)}\n\nResolved **error** code C++`;
  await call({ action: 'task_create', project: 'AA', title: 'Follow-up', deps: ['AA-201'], description });
  const result = await call({ action: 'search', query: 'ERROR CODE C++' });
  assert.match(result.text, /^Task AA-202 \[todo\] Follow-up \(blocked by AA-201\) — ….*Resolved error code C\+\+$/m);
  assert.deepEqual(result.details.keys, ['AA-202']);
});

await test('search identifies the matching linked pull request when the task itself does not mention the query', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await call({ action: 'task_create', project: 'AA', title: 'Follow-up' });
  await api('POST', '/github/pull-requests', { repo: 'owner/repo', number: 12, title: 'Restore previews (AA-201)', headRef: 'fix/snippets' });
  /** @param {string} query */
  const search = async query => (await call({ action: 'search', query })).text;
  assert.match(await search('previews'), /^Task AA-201 \[review\] Follow-up — owner\/repo#12: Restore previews \(AA-201\)$/m);
  assert.match(await search('snippets'), /owner\/repo#12: fix\/snippets/);
  assert.match(await search('repo#12'), /Follow-up — owner\/repo#12$/m);
});

await test('doc_upsert targets a normalized explicit slug, never a matching title', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  /** @param {Record<string, unknown>} fields */
  const upsert = fields => call({ action: 'doc_upsert', project: 'AA', ...fields });
  const original = await upsert({ title: 'Release', slug: 'temporary', body: 'Original' });
  const release = await upsert({ title: 'Final', slug: 'release', body: 'Published' });
  assert.notDeepEqual(release.details.keys, original.details.keys);
  const draft = await upsert({ title: 'Draft', slug: 'Deploy Notes' });
  const edited = await upsert({ title: 'Revised', slug: 'Deploy Notes' });
  assert.deepEqual(edited.details.keys, draft.details.keys);
  const renamed = await upsert({ doc: 'temporary', slug: 'archive' });
  assert.deepEqual(renamed.details.keys, original.details.keys);
  assert.match((await call({ action: 'doc_view', doc: 'archive' })).text, /Original/);
});

await test('document upserts enforce project scope for exact object IDs', async t => {
  const { api, client } = await startWorkspace(t);
  for (const key of ['AA', 'BB']) {
    await api('POST', '/projects', { name: key, key });
  }
  const created = await api('POST', '/docs', { project: 'AA', title: 'Notes', body: 'Keep' });
  const doc = expectDoc(created['doc']);
  const rev = expectNumber(created['rev']);
  const edit = { doc: { id: doc.id }, project: 'BB', body: 'Wrong project' };
  await assert.rejects(client.request('PUT', '/docs', edit), { status: 404 });
  await assert.rejects(client.request('PUT', '/docs', { ...edit, title: 'Rename' }), { status: 404 });
  const saved = await api('GET', `/docs/${doc.id}`);
  assert.equal(saved['rev'], rev);
  assert.equal(expectDoc(saved['doc']).bodyMarkdown, 'Keep');
  const updated = await api('PUT', '/docs', { ...edit, project: 'AA', body: 'Edited' });
  assert.equal(expectDoc(updated['doc']).id, doc.id);
  assert.equal(expectDoc(updated['doc']).bodyMarkdown, 'Edited');
});

await test('invalid explicit slugs never select the generated doc fallback', async t => {
  const { api, client, call, invoke } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const fields = { action: 'doc_upsert', project: 'AA', title: '!!!', body: 'Keep' };
  const original = await call(fields);
  for (const slug of ['!!!', '  ', '']) {
    const result = await invoke({ ...fields, title: 'New', body: 'Overwrite', slug });
    assert.equal(result.isError, true, `accepted slug ${JSON.stringify(slug)}`);
    assert.match(firstText(result), /slug/);
  }
  await assert.rejects(client.request('PUT', '/docs', { doc: 'doc', slug: '---' }), { status: 400 });
  const listed = await api('GET', '/docs?project=AA');
  assert.equal(listed['rev'], original.details.rev);
  assert.deepEqual(
    expectArray(listed['docs']).map(item => {
      const d = expectDoc(item);
      return [d.slug, d.bodyMarkdown];
    }),
    [['doc', 'Keep']],
  );
});

await test('task batches process a task once across ID, key and case aliases, including moves', async t => {
  const { api, call } = await startWorkspace(t);
  for (const key of ['AA', 'BB']) {
    await api('POST', '/projects', { name: key, key });
  }
  const task = expectTask((await api('POST', '/tasks', { project: 'AA', title: 'First' }))['task']);
  const keys = [task.id, task.key, task.key.toLowerCase()];
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const result = await call({ action: 'task_update', keys, comment: 'Once', appendDescription: 'Once' });
  assert.equal(requests.mock.callCount(), 1);
  assert.deepEqual(requests.mock.calls[0]?.arguments.slice(0, 2), ['PATCH', '/tasks']);
  assert.equal(result.details.count, 1);
  assert.match(result.text, /Updated 1 task\./);
  const updated = await api('GET', `/tasks/${task.id}`);
  assert.equal(expectArray(updated['comments']).length, 1);
  assert.equal(expectTask(updated['task']).descMarkdown, 'Once');
  assert.equal((await call({ action: 'task_view', keys })).details.count, 1);
  assert.deepEqual((await call({ action: 'task_update', keys, project: 'BB' })).details.keys, ['BB-201']);
});

await test('an exact ID beats another task’s current or previous key, including before a batch failure', async t => {
  const { api, call, invoke } = await startWorkspace(t);
  for (const key of ['AA', 'BB']) {
    await api('POST', '/projects', { name: key, key });
  }
  const first = expectTask((await api('POST', '/tasks', { project: 'AA', title: 'First' }))['task']);
  const second = expectTask((await api('POST', '/tasks', { project: 'AA', title: 'Second', id: first.key.toLowerCase() }))['task']);
  const keys = [first.id, second.id, first.key];
  const expected = [first.key, second.key];
  assert.deepEqual((await call({ action: 'task_view', keys })).details.keys, expected);
  const partial = await invoke({ action: 'task_update', keys: [...keys, 'missing'], comment: 'Once' });
  assert.equal(partial.isError, true);
  assert.deepEqual(partial.details.keys, expected);
  assert.equal(partial.details.count, 2);
  for (const id of [first.id, second.id]) {
    assert.equal(expectArray((await api('GET', `/tasks/${id}`))['comments']).length, 1);
  }
  const moved = await call({ action: 'task_update', keys, project: 'BB' });
  assert.deepEqual(moved.details.keys, ['BB-201', 'BB-202']);
});

await test('task and doc paging advances through blank lines and stops at the end', async t => {
  const { api, call } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await call({ action: 'task_create', project: 'AA', title: 'First', description: 'Description' });
  const task = await call({ action: 'task_view', keys: ['AA-201'], limit: 1, offset: 3 });
  assert.equal(task.structuredContent.nextOffset, 4);
  const view = { action: 'doc_view', doc: 'notes', limit: 1 };
  await call({ action: 'doc_upsert', project: 'AA', title: 'Notes', body: 'first\n\nnext\n' });
  const blank = await call({ ...view, offset: 1 });
  assert.equal(blank.structuredContent.nextOffset, 2);
  assert.match((await call({ ...view, offset: blank.structuredContent.nextOffset })).text, /next/);
  assert.equal((await call({ ...view, offset: 3 })).structuredContent.nextOffset, undefined);
  await call({ action: 'doc_upsert', doc: 'notes', body: '' });
  assert.equal((await call(view)).structuredContent.nextOffset, undefined);
});

await test('a long committed prefix never hides the first batch error', async t => {
  const { api, invoke } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const tasks = Array.from({ length: 65 }, (_, i) => ({ title: `Item ${i}` }));
  const created = await api('POST', '/tasks', { project: 'AA', tasks });
  const keys = expectArray(created['tasks']).map(item => expectTask(item).key);
  const partial = await invoke({ action: 'task_update', keys: [...keys, 'AA-999'], priority: 'high' });
  assert.equal(partial.isError, true);
  assert.deepEqual(partial.details.keys, keys);
  assert.match(firstText(partial), /Stopped at AA-999: Task not found: AA-999\n65 change\(s\) applied: AA-201/);
});

await test('native gr8r distinguishes an archived project from a newly created task', async t => {
  const { api, call, invoke } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await api('PATCH', '/projects/AA', { archived: true });
  const created = await call({ action: 'task_create', project: 'AA', title: 'New work' });
  const { keys, rev } = created.details;
  const claim = await invoke({ action: 'task_claim', keys, force: true });
  assert.equal(claim.isError, true);
  assert.match(firstText(claim), /AA-201.*project AA is archived/i);
  assert.doesNotMatch(firstText(claim), /archived task|gr8r search|connectivity/i);
  const view = await call({ action: 'task_view', keys });
  assert.equal(view.details.rev, rev);
  for (const result of [created, view, await call({ action: 'tasks', project: 'AA' })]) {
    assert.match(result.text, /project archived/);
    assert.doesNotMatch(result.text, /task archived/);
  }
  assert.match((await call({ action: 'projects', archived: true })).text, /AA .*archived/);
  const task = expectTask((await api('GET', '/tasks/AA-201'))['task']);
  assert.equal(task.projectArchived, true);
  assert.ok(task.archived !== true);
  assert.equal(task.claimedBy, null);
  await api('PATCH', '/projects/AA', { archived: false });
  assert.doesNotMatch((await call({ action: 'task_claim', keys })).text, /archived/);
});

await test('native gr8r identifies an archived task without blaming its active project', async t => {
  const { api, call, invoke } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const { details } = await call({ action: 'task_create', project: 'AA', title: 'First' });
  await api('PATCH', '/tasks/AA-201', { archived: true });
  const claim = await invoke({ action: 'task_claim', keys: details.keys });
  assert.equal(claim.isError, true);
  assert.match(firstText(claim), /archived task AA-201/);
  assert.doesNotMatch(firstText(claim), /project AA|gr8r search|connectivity/i);
  const view = await call({ action: 'task_view', keys: details.keys });
  assert.match(view.text, /task archived/);
  assert.doesNotMatch(view.text, /project archived/);
});

await test('native gr8r failures reject through codemode and report which batch changes applied', async t => {
  const { api, invoke, tool } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await api('POST', '/tasks', { project: 'AA', title: 'First', subtasks: ['Deferred audit'] });
  await api('POST', '/tasks', { project: 'AA', title: 'Second' });

  const missing = await invoke({ action: 'task_view', keys: ['AA-999'] });
  assert.equal(missing.isError, true);
  assert.match(firstText(missing), /Task not found.*AA-999/);
  assert.match(firstText(missing), /gr8r search/);

  const invalid = await invoke({ action: 'task_create', project: 'AA', ttlMs: 1000 });
  assert.equal(invalid.isError, true);
  assert.match(firstText(invalid), /ttlMs does not apply to task_create/);
  const { createCodemodeExtension, createEventBus, ModelRegistry, ModelRuntime, SessionManager, SettingsManager } =
    await import('@earendil-works/pi-coding-agent');
  const modelDir = await mkdtemp(join(tmpdir(), 'gr8r-codemode-models-'));
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, authPath: join(modelDir, 'auth.json'), refreshOnCreate: true });
  t.after(async () => {
    await modelRuntime.dispose();
    await rm(modelDir, { recursive: true, force: true });
  });
  const settings = SettingsManager.inMemory().getSettings();
  const unused = () => assert.fail('Unexpected ExtensionAPI call in codemode test');
  /** @type {PiToolDefinition | undefined} */
  let codemode;
  /** @type {import('@earendil-works/pi-coding-agent').ToolInfo} */
  const toolInfo = {
    ...tool,
    description: tool.description ?? '',
    sourceInfo: { path: '', source: 'extension', scope: 'temporary', origin: 'top-level' },
  };
  /** @type {import('@earendil-works/pi-coding-agent').ExtensionAPI} */
  const extensionApi = {
    on: () => () => {},
    registerTool: definition => {
      codemode = definition;
    },
    registerCommand: unused,
    registerShortcut: unused,
    registerFlag: unused,
    getFlag: unused,
    registerMessageRenderer: unused,
    registerMarkdownTransformer: unused,
    registerEntryRenderer: unused,
    registerToolRenderer: unused,
    sendMessage: unused,
    sendUserMessage: unused,
    appendEntry: unused,
    appendUsage: unused,
    setSessionName: unused,
    getSessionName: () => undefined,
    setLabel: unused,
    exec: unused,
    getActiveTools: () => [],
    getAllTools: () => [toolInfo],
    registerPendingNamespace: unused,
    getPendingNamespaces: () => [],
    getSettings: () => settings,
    setActiveTools: unused,
    getCommands: () => [],
    setModel: unused,
    getThinkingLevel: unused,
    setThinkingLevel: unused,
    registerProvider: unused,
    unregisterProvider: unused,
    registerMcpServer: unused,
    unregisterMcpServer: unused,
    getMcpServers: () => [],
    registerVirtualModel: unused,
    unregisterVirtualModel: unused,
    events: createEventBus(),
  };
  await createCodemodeExtension({ models: false })(extensionApi);
  assert.ok(codemode);
  /** @type {unknown} */
  const rawAgentParams = tool.parameters;
  assert.ok(isRecord(rawAgentParams));
  /** @type {import('@earendil-works/pi-agent-core').AgentTool} */
  const agentTool = {
    name: tool.name,
    label: tool.label,
    description: tool.description ?? '',
    parameters: rawAgentParams,
    execute: async (id, args, signal, onUpdate) => expectToolResult(await tool.execute(id, args, signal, onUpdate)),
  };
  const blankTheme = await createBlankTheme();
  /** @type {import('@earendil-works/pi-coding-agent').ExtensionUIContext} */
  const unusedUi = {
    select: unused,
    confirm: unused,
    input: unused,
    notify: unused,
    onTerminalInput: unused,
    setStatus: unused,
    setWorkingMessage: unused,
    setWorkingVisible: unused,
    setWorkingIndicator: unused,
    setHiddenThinkingLabel: unused,
    addAutocompleteProvider: unused,
    setWidget: unused,
    setFooter: unused,
    setHeader: unused,
    setTitle: unused,
    custom: unused,
    pasteToEditor: unused,
    setEditorText: unused,
    getEditorText: unused,
    editor: unused,
    setEditorComponent: unused,
    getEditorComponent: unused,
    theme: blankTheme,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: unused,
    getToolsExpanded: () => false,
    setToolsExpanded: unused,
  };
  /** @type {ToolResult | undefined} */
  let partial;
  /** @type {import('@earendil-works/pi-coding-agent').ExtensionToolContext} */
  const codemodeCtx = {
    ui: unusedUi,
    mode: 'print',
    hasUI: false,
    cwd: process.cwd(),
    sessionManager: SessionManager.inMemory(),
    modelRegistry: new ModelRegistry(modelRuntime),
    model: undefined,
    scopedModels: [],
    isIdle: () => true,
    isProjectTrusted: () => true,
    signal: undefined,
    abort: unused,
    hasPendingMessages: () => false,
    shutdown: unused,
    getContextUsage: () => undefined,
    compact: unused,
    getSystemPrompt: () => '',
    tools: [agentTool],
    executeTool: async (name, args, options) => {
      assert.equal(name, 'gr8r');
      partial = await invoke(args, options?.signal);
      /** @type {import('@earendil-works/pi-ai').JsonObject} */
      const toolArgs = {};
      if (isRecord(args)) {
        for (const [key, value] of Object.entries(args)) {
          if (isJsonValue(value)) {
            toolArgs[key] = value;
          }
        }
      }
      return {
        toolCall: { type: 'toolCall', id: 'gr8r-batch/1', name: 'gr8r', arguments: toolArgs },
        result: partial,
        isError: partial.isError === true,
      };
    },
  };
  const script = expectToolResult(
    await codemode.execute(
      'gr8r-batch',
      {
        code: `
        try {
          await tools.gr8r({ action: "task_done", keys: ["AA-201", "AA-999", "AA-202"] });
          return "Unexpected success";
        } catch (error) {
          return error.message;
        }
      `,
      },
      new AbortController().signal,
      undefined,
      codemodeCtx,
    ),
  );
  assert.notEqual(script.isError, true, JSON.stringify(script));
  assert.match(script.content.map(part => part.text).join('\n'), /1 change\(s\) applied: AA-201/);
  assert.ok(partial);
  assert.equal(partial.isError, true);
  assert.deepEqual(partial.details.keys, ['AA-201']);
  assert.equal(partial.details.count, 1);
  assert.match(firstText(partial), /applied: AA-201.*\n.*task_view/);
  const task = expectTask((await api('GET', '/tasks/AA-201'))['task']);
  assert.equal(task.status, 'done');
  assert.equal(task.subtasks[0]?.done, false);
  assert.equal(expectTask((await api('GET', '/tasks/AA-202'))['task']).status, 'todo');
});

await test('native gr8r cancels before sending, aborts an in-flight HTTP request, and identifies an uncertain write', { timeout: 5000 }, async t => {
  const { api, invoke } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await api('POST', '/tasks', { project: 'AA', title: 'Before' });
  const cancelled = await invoke({ action: 'task_update', keys: ['AA-201'], title: 'Never sent' }, AbortSignal.abort());
  assert.equal(cancelled.isError, true);
  assert.match(firstText(cancelled), /Cancelled/);
  assert.equal(expectTask((await api('GET', '/tasks/AA-201'))['task']).title, 'Before');

  const controller = new AbortController();
  /** @type {PromiseWithResolvers<Record<string, unknown>>} */
  const reached = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const socketClosed = Promise.withResolvers();
  const proxy = http.createServer((req, res) => {
    res.on('close', () => {
      socketClosed.resolve();
    });
    const handle = async () => {
      /** @type {Buffer[]} */
      const chunks = [];
      for await (const rawChunk of req) {
        /** @type {unknown} */
        const chunk = rawChunk;
        if (chunk instanceof Uint8Array) {
          chunks.push(Buffer.from(chunk));
        } else {
          chunks.push(Buffer.from(expectString(chunk)));
        }
      }
      const method = req.method ?? 'GET';
      const reqUrl = req.url ?? '/';
      /** @type {unknown} */
      const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const result = await api(method, reqUrl.slice('/api'.length), parsedBody);
      reached.resolve(result);
      // The real server committed, but the client has not received a response.
    };
    handle().catch((/** @type {unknown} */ err) => {
      reached.reject(err);
      res.destroy(err instanceof Error ? err : new Error(String(err)));
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => {
    proxy.closeAllConnections();
    return new Promise(resolve => {
      proxy.close(() => {
        resolve(undefined);
      });
    });
  });
  const addr = proxy.address();
  assert.ok(addr !== null && typeof addr === 'object');
  process.env['GR8R_URL'] = `http://127.0.0.1:${addr.port}`;
  const inFlight = invoke({ action: 'task_update', keys: ['AA-201'], title: 'Committed without response' }, controller.signal);
  assert.equal(expectTask((await reached.promise)['task']).title, 'Committed without response');
  controller.abort();
  const interrupted = await inFlight;
  await socketClosed.promise;
  assert.equal(interrupted.isError, true);
  assert.match(firstText(interrupted), /Cancelled.*\n.*unknown outcome.*\n.*task_view/);
});

await test('native gr8r caps large tool replies and provides the full text and a continuation', async t => {
  const { api, call, emit } = await startWorkspace(t);
  await api('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const body = '🧪'.repeat(17000);
  await api('POST', '/docs', { project: 'AA', title: 'Long line', bodyMarkdown: body });
  const args = { action: 'doc_view', project: 'AA', doc: 'long-line' };
  const result = await call(args);
  assert.ok(Buffer.byteLength(result.text) <= 50 * 1024);
  assert.ok(result.text.split('\n').length <= 2000);
  const savedMatch = /Full output: (.+?result\.txt)\./.exec(result.text);
  assert.ok(savedMatch !== null && savedMatch[1] !== undefined);
  const saved = savedMatch[1];
  assert.equal((await readFile(saved, 'utf8')).split('\n')[1], body);
  const offsetMatch = /"offset":(\d+)/.exec(result.text);
  assert.ok(offsetMatch !== null && offsetMatch[1] !== undefined);
  const offset = Number(offsetMatch[1]);
  assert.ok(offset > 0);
  assert.match((await call({ ...args, offset })).text, /\[2-3 of 3\]/);

  // A failed removal must not skip another output or leave stale paths for a later shutdown.
  const secondMatch = /Full output: (.+?result\.txt)\./.exec((await call(args)).text);
  assert.ok(secondMatch !== null && secondMatch[1] !== undefined);
  const second = secondMatch[1];
  const originalRm = rm;
  const failure = new Error('busy');
  const remove = t.mock.method(fs, 'rm', async (/** @type {import('node:fs').PathLike} */ dir, /** @type {import('node:fs').RmOptions | undefined} */ opts) => {
    if (join(String(dir), 'result.txt') === saved) {
      throw failure;
    }
    return originalRm(dir, opts);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(emit('session_shutdown'), err => {
      assert.ok(err instanceof AggregateError);
      assert.deepEqual(err.errors, [failure]);
      return true;
    });
    await assert.rejects(readFile(second), { code: 'ENOENT' });
    await emit('session_shutdown');
    assert.equal(remove.mock.callCount(), 2);
  } finally {
    remove.mock.restore();
    syncBuiltinESMExports();
    await rm(dirname(saved), { recursive: true, force: true });
  }
});

const execFileAsync = promisify(execFile);

await test('gr8r extension defers its action executor and never loads the CLI entry point', async () => {
  const extensionUrl = new URL('../../extensions/gr8r.js', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    import { registerHooks } from 'node:module';
    const loaded = [];
    registerHooks({
      resolve(specifier, context, next) {
        const res = next(specifier, context);
        if (
          res.url.endsWith('/extensions/gr8r-actions.js') ||
          res.url.endsWith('/extensions/gr8r-action-core.js') ||
          res.url.endsWith('/cli/gr8r.js') ||
          res.url.includes('/src/core/domain/')
        ) {
          loaded.push(res.url);
        }
        return res;
      },
    });
    const { default: gr8rExtension } = await import(${JSON.stringify(extensionUrl)});
    ${register.toString()}
    const { emit, tool } = register();
    const ctx = {
      sessionManager: {
        getBranch: () => [],
        getSessionId: () => 'session-1',
        getSessionName: () => 'tester',
      },
      ui: { notify: () => {} },
    };
    await emit('session_start', { type: 'session_start', reason: 'startup' }, ctx);
    await emit('session_tree', {}, ctx);
    await emit('agent_settled', {}, ctx);
    const beforeExecute = [...loaded];
    await tool.execute('call-1', { action: 'unknown_action' }, undefined, undefined, ctx);
    const afterExecute = [...loaded];
    process.stdout.write(JSON.stringify({ beforeExecute, afterExecute }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script]);
  const parsed = expectRecord(JSON.parse(stdout));
  const beforeExecute = expectStringArray(parsed['beforeExecute']);
  const afterExecute = expectStringArray(parsed['afterExecute']);
  assert.deepEqual(beforeExecute, []);
  assert.ok(afterExecute.some(url => url.endsWith('/extensions/gr8r-actions.js')));
  assert.ok(afterExecute.some(url => url.endsWith('/extensions/gr8r-action-core.js')));
  assert.ok(!afterExecute.some(url => url.endsWith('/cli/gr8r.js')));
  assert.ok(afterExecute.some(url => url.endsWith('/src/core/domain/query.js')));
});

await test('non-JSON HTTP 200 HTML response and malformed or whitespace confirmations reject with outcomeUnknown', async t => {
  const htmlServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>Proxy auth page</body></html>');
  });
  htmlServer.listen(0, '127.0.0.1');
  await once(htmlServer, 'listening');
  t.after(
    () =>
      new Promise(resolve => {
        htmlServer.closeAllConnections();
        htmlServer.close(() => {
          resolve(undefined);
        });
      }),
  );
  const addr = htmlServer.address();
  assert.ok(addr !== null && typeof addr === 'object');
  const prevUrl = process.env['GR8R_URL'];
  const prevToken = process.env['GR8R_TOKEN'];
  const prevConfig = process.env['GR8R_CONFIG'];
  process.env['GR8R_URL'] = `http://127.0.0.1:${String(addr.port)}`;
  process.env['GR8R_TOKEN'] = 'test-token';
  process.env['GR8R_CONFIG'] = '/dev/null';
  t.after(() => {
    if (prevUrl === undefined) {
      delete process.env['GR8R_URL'];
    } else {
      process.env['GR8R_URL'] = prevUrl;
    }
    if (prevToken === undefined) {
      delete process.env['GR8R_TOKEN'];
    } else {
      process.env['GR8R_TOKEN'] = prevToken;
    }
    if (prevConfig === undefined) {
      delete process.env['GR8R_CONFIG'];
    } else {
      process.env['GR8R_CONFIG'] = prevConfig;
    }
  });

  const { tool, emit } = register();
  t.after(() => emit('session_shutdown'));
  const ctx = {
    sessionManager: {
      getSessionId: () => 'html-session',
      getSessionName: () => 'tester',
    },
  };
  const created = expectToolResult(await tool.execute('call-html', { action: 'task_create', project: 'AA', title: 'Should fail' }, undefined, undefined, ctx));
  assert.equal(created.isError, true);
  assert.equal(created.details.count, 0);
  assert.equal(created.structuredContent, undefined);
  assert.match(firstText(created), /Invalid JSON response.*HTTP 200/);
  assert.match(firstText(created), /unknown outcome/);
  assert.match(firstText(created), /action "tasks" or "search"/);
  assert.doesNotMatch(firstText(created), /action "task_view"/);
  assert.doesNotMatch(firstText(created), /Created \[\]/);

  /**
   * @param {unknown} response
   * @returns {import('../../extensions/gr8r-action-core.js').Gr8rActionClient}
   */
  const mockClient = response => ({
    apiBase: 'http://127.0.0.1:9999/api',
    agent: 'pi:tester',
    sessionId: 'mock-session',
    request: async () => response,
    taskViews: async () => [],
    async *patchTasks() {
      if (isRecord(response)) {
        yield response;
      }
    },
    markSubtasksDone: async () => ({
      rev: isRecord(response) ? response['rev'] : undefined,
      task: isRecord(response) && isRecord(response['task']) ? response['task'] : {},
      results: [],
    }),
  });

  const malformedCases = [
    { args: { action: 'task_create', project: 'AA', title: 'Whitespace key' }, response: { rev: 1, task: { key: '   ' } } },
    { args: { action: 'task_create', project: 'AA', title: 'Missing rev' }, response: { rev: '1', task: { key: 'AA-1' } } },
    { args: { action: 'comment_add', keys: ['AA-1'], text: 'Hello' }, response: { rev: 2, comment: { id: '  ', taskKey: 'AA-1' } } },
    { args: { action: 'comment_add', keys: ['AA-1'], text: 'Hello' }, response: { rev: 2, comment: { id: 'c1', taskKey: '\t ' } } },
    { args: { action: 'doc_upsert', project: 'AA', title: 'Doc', body: 'hi' }, response: { rev: 3, doc: { id: '   ' } } },
    { args: { action: 'subtask_done', keys: ['AA-1'], all: true }, response: { rev: 4, task: { key: '  ' } } },
  ];
  for (const item of malformedCases) {
    await assert.rejects(
      executeGr8rAction(item.args, mockClient(item.response), () => {}),
      err => {
        assert.ok(err instanceof Error);
        assert.equal('outcomeUnknown' in err ? err.outcomeUnknown : undefined, true);
        return true;
      },
    );
  }
});
