import assert from 'node:assert/strict';
import test from 'node:test';
import { Gr8rClient } from '../../cli/client.js';
import {
  expectArray,
  expectDoc,
  expectNumber,
  expectRecord,
  expectString,
  expectTask,
  firstText,
  originalGr8rRequest,
  startWorkspace,
} from './extension-harness.js';

await test('native gr8r runs workspace actions against the server and attributes changes to the current Pi session', async t => {
  const { api, ctx, call, invoke } = await startWorkspace(t, { projects: ['AA'] });
  assert.match((await call({ action: 'status' })).text, /connected/);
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
  const firstComment = expectRecord(expectArray((await api('GET', '/tasks/AA-201'))['comments'])[0]);
  assert.equal(firstComment['text'], 'Decision made');
  assert.equal(firstComment['needsOwner'], false);
  assert.equal(firstComment['agent'], 'pi:Slice worker');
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
});

await test('Pi inbox uses a default page size of 25 and reaches notifications past the first server page', async t => {
  const { api, call } = await startWorkspace(t);
  const notifs = Array.from({ length: 201 }, (_, i) => ({ id: `n${i}`, at: i, read: false, text: `Item ${i}` }));
  await api('POST', '/sync', { baseRev: 0, state: { data: { tasks: [], notifs } } });
  const first = await call({ action: 'inbox' });
  assert.match(first.text, /1-25 of 201/);
  assert.equal(first.structuredContent.nextOffset, 25);
  const page = await call({ action: 'inbox', offset: 199, limit: 1 });
  assert.match(page.text, /200-200 of 201/);
  assert.equal(page.structuredContent.nextOffset, 200);
  const last = await call({ action: 'inbox', offset: page.structuredContent.nextOffset });
  assert.match(last.text, /201-201 of 201/);
  assert.match(last.text, /Item 0/);
  assert.equal(last.structuredContent.nextOffset, undefined);
});

await test('task and doc paging advances through blank lines and stops at the end', async t => {
  const { call } = await startWorkspace(t, { projects: ['AA'] });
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

await test('task receipts show one unchecked item without extra reads or implicit completion, and scope batch closures', async t => {
  const { call, api } = await startWorkspace(t, { projects: ['AA'] });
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
    requests.mock.calls.filter(c => expectString(c.arguments[0]) === 'GET').map(c => expectString(c.arguments[1])),
    ['/tasks/AA-201'],
  );
  const task = expectTask((await api('GET', '/tasks/AA-201'))['task']);
  assert.equal(task.status, 'done');
  assert.deepEqual(
    task.subtasks.map(s => s.done),
    [true, false, true, false],
  );

  // Batch closures keep unchecked items with their own task and stay quiet for one-offs and completed lists.
  /** @param {string} title @param {string[]} [items] */
  const create = (title, items) => call({ action: 'task_create', project: 'AA', title, subtasks: items });
  const one = await create('One-off');
  assert.doesNotMatch(one.text, /subtasks|unchecked/);
  await create('Ready', ['Check']);
  await create('Deferred', ['Run audit']);
  await create('Follow-up', ['Notify']);
  const complete = await call({ action: 'subtask_done', keys: ['AA-203'], all: true });
  assert.match(complete.text, /1\/1 done\) · rev \d+\.$/);
  const batch = await call({ action: 'task_update', keys: ['AA-202', 'AA-203', 'AA-204', 'AA-205'], status: 'done' });
  const rev = expectNumber(batch.details.rev);
  assert.deepEqual(batch.text.split('\n'), [
    'Updated 4 tasks.',
    'AA-202 [done] One-off',
    'AA-203 [done] Ready',
    `AA-204 [done] Deferred · subtasks 0/1 · rev ${rev - 1} · unchecked #1: Run audit`,
    `AA-205 [done] Follow-up · subtasks 0/1 · rev ${rev} · unchecked #1: Notify`,
  ]);
});

