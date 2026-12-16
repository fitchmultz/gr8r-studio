import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Gr8rClient } from '../../cli/gr8r.js';
import gr8rExtension from '../../extensions/gr8r.js';
import { startServer } from '../server.js';

const execFileAsync = promisify(execFile);

function register(search = {}) {
  const tools = [];
  const events = new Map();
  let active = ['read'];
  const warnings = [];
  gr8rExtension({
    registerTool: tool => tools.push(tool),
    on: (name, handler) => events.set(name, handler),
    getAllTools: () => [...tools, { name: 'tool_search', reachesTools: () => 'all', ...search }],
    getActiveTools: () => active,
    setActiveTools: tools => {
      active = tools;
    },
  });
  assert.equal(tools.length, 1);
  return { tool: tools[0], events, active: () => active, warnings, notify: message => warnings.push(message) };
}

test('Pi registers one deferred gr8r tool and leaves an explicitly removed tool_search off', async () => {
  const { tool, events, active, notify, warnings } = register();
  assert.equal(tool.name, 'gr8r');
  assert.equal(tool.label, 'Gr8r');
  assert.equal(tool.exposure, 'deferred');
  assert.ok(tool.promptGuidelines.every(line => line.includes('gr8r')));
  assert.deepEqual(tool.parameters.required, ['action']);
  assert.equal(tool.parameters.additionalProperties, false);
  const ctx = { sessionManager: { getBranch: () => [] }, ui: { notify } };
  const removed = {
    ...ctx,
    sessionManager: { getBranch: () => [{ type: 'message', message: { role: 'system', toolsRemoved: [{ name: 'tool_search' }] } }] },
  };
  await events.get('session_tree')({}, removed);
  assert.deepEqual(active(), ['read']);
  assert.match(warnings[0], /Enable tool_search or codemode/);
  await events.get('session_start')({ type: 'session_start', reason: 'startup' }, ctx);
  assert.deepEqual(active(), ['read', 'tool_search']);
});

for (const reason of ['startup', 'reload']) {
  test(`Pi respects a pre-prompt tool_search deactivation on ${reason} but enables untouched search`, async () => {
    const disabled = register({ deactivated: true });
    const untouched = register();
    const sessionManager = { getBranch: () => [] };
    for (const { events, notify } of [disabled, untouched]) {
      await events.get('session_start')({ type: 'session_start', reason }, { sessionManager, ui: { notify } });
    }
    assert.deepEqual(disabled.active(), ['read']);
    assert.match(disabled.warnings[0], /Enable tool_search or codemode/);
    assert.deepEqual(untouched.active(), ['read', 'tool_search']);
    assert.deepEqual(untouched.warnings, []);
  });
}

test('Pi schema compiles the closed tool declaration and coerces a single key to a list', async () => {
  const { tool } = register();
  const { compile } = await import('@earendil-works/pi-schema');
  const validator = compile(tool.parameters, { coerce: true });
  assert.deepEqual(validator.parse({ action: 'task_view', keys: 'AA-201' }), { ok: true, value: { action: 'task_view', keys: ['AA-201'] } });
  assert.equal(validator.check({ action: 'task_view', keyz: ['AA-201'] }), false);
  assert.equal(validator.check({ action: 'invented' }), false);
  assert.equal(validator.check({ action: 'tasks', offset: -1 }), false);
});

