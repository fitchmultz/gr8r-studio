import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { rec, str } from '../../cli/json.js';
import { GR8R_SECTION_KEY, createGr8rDurableExtension, createGr8rDurableExtensionWithPrimitives } from '../../extensions/durable/index.js';
import { context, createHarness, lastToolResult, prompt, workspace } from './durable-fixture.js';

/** @import { Conversation, JsonObject } from '@earendil-works/pi-durable' */
/** @import { Workspace } from './durable-fixture.js' */

const { ProviderDoc, defineDoc, defineExtension, defineTool, section } = await import('@earendil-works/pi-durable');
const { FileError } = await import('@earendil-works/pi-durable/env');
const { NodeExecutionEnv } = await import('@earendil-works/pi-durable/env/node');

await test('Roam facets and shared action modules have no runtime or loader dependencies on other Pi hosts', async () => {
  const paths = [
    'extensions/durable/http-client.js',
    'extensions/durable/core.js',
    'roam/plugin.ts',
    'roam/worker.ts',
    'roam/web.tsx',
    'roam/messages.ts',
    'roam/card-data.ts',
    'roam/gr8r-card.tsx',
    'extensions/gr8r-schema.js',
    'extensions/gr8r-action-args.js',
    'extensions/gr8r-action-core.js',
    'extensions/gr8r-action-format.js',
    'extensions/gr8r-shared.js',
    'cli/client-helpers.js',
    'cli/task-format.js',
    'cli/json.js',
  ];
  for (const path of paths) {
    const source = await readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\bimport\s*(?:\(|\.\s*meta\b)|\b__(?:dirname|filename)\b/u, path);
    assert.doesNotMatch(source, /['"](?:node:|@earendil-works\/pi-(?:coding-agent|tui|durable)\b|(?:@sinclair\/)?typebox\b)/u, path);
  }
});

await test('a real Durable conversation manages tasks, claims, comments, subtasks, docs, bounded pages, and error receipts', async t => {
  const { open, submit, call, client } = await workspace(t);
  const { root, harness } = await open();
  /** @param {JsonObject} args */
  const run = args => call(root, args);

  const missingSubmission = await submit(root, { action: 'task_view', keys: ['AA-404'] });
  await missingSubmission.wait(context);
  const missing = await lastToolResult(root);
  assert.equal(missing.isError, true);
  assert.equal(missing.details['httpStatus'], 404);
  assert.equal(missing.details['apiBase'], client.apiBase);
  assert.equal(missing.details['outcomeUnknown'], undefined);

  assert.match((await run({ action: 'status' })).text, /connected/u);
  assert.match((await run({ action: 'projects' })).text, /Project AA/u);
  const keys = ['AA-201'];
  const created = await run({ action: 'task_create', project: 'AA', title: 'First task', subtasks: ['Design', 'Build'] });
  assert.deepEqual(created.details['keys'], keys);
  assert.equal(created.details['apiBase'], client.apiBase);
  await run({ action: 'task_create', project: 'AA', title: 'Second task' });

  const first = await run({ action: 'tasks', project: 'AA', limit: 1 });
  assert.equal(first.details['count'], 2);
  assert.deepEqual(first.details['page'], { offset: 0, shownLines: 1, totalLines: 2 });
  assert.equal(first.details['nextOffset'], 1);
  assert.equal(first.details['truncated'], true);
  assert.match(first.text, /Continue with gr8r\(.*"offset":1/u);
  const last = await run({ action: 'tasks', project: 'AA', offset: 1, limit: 1 });
  assert.match(last.text, /Second task/u);
  assert.deepEqual(last.details['page'], { offset: 1, shownLines: 1, totalLines: 2 });
  assert.equal(last.details['nextOffset'], undefined);
  assert.equal(last.details['truncated'], undefined);

  assert.match((await run({ action: 'search', query: 'First task' })).text, /Task AA-201/u);
  await run({ action: 'task_claim', keys, ttlMs: 60000 });
  const session = await harness.snapshot(ProviderDoc, root.id, context);
  assert.ok(session?.sessionId !== undefined);
  const claimed = rec(await client.request('GET', '/tasks/AA-201'), 'task');
  assert.equal(claimed['claimedSessionId'], session.sessionId);
  assert.match(str(claimed, 'claimedBy'), /^pi:/u);
  await run({ action: 'task_release', keys, status: 'todo' });
  assert.doesNotMatch(await prompt(harness, root), /AA-201/u);

  const comment = await run({ action: 'comment_add', keys, text: 'Please confirm', needsOwner: true });
  const commentId = /Posted comment (\S+)/u.exec(comment.text)?.[1];
  assert.ok(commentId !== undefined);
  assert.match((await run({ action: 'inbox', unread: true })).text, /Please confirm/u);
  await run({ action: 'comment_update', keys, commentId, text: 'Confirmed', needsOwner: false });
  assert.match((await run({ action: 'task_view', keys })).text, /Confirmed/u);
  assert.match((await run({ action: 'subtask_done', keys, targets: ['1'] })).text, /1\/2 done/u);
  assert.match((await run({ action: 'subtask_done', keys, all: true })).text, /2\/2 done/u);

  const batch = ['AA-201', 'AA-202'];
  assert.deepEqual((await run({ action: 'task_update', keys: batch, priority: 'high' })).details['keys'], batch);
  assert.match((await run({ action: 'task_done', keys })).text, /AA-201 \[done\]/u);
  assert.match((await run({ action: 'task_cancel', keys: ['AA-202'] })).text, /AA-202 \[canceled\]/u);

  const doc = await run({ action: 'doc_upsert', project: 'AA', title: 'Guide', body: 'Draft' });
  const edited = await run({ action: 'doc_upsert', project: 'AA', doc: 'guide', body: '🌲'.repeat(16000) + 'end' });
  assert.deepEqual(edited.details['keys'], doc.details['keys']);
  const view = await run({ action: 'doc_view', project: 'AA', doc: 'guide' });
  assert.ok(Buffer.byteLength(view.text) < 48 * 1024);
  assert.match(view.text, /Continue with gr8r\(.*"offset":1/u);
  assert.match((await run({ action: 'doc_view', project: 'AA', doc: 'guide', offset: 1 })).text, /end/u);
});

await test('without ProviderDoc, claim identities survive reopening but differ between forks and SQLite stores', async t => {
  const primitives = { defineDoc, defineExtension, defineTool, section };
  /** @param {Workspace} fixture */
  const open = fixture => fixture.open(createGr8rDurableExtensionWithPrimitives(primitives, fixture.options));
  /** @param {Workspace} fixture @param {Conversation} conversation */
  async function claim(fixture, conversation) {
    const created = await fixture.client.request('POST', '/tasks', { project: 'AA', title: 'Claim check' });
    const key = str(rec(created, 'task'), 'key');
    await fixture.call(conversation, { action: 'task_claim', keys: [key] });
    const claimed = rec(await fixture.client.request('GET', `/tasks/${key}`), 'task');
    const identity = str(claimed, 'claimedSessionId');
    assert.notEqual(identity, '');
    return identity;
  }

  const alpha = await workspace(t);
  const { root } = await open(alpha);
  const original = await claim(alpha, root);
  const at = (await root.context(context)).entries.at(-1);
  assert.ok(at);
  const child = await root.fork(at.id, { ownership: { kind: 'ownerless' } }, context);
  assert.notEqual(await claim(alpha, child), original);
  assert.equal(await claim(alpha, (await open(alpha)).root), original);
  const beta = await workspace(t);
  assert.notEqual(await claim(beta, (await open(beta)).root), original);
});

await test('an oversized first row advances the page without splitting a UTF-8 character', async t => {
  const fixture = await createHarness(t);
  const tasks = [
    { key: 'AA-201', title: 'First', status: '🌲'.repeat(16000) },
    { key: 'AA-202', title: 'Second', status: 'todo' },
  ];
  const extension = createGr8rDurableExtension({
    url: 'https://example.invalid',
    token: 'test',
    env: {},
    fetch: () => Promise.resolve(Response.json({ tasks, rev: 1 })),
  });
  const { root } = await fixture.open(extension);
  const first = await fixture.call(root, { action: 'tasks' });
  assert.ok(first.text.isWellFormed());
  assert.ok(Buffer.byteLength(first.text) < 48 * 1024);
  assert.match(first.text, /🌲… \[truncated\]\n\[Continue with gr8r\(.*"offset":1/u);
  assert.deepEqual(first.details['keys'], ['AA-201']);
  assert.match((await fixture.call(root, { action: 'tasks', offset: 1 })).text, /Second/u);
});

await test('as-of fork changes and switching workspaces cannot alter or expose the parent prompt', async t => {
  const alpha = await workspace(t);
  const beta = await workspace(t);
  const { harness, root } = await alpha.open();
  await alpha.call(root, { action: 'task_create', project: 'AA', title: 'Alpha only' });
  const head = (await root.context(context)).entries.at(-1);
  assert.ok(head);
  await alpha.call(root, { action: 'task_create', project: 'AA', title: 'After the fork point' });
  const fork = await root.fork(head.id, { ownership: { kind: 'ownerless' } }, context);
  assert.match(await prompt(harness, fork), /AA-201.*Alpha only/u);
  assert.doesNotMatch(await prompt(harness, fork), /After the fork point/u);
  await alpha.call(fork, { action: 'task_done', keys: ['AA-201'] });
  assert.doesNotMatch(await prompt(harness, fork), /Alpha only|AA-201/u);
  assert.match(await prompt(harness, root), /AA-201.*Alpha only/u);

  const switched = await alpha.open(createGr8rDurableExtension(beta.options));
  assert.doesNotMatch(await prompt(switched.harness, switched.root), /Alpha only|AA-201/u);
  await alpha.call(switched.root, { action: 'task_create', project: 'AA', title: 'Beta only' });
  const betaPrompt = await prompt(switched.harness, switched.root);
  assert.match(betaPrompt, /AA-201.*Beta only/u);
  assert.doesNotMatch(betaPrompt, /Alpha only/u);

  const original = await alpha.open();
  const originalPrompt = await prompt(original.harness, original.root);
  assert.match(originalPrompt, /AA-201.*Alpha only/u);
  assert.doesNotMatch(originalPrompt, /Beta only/u);
});

await test('prompt sections follow config changes and rethrow aborts', async t => {
  const fixture = await workspace(t);
  let current = fixture.options;
  const executionEnv = new NodeExecutionEnv({ cwd: fixture.directory });
  executionEnv.readTextFile = () => Promise.resolve({ ok: true, value: JSON.stringify(current) });
  const { harness, root } = await fixture.open(createGr8rDurableExtension({ env: {}, defaultUrl: 'https://example.invalid' }), executionEnv);
  await fixture.call(root, { action: 'task_create', project: 'AA', title: 'Recent for prompt' });

  const agent = await root.agent(context);
  const promptSection = agent.sections.find(item => item.key === GR8R_SECTION_KEY);
  assert.ok(promptSection);
  const baseInput = { read: harness, conversationId: root.id, agent, shown: {}, env: executionEnv };
  assert.match((await promptSection.render(baseInput, context)) ?? '', /Recent for prompt/u);

  current = { url: 'https://other.invalid', token: 'other', env: {} };
  assert.doesNotMatch((await promptSection.render(baseInput, context)) ?? '', /Recent for prompt/u);

  const abortEnv = new NodeExecutionEnv({ cwd: fixture.directory });
  abortEnv.readTextFile = () => Promise.resolve({ ok: false, error: new FileError('aborted', 'Aborted') });
  await assert.rejects(
    async () => {
      await promptSection.render({ ...baseInput, env: abortEnv }, context);
    },
    { name: 'AbortError' },
  );
});

await test('invalid GR8R_URL and config failures return actionable errors without dispatching writes or blaming tool inputs', async t => {
  const fixture = await createHarness(t);
  const invalid = await fixture.open(createGr8rDurableExtension({ env: { GR8R_URL: 'not a server URL' } }));
  const invalidSubmission = await fixture.submit(invalid.root, { action: 'task_create', project: 'AA', title: 'Never sent' });
  assert.equal((await invalidSubmission.wait(context)).status, 'done');
  const invalidResult = await lastToolResult(invalid.root);
  assert.equal(invalidResult.isError, true);
  assert.match(invalidResult.text, /task_create failed: .*GR8R_URL.*https?:\/\//u);
  assert.match(invalidResult.text, /No changes made/u);

  const responses = [
    () => Promise.resolve(Response.json({ authRequired: true })),
    () => Promise.resolve(new Response('<html>', { headers: { 'content-type': 'text/html' } })),
    () => Promise.reject(new DOMException('Timed out', 'TimeoutError')),
  ];
  const { root } = await fixture.open(
    createGr8rDurableExtension({ env: {}, url: 'https://example.invalid', fetch: () => responses.shift()?.() ?? assert.fail() }),
  );
  for (const expected of [/GR8R_TOKEN/u, /text\/html.*GR8R_URL/su, /Timed out.*gr8r status/su]) {
    const submission = await fixture.submit(root, { action: 'projects' });
    await submission.wait(context);
    const result = await lastToolResult(root);
    assert.equal(result.isError, true);
    assert.match(result.text, expected);
    assert.doesNotMatch(result.text, /Correct the inputs/u);
  }
});

await test('gr8r tool subject keeps partial and oversized arguments clean and bounded', () => {
  const extension = createGr8rDurableExtension({ url: 'https://example.invalid', token: 'test', env: {} });
  const tool = extension.tools?.[0];
  assert.ok(tool);
  if (typeof tool.subject !== 'function') {
    throw new Error('gr8r tool subject is missing');
  }
  const partial = tool.subject({ action: 'doc_upsert', project: 'AA', title: 'Guide', body: 'x'.repeat(500) });
  assert.equal(partial['action'], 'doc_upsert');
  assert.equal(partial['project'], 'AA');
  assert.equal(partial['title'], 'Guide');
  assert.ok(typeof partial['body'] === 'string' && partial['body'].length < 500);
  assert.equal('query' in partial, false);
  assert.ok(JSON.stringify(partial).length < 1024);

  const keys = Array.from({ length: 12 }, (_, index) => `AA-${index + 1}`);
  assert.deepEqual(tool.subject({ action: 'task_update', keys, priority: 'high' })['keys'], keys);
  const largeBatch = keys.map(key => `${key}${'1'.repeat(100)}`);
  const oversized = tool.subject({ action: 'task_update', keys: largeBatch, description: 'b'.repeat(5000) });
  assert.ok(JSON.stringify(oversized).length <= 1024);
  assert.equal(oversized['action'], 'task_update');
  assert.equal(oversized['keyCount'], largeBatch.length);
});