await test('parallel completion receipts show which checklist is newer when the second call commits first', async t => {
  const { call } = await startWorkspace(t, { projects: ['AA'] });
  const created = await call({ action: 'task_create', project: 'AA', title: 'Release', subtasks: ['Build', 'Publish', 'Verify'] });
  const keys = created.details.keys;
  assert.ok(keys);
  await call({ action: 'subtask_done', keys, targets: ['1', '2'] });

  // Pi presents results in call order. Hold only the final subtask write until the close commits.
  /** @type {PromiseWithResolvers<void>} */
  const closed = Promise.withResolvers();
  /** @this {Gr8rClient} @param {string} method @param {string} reqPath @param {unknown} [body] @param {AbortSignal} [signal] */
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

await test('task batches process a task once across ID, key, and case aliases, including moves', async t => {
  const { api, call } = await startWorkspace(t, { projects: ['AA', 'BB'] });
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
  const { api, call, invoke } = await startWorkspace(t, { projects: ['AA', 'BB'] });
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

await test('native gr8r distinguishes archived projects from archived tasks', async t => {
  const { api, call, invoke } = await startWorkspace(t, { projects: ['AA', 'BB'] });
  await api('PATCH', '/projects/AA', { archived: true });
  const created = await call({ action: 'task_create', project: 'AA', title: 'New work' });
  const { keys, rev } = created.details;
  const projectClaim = await invoke({ action: 'task_claim', keys, force: true });
  assert.equal(projectClaim.isError, true);
  assert.match(firstText(projectClaim), /AA-201.*project AA is archived/i);
  assert.doesNotMatch(firstText(projectClaim), /archived task|gr8r search|connectivity/i);
  const projectView = await call({ action: 'task_view', keys });
  assert.equal(projectView.details.rev, rev);
  for (const result of [created, projectView, await call({ action: 'tasks', project: 'AA' })]) {
    assert.match(result.text, /project archived/);
    assert.doesNotMatch(result.text, /task archived/);
  }
  assert.match((await call({ action: 'projects', archived: true })).text, /AA .*archived/);
  const archivedProjTask = expectTask((await api('GET', '/tasks/AA-201'))['task']);
  assert.equal(archivedProjTask.projectArchived, true);
  assert.ok(archivedProjTask.archived !== true);
  assert.equal(archivedProjTask.claimedBy, null);
  await api('PATCH', '/projects/AA', { archived: false });
  assert.doesNotMatch((await call({ action: 'task_claim', keys })).text, /archived/);

  const activeCreated = await call({ action: 'task_create', project: 'BB', title: 'Archived task' });
  await api('PATCH', '/tasks/BB-201', { archived: true });
  const taskClaim = await invoke({ action: 'task_claim', keys: activeCreated.details.keys });
  assert.equal(taskClaim.isError, true);
  assert.match(firstText(taskClaim), /archived task BB-201/);
  assert.doesNotMatch(firstText(taskClaim), /project BB|gr8r search|connectivity/i);
  const taskView = await call({ action: 'task_view', keys: activeCreated.details.keys });
  assert.match(taskView.text, /task archived/);
  assert.doesNotMatch(taskView.text, /project archived/);
});

await test('doc_upsert enforces normalized explicit slugs, atomic concurrency, project-scoped IDs, and invalid slug rejection', async t => {
  const { api, client, call, invoke } = await startWorkspace(t, { projects: ['AA', 'BB'] });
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

  // Concurrent doc_upsert for the same new document resolves atomically without creating a -2 duplicate.
  await Promise.all([upsert({ title: 'Concurrent Notes', body: 'Version A' }), upsert({ title: 'Concurrent Notes', body: 'Version B' })]);
  const concurrentDocs = expectArray((await api('GET', '/docs?project=AA'))['docs'])
    .map(expectDoc)
    .filter(d => d.slug.startsWith('concurrent-notes'));
  assert.equal(concurrentDocs.length, 1);

  // Exact object IDs still enforce project scope on PUT /docs.
  const created = await api('POST', '/docs', { project: 'AA', title: 'Notes', body: 'Keep' });
  const scopedDoc = expectDoc(created['doc']);
  const scopedRev = expectNumber(created['rev']);
  const edit = { doc: { id: scopedDoc.id }, project: 'BB', body: 'Wrong project' };
  await assert.rejects(client.request('PUT', '/docs', edit), { status: 404 });
  await assert.rejects(client.request('PUT', '/docs', { ...edit, title: 'Rename' }), { status: 404 });
  const saved = await api('GET', `/docs/${scopedDoc.id}`);
  assert.equal(saved['rev'], scopedRev);
  assert.equal(expectDoc(saved['doc']).bodyMarkdown, 'Keep');
  const updated = await api('PUT', '/docs', { ...edit, project: 'AA', body: 'Edited' });
  assert.equal(expectDoc(updated['doc']).id, scopedDoc.id);
  assert.equal(expectDoc(updated['doc']).bodyMarkdown, 'Edited');

  // Invalid explicit slugs never fall back to the generated "doc" slug.
  const fallbackFields = { action: 'doc_upsert', project: 'AA', title: '!!!', body: 'Keep' };
  const fallbackDoc = await call(fallbackFields);
  for (const slug of ['!!!', '  ', '']) {
    const result = await invoke({ ...fallbackFields, title: 'New', body: 'Overwrite', slug });
    assert.equal(result.isError, true, `accepted slug ${JSON.stringify(slug)}`);
    assert.match(firstText(result), /slug/);
  }
  await assert.rejects(client.request('PUT', '/docs', { doc: 'doc', slug: '---' }), { status: 400 });
  const listed = await api('GET', '/docs?project=AA');
  assert.equal(listed['rev'], fallbackDoc.details.rev);
  const generated = expectArray(listed['docs'])
    .map(expectDoc)
    .filter(d => d.slug === 'doc');
  assert.deepEqual(
    generated.map(d => [d.slug, d.bodyMarkdown]),
    [['doc', 'Keep']],
  );
});