async function startWorkspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gr8r-extension-test-'));
  const token = 'extension-test-token';
  const server = await startServer({ dataFile: join(dir, 'state.sqlite'), distDir: dir, token, trustBootstrap: 'none' });
  const env = {
    GR8R_CONFIG: join(dir, 'config.json'),
    GR8R_URL: `http://127.0.0.1:${server.port}`,
    GR8R_TOKEN: token,
    GR8R_PROXY: 'direct',
    GR8R_AGENT: 'env-agent',
    PI_SESSION_ID: 'env-session',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const { tool, events } = register();
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await events.get('session_shutdown')();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const client = new Gr8rClient({ env });
  const sessionFile = join(dir, 'session.jsonl');
  await writeFile(sessionFile, JSON.stringify({ type: 'session_info', name: 'Journal session' }) + '\n');
  const ctx = {
    sessionManager: {
      getSessionName: () => 'Slice worker',
      getSessionId: () => '27cfbbe8-5c0d-4822-8bcd-a49d259b77e0',
      getSessionFile: () => sessionFile,
    },
  };
  const { compile } = await import('@earendil-works/pi-schema');
  const output = compile(tool.outputSchema);
  const invoke = async (args, signal, context = ctx) => {
    const result = await tool.execute('call', args, signal, undefined, context);
    if (result.isError) {
      assert.equal(result.structuredContent, undefined);
    } else {
      assert.equal(output.check(result.structuredContent), true);
      assert.equal(result.structuredContent.text, result.content[0].text);
    }
    return result;
  };
  const call = async args => {
    const result = await invoke(args);
    assert.equal(result.isError, undefined, result.content[0].text);
    return { text: result.content[0].text, details: result.details, structuredContent: result.structuredContent };
  };
  return { client, ctx, call, invoke, tool };
}

test('native gr8r runs workspace actions against the server and attributes changes to the current Pi session', async t => {
  const { client, ctx, call, invoke } = await startWorkspace(t);
  assert.match((await call({ action: 'status' })).text, /connected/);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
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
  const { task } = await client.request('GET', '/tasks/AA-201');
  assert.equal(task.claimedBy, 'pi:Slice worker');
  assert.equal(task.claimedSessionId, ctx.sessionManager.getSessionId());
  assert.equal(task.claimExpiresAt - task.claimedAt, 60000);
  assert.match((await call({ action: 'task_release', keys: ['AA-201'], status: 'todo' })).text, /Released AA-201 \[todo\]/);
  assert.equal((await client.request('GET', '/tasks/AA-201')).task.claimedBy, null);

  const comment = await call({ action: 'comment_add', keys: ['AA-201'], text: 'Need a decision', needsOwner: true });
  const commentId = /Posted comment (\S+)/.exec(comment.text)[1];
  assert.match((await call({ action: 'inbox', project: 'AA', unread: true })).text, /Need a decision/);
  await call({ action: 'comment_update', keys: ['AA-201'], commentId, text: 'Decision made', needsOwner: false });
  const { comments } = await client.request('GET', '/tasks/AA-201');
  assert.equal(comments[0].text, 'Decision made');
  assert.equal(comments[0].needsOwner, false);
  assert.equal(comments[0].agent, 'pi:Slice worker');
  await invoke({ action: 'comment_add', keys: ['AA-201'], text: 'From file' }, undefined, {
    sessionManager: { ...ctx.sessionManager, getSessionName: () => undefined },
  });
  const override = await call({ action: 'comment_add', keys: ['AA-201'], text: 'Explicit attribution', agent: 'someone-else' });
  assert.deepEqual(override.details.keys, ['AA-201']);
  const fallback = await invoke({ action: 'comment_add', keys: ['AA-201'], text: 'From session ID' }, undefined, {
    sessionManager: { ...ctx.sessionManager, getSessionName: () => undefined, getSessionFile: () => undefined },
  });
  assert.equal(fallback.isError, undefined, fallback.content[0].text);
  const detail = await call({ action: 'task_view', keys: ['AA-201', dependent.details.keys[0]] });
  assert.match(detail.text, /\[pi:Journal session\].*From file/);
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
  assert.equal((await client.request('GET', '/tasks/AA-201')).task.receipt.sessionId, ctx.sessionManager.getSessionId());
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
  const allDocs = (await client.request('GET', '/docs?project=AA')).docs.filter(d => d.slug.startsWith('deploy-notes'));
  assert.equal(allDocs.length, 1);

  // Search pages past 30 matching tasks without silently dropping task 31.
  for (let i = 0; i < 31; i++) {
    await client.request('POST', '/tasks', { project: 'AA', title: `Searchable needle ${i}` });
  }
  const searchPage1 = await call({ action: 'search', query: 'Searchable needle' });
  assert.match(searchPage1.text, /\[1-25 of 31\]/);
  const searchPage2 = await call({ action: 'search', query: 'Searchable needle', offset: 25 });
  assert.match(searchPage2.text, /\[26-31 of 31\]/);
});

test('search shows the matching comment passage on its own page', async t => {
  const { client, call } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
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
  assert.match(line, /^Comment \S+ on AA-201: ….*Before NEEDLE after .*…$/);
  assert.ok(line.isWellFormed());
  assert.ok(line.split(': ')[1].length <= 160);
});

test('search locates the literal passage before folding whitespace for display', async t => {
  const { client, call } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const { details } = await call({ action: 'task_create', project: 'AA', title: 'Error  code follow-up' });
  await client.request('POST', '/github/pull-requests', { repo: 'owner/repo', number: 12, title: 'Restore error code (AA-201)' });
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

test('search uses original text offsets when lowercasing expands a character', async t => {
  const { client, call } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const { details } = await call({ action: 'task_create', project: 'AA', title: 'Follow-up' });
  const text = `${'İ'.repeat(200)}needle${'🧪'.repeat(200)}`;
  await call({ action: 'comment_add', keys: details.keys, text });
  const result = await call({ action: 'search', query: 'NEEDLE' });
  assert.match(result.structuredContent.text, /…İ+needle🧪+…$/u);
});

test('search adds the matching description without replacing the task title, status or blockers', async t => {
  const { client, call } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await call({ action: 'task_create', project: 'AA', title: 'Prerequisite' });
  const description = `${'x'.repeat(300)}\n\nResolved **error** code C++`;
  await call({ action: 'task_create', project: 'AA', title: 'Follow-up', deps: ['AA-201'], description });
  const result = await call({ action: 'search', query: 'ERROR CODE C++' });
  assert.match(result.text, /^Task AA-202 \[todo\] Follow-up \(blocked by AA-201\) — ….*Resolved error code C\+\+$/m);
  assert.deepEqual(result.details.keys, ['AA-202']);
});

test('search identifies the matching linked pull request when the task itself does not mention the query', async t => {
  const { client, call } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await call({ action: 'task_create', project: 'AA', title: 'Follow-up' });
  await client.request('POST', '/github/pull-requests', { repo: 'owner/repo', number: 12, title: 'Restore previews (AA-201)', headRef: 'fix/snippets' });
  const search = async query => (await call({ action: 'search', query })).text;
  assert.match(await search('previews'), /^Task AA-201 \[review\] Follow-up — owner\/repo#12: Restore previews \(AA-201\)$/m);
  assert.match(await search('snippets'), /owner\/repo#12: fix\/snippets/);
  assert.match(await search('repo#12'), /Follow-up — owner\/repo#12$/m);
});

test('doc_upsert targets a normalized explicit slug, never a matching title', async t => {
  const { client, call } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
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

test('document upserts enforce project scope for exact object IDs', async t => {
  const { client } = await startWorkspace(t);
  for (const key of ['AA', 'BB']) await client.request('POST', '/projects', { name: key, key });
  const { doc, rev } = await client.request('POST', '/docs', { project: 'AA', title: 'Notes', body: 'Keep' });
  const edit = { doc: { id: doc.id }, project: 'BB', body: 'Wrong project' };
  await assert.rejects(client.request('PUT', '/docs', edit), { status: 404 });
  await assert.rejects(client.request('PUT', '/docs', { ...edit, title: 'Rename' }), { status: 404 });
  const saved = await client.request('GET', `/docs/${doc.id}`);
  assert.equal(saved.rev, rev);
  assert.equal(saved.doc.bodyMarkdown, 'Keep');
  const updated = await client.request('PUT', '/docs', { ...edit, project: 'AA', body: 'Edited' });
  assert.equal(updated.doc.id, doc.id);
  assert.equal(updated.doc.bodyMarkdown, 'Edited');
});

test('invalid explicit slugs never select the generated doc fallback', async t => {
  const { client, call, invoke } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const fields = { action: 'doc_upsert', project: 'AA', title: '!!!', body: 'Keep' };
  const original = await call(fields);
  for (const slug of ['!!!', '  ', '']) {
    const result = await invoke({ ...fields, title: 'New', body: 'Overwrite', slug });
    assert.equal(result.isError, true, `accepted slug ${JSON.stringify(slug)}`);
    assert.match(result.content[0].text, /slug/);
  }
  await assert.rejects(client.request('PUT', '/docs', { doc: 'doc', slug: '---' }), { status: 400 });
  const { docs, rev } = await client.request('GET', '/docs?project=AA');
  assert.equal(rev, original.details.rev);
  assert.deepEqual(
    docs.map(d => [d.slug, d.bodyMarkdown]),
    [['doc', 'Keep']],
  );
});

test('task batches process a task once across ID, key and case aliases, including moves', async t => {
  const { client, call } = await startWorkspace(t);
  for (const key of ['AA', 'BB']) await client.request('POST', '/projects', { name: key, key });
  const { task } = await client.request('POST', '/tasks', { project: 'AA', title: 'First' });
  const keys = [task.id, task.key, task.key.toLowerCase()];
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const result = await call({ action: 'task_update', keys, comment: 'Once', appendDescription: 'Once' });
  assert.equal(requests.mock.callCount(), 1);
  assert.deepEqual(requests.mock.calls[0].arguments.slice(0, 2), ['PATCH', '/tasks']);
  assert.equal(result.details.count, 1);
  assert.match(result.text, /Updated 1 task\./);
  const updated = await client.request('GET', `/tasks/${task.id}`);
  assert.equal(updated.comments.length, 1);
  assert.equal(updated.task.descMarkdown, 'Once');
  assert.equal((await call({ action: 'task_view', keys })).details.count, 1);
  assert.deepEqual((await call({ action: 'task_update', keys, project: 'BB' })).details.keys, ['BB-201']);
});

test('an exact ID beats another task’s current or previous key, including before a batch failure', async t => {
  const { client, call, invoke } = await startWorkspace(t);
  for (const key of ['AA', 'BB']) await client.request('POST', '/projects', { name: key, key });
  const { task: first } = await client.request('POST', '/tasks', { project: 'AA', title: 'First' });
  const { task: second } = await client.request('POST', '/tasks', { project: 'AA', title: 'Second', id: first.key.toLowerCase() });
  const keys = [first.id, second.id, first.key];
  const expected = [first.key, second.key];
  assert.deepEqual((await call({ action: 'task_view', keys })).details.keys, expected);
  const partial = await invoke({ action: 'task_update', keys: [...keys, 'missing'], comment: 'Once' });
  assert.equal(partial.isError, true);
  assert.deepEqual(partial.details.keys, expected);
  assert.equal(partial.details.count, 2);
  for (const id of [first.id, second.id]) assert.equal((await client.request('GET', `/tasks/${id}`)).comments.length, 1);
  const moved = await call({ action: 'task_update', keys, project: 'BB' });
  assert.deepEqual(moved.details.keys, ['BB-201', 'BB-202']);
});

test('task and doc paging advances through blank lines and stops at the end', async t => {
  const { client, call } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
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

test('a long committed prefix never hides the first batch error', async t => {
  const { client, invoke } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const tasks = Array.from({ length: 65 }, (_, i) => ({ title: `Item ${i}` }));
  const created = await client.request('POST', '/tasks', { project: 'AA', tasks });
  const keys = created.tasks.map(task => task.key);
  const partial = await invoke({ action: 'task_update', keys: [...keys, 'AA-999'], priority: 'high' });
  assert.equal(partial.isError, true);
  assert.deepEqual(partial.details.keys, keys);
  assert.match(partial.content[0].text, /Stopped at AA-999: Task not found: AA-999\n65 change\(s\) applied: AA-201/);
});

test('native gr8r distinguishes an archived project from a newly created task', async t => {
  const { client, call, invoke } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await client.request('PATCH', '/projects/AA', { archived: true });
  const created = await call({ action: 'task_create', project: 'AA', title: 'New work' });
  const { keys, rev } = created.details;
  const claim = await invoke({ action: 'task_claim', keys, force: true });
  assert.equal(claim.isError, true);
  assert.match(claim.content[0].text, /AA-201.*project AA is archived/i);
  assert.doesNotMatch(claim.content[0].text, /archived task|gr8r search|connectivity/i);
  const view = await call({ action: 'task_view', keys });
  assert.equal(view.details.rev, rev);
  for (const result of [created, view, await call({ action: 'tasks', project: 'AA' })]) {
    assert.match(result.text, /project archived/);
    assert.doesNotMatch(result.text, /task archived/);
  }
  assert.match((await call({ action: 'projects', archived: true })).text, /AA .*archived/);
  const { task } = await client.request('GET', '/tasks/AA-201');
  assert.equal(task.projectArchived, true);
  assert.ok(!task.archived);
  assert.equal(task.claimedBy, null);
  await client.request('PATCH', '/projects/AA', { archived: false });
  assert.doesNotMatch((await call({ action: 'task_claim', keys })).text, /archived/);
});

test('native gr8r identifies an archived task without blaming its active project', async t => {
  const { client, call, invoke } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const { details } = await call({ action: 'task_create', project: 'AA', title: 'First' });
  await client.request('PATCH', '/tasks/AA-201', { archived: true });
  const claim = await invoke({ action: 'task_claim', keys: details.keys });
  assert.equal(claim.isError, true);
  assert.match(claim.content[0].text, /archived task AA-201/);
  assert.doesNotMatch(claim.content[0].text, /project AA|gr8r search|connectivity/i);
  const view = await call({ action: 'task_view', keys: details.keys });
  assert.match(view.text, /task archived/);
  assert.doesNotMatch(view.text, /project archived/);
});

test('native gr8r failures reject through codemode and report which batch changes applied', async t => {
  const { client, invoke, tool } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await client.request('POST', '/tasks', { project: 'AA', title: 'First' });
  await client.request('POST', '/tasks', { project: 'AA', title: 'Second' });

  const missing = await invoke({ action: 'task_view', keys: ['AA-999'] });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /Task not found.*AA-999/);
  assert.match(missing.content[0].text, /gr8r search/);

  const invalid = await invoke({ action: 'task_create', project: 'AA', ttlMs: 1000 });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /ttlMs does not apply to task_create/);
  const { createCodemodeExtension } = await import('@earendil-works/pi-coding-agent');
  let codemode;
  createCodemodeExtension({ models: false })({
    registerTool: definition => {
      codemode = definition;
    },
    on() {},
    getAllTools: () => [tool],
    getPendingNamespaces: () => [],
  });
  let partial;
  const script = await codemode.execute(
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
    {
      tools: [tool],
      sessionManager: { getBranch: () => [] },
      executeTool: async (name, args, { signal }) => {
        assert.equal(name, 'gr8r');
        partial = await invoke(args, signal);
        return { toolCall: { id: 'gr8r-batch/1' }, result: partial, isError: partial.isError };
      },
    },
  );
  assert.notEqual(script.isError, true, JSON.stringify(script));
  assert.match(script.content.map(part => part.text).join('\n'), /1 change\(s\) applied: AA-201/);
  assert.equal(partial.isError, true);
  assert.deepEqual(partial.details.keys, ['AA-201']);
  assert.equal(partial.details.count, 1);
  assert.match(partial.content[0].text, /applied: AA-201.*\n.*task_view/);
  assert.equal((await client.request('GET', '/tasks/AA-202')).task.status, 'todo');
});

test('native gr8r cancels before sending, aborts an in-flight HTTP request, and identifies an uncertain write', { timeout: 5000 }, async t => {
  const { client, invoke } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await client.request('POST', '/tasks', { project: 'AA', title: 'Before' });
  const cancelled = await invoke({ action: 'task_update', keys: ['AA-201'], title: 'Never sent' }, AbortSignal.abort());
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.content[0].text, /Cancelled/);
  assert.equal((await client.request('GET', '/tasks/AA-201')).task.title, 'Before');

  const controller = new AbortController();
  let received;
  const reached = new Promise(resolve => {
    received = resolve;
  });
  let disconnected;
  const socketClosed = new Promise(resolve => {
    disconnected = resolve;
  });
  const proxy = http.createServer(async (req, res) => {
    res.on('close', disconnected);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const result = await client.request(req.method, req.url.slice('/api'.length), JSON.parse(Buffer.concat(chunks)));
    received(result);
    // The real server committed, but the client has not received a response.
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => {
    proxy.closeAllConnections();
    return new Promise(resolve => proxy.close(resolve));
  });
  process.env.GR8R_URL = `http://127.0.0.1:${proxy.address().port}`;
  const inFlight = invoke({ action: 'task_update', keys: ['AA-201'], title: 'Committed without response' }, controller.signal);
  assert.equal((await reached).task.title, 'Committed without response');
  controller.abort();
  const interrupted = await inFlight;
  await socketClosed;
  assert.equal(interrupted.isError, true);
  assert.match(interrupted.content[0].text, /Cancelled.*\n.*unknown outcome.*\n.*task_view/);
});

test('native gr8r caps large tool replies and provides the full text and a continuation', async t => {
  const { client, call } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const body = '🧪'.repeat(17000);
  await client.request('POST', '/docs', { project: 'AA', title: 'Long line', bodyMarkdown: body });
  const args = { action: 'doc_view', project: 'AA', doc: 'long-line' };
  const result = await call(args);
  assert.ok(Buffer.byteLength(result.text) <= 50 * 1024);
  assert.ok(result.text.split('\n').length <= 2000);
  const saved = /Full output: (.+?result\.txt)\./.exec(result.text)[1];
  assert.equal((await readFile(saved, 'utf8')).split('\n')[1], body);
  const offset = Number(/"offset":(\d+)/.exec(result.text)[1]);
  assert.ok(offset > 0);
  assert.match((await call({ ...args, offset })).text, /\[2-3 of 3\]/);
});

test('ensureDiscovery requests deferred images when inspecting the session branch', async () => {
  const { events, notify } = register();
  const calls = [];
  const ctx = {
    sessionManager: {
      getBranch: (...args) => {
        calls.push(args);
        return [{ type: 'message', message: { role: 'system', toolsRemoved: [{ name: 'tool_search' }] } }];
      },
    },
    ui: { notify },
  };
  await events.get('session_start')({ type: 'session_start', reason: 'startup' }, ctx);
  await events.get('session_tree')({}, ctx);
  assert.deepEqual(calls, [
    [undefined, { images: 'defer' }],
    [undefined, { images: 'defer' }],
  ]);
});

test('gr8r extension defers loading gr8r-actions.js, cli/gr8r.js, and src/core/domain.js until first execute()', async () => {
  const extensionUrl = new URL('../../extensions/gr8r.js', import.meta.url).href;
  const script = `
    import { registerHooks } from 'node:module';
    const loaded = [];
    registerHooks({
      resolve(specifier, context, next) {
        const res = next(specifier, context);
        if (
          res.url.endsWith('/extensions/gr8r-actions.js') ||
          res.url.endsWith('/cli/gr8r.js') ||
          res.url.endsWith('/src/core/domain.js')
        ) {
          loaded.push(res.url);
        }
        return res;
      },
    });
    const { default: gr8rExtension } = await import(${JSON.stringify(extensionUrl)});
    const tools = [];
    const events = new Map();
    let active = ['read'];
    gr8rExtension({
      registerTool: tool => tools.push(tool),
      on: (name, handler) => events.set(name, handler),
      getAllTools: () => [...tools, { name: 'tool_search', reachesTools: () => 'all' }],
      getActiveTools: () => active,
      setActiveTools: next => { active = next; },
    });
    const ctx = {
      sessionManager: {
        getBranch: () => [],
        getSessionId: () => 'session-1',
        getSessionName: () => 'tester',
        getSessionFile: () => undefined,
      },
      ui: { notify: () => {} },
    };
    await events.get('session_start')({ type: 'session_start', reason: 'startup' }, ctx);
    await events.get('session_tree')({}, ctx);
    const beforeExecute = [...loaded];
    await tools[0].execute('call-1', { action: 'unknown_action' }, undefined, undefined, ctx);
    const afterExecute = [...loaded];
    process.stdout.write(JSON.stringify({ beforeExecute, afterExecute }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script]);
  const { beforeExecute, afterExecute } = JSON.parse(stdout);
  assert.deepEqual(beforeExecute, []);
  assert.ok(afterExecute.some(url => url.endsWith('/extensions/gr8r-actions.js')));
  assert.ok(afterExecute.some(url => url.endsWith('/cli/gr8r.js')));
  assert.ok(afterExecute.some(url => url.endsWith('/src/core/domain.js')));
});
