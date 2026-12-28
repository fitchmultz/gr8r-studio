import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Gr8rClient, runCli } from '../../cli/gr8r.js';
import gr8rExtension from '../../extensions/gr8r.js';
import { startServer } from '../server.js';

const execFileAsync = promisify(execFile);

function register(search = {}, appendEntry) {
  const tools = [];
  const commands = new Map();
  const emitter = new EventEmitter();
  const events = {
    emit: (channel, data) => emitter.emit(channel, data),
    on: (channel, handler) => {
      emitter.on(channel, handler);
      return () => emitter.off(channel, handler);
    },
    listenerCount: channel => emitter.listenerCount(channel),
  };
  const hooks = new Map();
  const emit = async (name, ...args) => {
    for (const listener of hooks.get(name) ?? []) await listener(...args);
  };
  let active = ['read'];
  const warnings = [];
  gr8rExtension({
    appendEntry,
    registerTool: tool => tools.push(tool),
    registerCommand: (name, command) => commands.set(name, command),
    events,
    on: (name, handler) => hooks.set(name, [...(hooks.get(name) ?? []), handler]),
    getAllTools: () => [...tools, { name: 'tool_search', reachesTools: () => 'all', ...search }],
    getActiveTools: () => active,
    setActiveTools: tools => {
      active = tools;
    },
  });
  assert.equal(tools.length, 1);
  return { tool: tools[0], command: commands.get('gr8r'), events, emit, active: () => active, warnings, notify: message => warnings.push(message) };
}

test('Pi registers one deferred gr8r tool and leaves an explicitly removed tool_search off', async () => {
  const { tool, emit, active, notify, warnings } = register();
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
  await emit('session_tree', {}, removed);
  assert.deepEqual(active(), ['read']);
  assert.match(warnings[0], /Enable tool_search or codemode/);
  await emit('session_start', { type: 'session_start', reason: 'startup' }, ctx);
  assert.deepEqual(active(), ['read', 'tool_search']);
});

for (const reason of ['startup', 'reload']) {
  test(`Pi respects a pre-prompt tool_search deactivation on ${reason} but enables untouched search`, async () => {
    const disabled = register({ deactivated: true });
    const untouched = register();
    const sessionManager = { getBranch: () => [] };
    for (const { emit, notify } of [disabled, untouched]) {
      await emit('session_start', { type: 'session_start', reason }, { sessionManager, ui: { notify } });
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

async function startWorkspace(t, appendEntry) {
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
  const { tool, command, events, emit } = register({}, appendEntry);
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await emit('session_shutdown');
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const client = new Gr8rClient({ env });
  const ctx = {
    sessionManager: {
      getSessionName: () => 'Slice worker',
      getSessionId: () => '27cfbbe8-5c0d-4822-8bcd-a49d259b77e0',
      getSessionFile: () => assert.fail('The Pi tool should use the live session name or ID without consulting the journal'),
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
  return { client, ctx, call, invoke, tool, command, emit, events, server: server.server };
}

async function cardRenderer(tool) {
  const { initTheme, ToolExecutionComponent } = await import('@earendil-works/pi-coding-agent');
  const { stripTerminalSequences } = await import('@earendil-works/pi-tui');
  initTheme('dark');
  const card = args => new ToolExecutionComponent(tool.name, 'call', args, { outputPad: 0 }, tool, { requestRender() {} }, process.cwd());
  const render = (component, width = 96) => stripTerminalSequences(component.render(width).join('\n')).trim().replace(/ +\n/g, '\n');
  return { card, render };
}

test('Pi cards identify the action and target, then expand the complete result without changing model output', async t => {
  const { client, invoke, tool } = await startWorkspace(t);
  const { card, render } = await cardRenderer(tool);
  const keys = ['AA-201'];
  assert.equal(render(card({ action: 'task_view', keys: 'AA-201' })), 'gr8r task_view AA-201');
  assert.equal(render(card({ action: 'subtask_done', keys, targets: ['step'] })), 'gr8r subtask_done AA-201 step');
  assert.equal(render(card({ action: 'task_create', project: 'AA', title: 'Plan\nrelease', description: 'Body' })), 'gr8r task_create [AA] "Plan release"');
  assert.equal(render(card({ action: 'task_update', keys: ['AA-201', 'AA-202'], status: 'review' })), 'gr8r task_update AA-201, AA-202 review');
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await client.request('POST', '/tasks', { project: 'AA', title: 'Release', descMarkdown: 'Longer details' });
  const args = { action: 'task_view', keys };
  const view = card(args);
  const result = await invoke(args);
  view.updateResult(result);
  const collapsed = render(view);
  assert.match(collapsed, /^gr8r task_view AA-201\n✓ AA-201 Release/);
  assert.match(collapsed, /to expand/);
  assert.doesNotMatch(collapsed, /Longer details/);
  view.setExpanded(true);
  assert.ok(render(view, 180).endsWith(result.structuredContent.text));
  assert.match(render(view), /Longer details/);
  const create = { action: 'task_create', project: 'AA', title: `Check ${'🧪'.repeat(60)}` };
  const created = card(create);
  created.updateResult(await invoke(create));
  const narrow = render(created, 36);
  assert.match(narrow, /✓ Created AA-202.*\n.*\n.*to expand/u);
  assert.equal(narrow.split('\n').length, 4);
  assert.doesNotMatch(render(created, 200), /to expand/);
  const batch = { action: 'task_done', keys: ['AA-201', 'AA-999'] };
  const failure = card(batch);
  failure.updateResult(await invoke(batch));
  assert.match(render(failure), /Stopped at AA-999.*\n1 change\(s\) applied: AA-201/);
});

test('expanded Pi cards show the distinct sanitized mutation text hidden by compact receipts', async t => {
  const { client, invoke, tool } = await startWorkspace(t);
  const { card, render } = await cardRenderer(tool);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await client.request('POST', '/tasks', { project: 'AA', title: 'Release' });
  const comment = { action: 'comment_add', keys: ['AA-201'] };
  for (const [args, expected] of [
    [{ ...comment, text: 'First comment' }, 'First comment'],
    [{ ...comment, text: 'Second\u0007comment\nNext line' }, 'Second comment\nNext line'],
    [{ action: 'task_update', keys: comment.keys, description: 'Updated description' }, 'Updated description'],
    [{ action: 'doc_upsert', project: 'AA', title: 'Guide', body: 'Document contents' }, 'Document contents'],
  ]) {
    const view = card(args);
    const result = await invoke(args);
    view.updateResult(result);
    const collapsed = render(view);
    assert.doesNotMatch(collapsed, /First|Second|Next line|Updated description|Document contents/);
    assert.match(collapsed, /to expand/);
    view.setExpanded(true);
    const expanded = render(view);
    assert.ok(expanded.includes(expected), expanded);
    assert.ok(expanded.includes(result.structuredContent.text));
  }
});

test('/gr8r lists active claims and in-progress tasks, scopes by project and opens tasks without a model turn', async t => {
  const { client, call, command, ctx } = await startWorkspace(t);
  for (const key of ['AA', 'BB', 'CC']) await client.request('POST', '/projects', { name: key, key });
  await call({ action: 'task_create', project: 'AA', title: 'Idle' });
  await call({ action: 'task_create', project: 'AA', title: 'Reserved', description: 'Next steps' });
  await call({ action: 'task_claim', keys: ['AA-202'], status: 'todo' });
  await call({ action: 'task_create', project: 'BB', title: 'Working', status: 'progress' });
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const { initTheme } = await import('@earendil-works/pi-coding-agent');
  const { getKeybindings, stripTerminalSequences } = await import('@earendil-works/pi-tui');
  initTheme('dark');
  const screens = [];
  const keys = [];
  const tui = { terminal: { rows: 20 }, requestRender() {} };
  const theme = { bold: s => s, fg: (_, s) => s, bg: (_, s) => s };
  const custom = factory => {
    const done = t.mock.fn();
    const panel = factory(tui, theme, getKeybindings(), done);
    do {
      screens.push(stripTerminalSequences(panel.render(100).join('\n')));
      assert.ok(keys.length, 'Unexpected screen');
      panel.handleInput(keys.shift());
    } while (!done.mock.callCount());
    return done.mock.calls[0].arguments[0];
  };
  const notify = t.mock.fn();
  const run = arg => command.handler(arg, { ...ctx, mode: 'tui', hasUI: true, ui: { custom, notify } });
  keys.push('\x1b');
  await run('');
  assert.doesNotMatch(screens[0], /Idle/);
  assert.match(screens[0], /→ AA-202.*pi:Slice worker.*Reserved/);
  assert.match(screens[0], /BB-201.*Working/);
  assert.equal(notify.mock.callCount(), 0);
  assert.equal(requests.mock.callCount(), 1);
  keys.push('\r', 'q', '\x1b');
  await run(' aa ');
  assert.doesNotMatch(screens[1], /BB-201|Idle/);
  assert.match(screens[2], /AA-202.*Reserved[\s\S]*Next steps[\s\S]*back/);
  assert.equal(screens[3], screens[1]);
  keys.push('\r');
  await run('bb-201');
  assert.match(screens[4], /BB-201.*Working[\s\S]*close/);
  assert.equal(notify.mock.callCount(), 0);
  await run('AA-999');
  assert.match(notify.mock.calls[0].arguments[0], /Task not found.*AA-999/);
  assert.equal(notify.mock.calls[0].arguments[1], 'error');
  await run('CC');
  assert.match(notify.mock.calls[1].arguments[0], /No claimed or in-progress tasks/);
  await run('AA BB');
  assert.deepEqual(notify.mock.calls[2].arguments, ['Usage: /gr8r [project|key]', 'warning']);
  assert.deepEqual(
    requests.mock.calls.map(c => c.arguments[0]),
    ['GET', 'GET', 'GET', 'GET', 'GET', 'GET'],
  );
});

test('/gr8r returns to the list if a task disappears after selection', async t => {
  const { client, call, command, ctx } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  await call({ action: 'task_create', project: 'AA', title: 'Removed', status: 'progress' });
  const notify = t.mock.fn();
  const select = t.mock.fn();
  select.mock.mockImplementationOnce(async (_, options) => {
    await client.request('DELETE', '/tasks/AA-201');
    return options[0];
  });
  await command.handler('AA', { ...ctx, mode: 'rpc', hasUI: true, ui: { select, notify } });
  assert.match(notify.mock.calls[0].arguments[0], /Task not found/);
  assert.equal(notify.mock.calls[0].arguments[1], 'error');
  assert.equal(select.mock.callCount(), 2);
  assert.deepEqual(select.mock.calls[1].arguments, select.mock.calls[0].arguments);
});

test('task viewer scrolls by line, page and wheel, clamping at the edges and on resize', async t => {
  const { showTask } = await import('../../extensions/gr8r-view.js');
  const { getKeybindings } = await import('@earendil-works/pi-tui');
  const done = t.mock.fn();
  const tui = { terminal: { rows: 8 }, requestRender() {} };
  const theme = { bold: s => s, fg: (_, s) => s, bg: (_, s) => s };
  const ctx = { mode: 'tui', ui: { custom: factory => factory(tui, theme, getKeybindings(), done) } };
  const text = Array.from({ length: 16 }, (_, i) => `Line ${i + 1}`).join('\n');
  const view = showTask(ctx, text, false);
  const top = () => view.render(70)[0].trim();
  assert.equal(top(), 'Line 1');
  for (const [input, line] of [
    ['\x1b[B', 2],
    ['\x1b[6~', 7],
    ['\x1b[A', 6],
    ['\x1b[5~', 1],
  ]) {
    view.handleInput(input);
    assert.equal(top(), `Line ${line}`);
  }
  view.handleMouse({ type: 'wheel', wheelDelta: 30 });
  assert.equal(top(), 'Line 12');
  assert.deepEqual(view.handleMouse({ type: 'wheel', wheelDelta: 1 }), { handled: true, render: false });
  tui.terminal.rows = 12;
  assert.equal(top(), 'Line 8');
  view.handleInput('\x1b');
  assert.equal(done.mock.callCount(), 1);
});

test('session shutdown closes Pi keep-alive connections without closing other clients', { timeout: 2000 }, async t => {
  const { client, server, call, emit } = await startWorkspace(t);
  const connected = once(server, 'connection');
  await call({ action: 'status' });
  const [socket] = await connected;
  const closed = once(socket, 'close');
  await client.request('GET', '/workspace');
  const [other] = Object.values(client.transport.agent.freeSockets).flat();
  await emit('session_shutdown');
  await closed;
  assert.equal(other.destroyed, false);
});

test('Pi inbox pages reach notifications past the first server page', async t => {
  const { client, call } = await startWorkspace(t);
  const notifs = Array.from({ length: 201 }, (_, i) => ({ id: `n${i}`, at: i, read: false, text: `Item ${i}` }));
  await client.request('POST', '/sync', { baseRev: 0, state: { data: { tasks: [], notifs } } });
  const page = await call({ action: 'inbox', offset: 199, limit: 1 });
  assert.match(page.text, /200-200 of 201/);
  assert.equal(page.structuredContent.nextOffset, 200);
  const last = await call({ action: 'inbox', offset: page.structuredContent.nextOffset });
  assert.match(last.text, /201-201 of 201/);
  assert.match(last.text, /Item 0/);
  assert.equal(last.structuredContent.nextOffset, undefined);
});

test('Pi inbox forwards a default limit of 25 to the server and keeps explicit limits', async t => {
  const { call } = await startWorkspace(t);
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  await call({ action: 'inbox' });
  await call({ action: 'inbox', offset: 10, limit: 5 });
  assert.deepEqual(
    requests.mock.calls.map(c => c.arguments.slice(0, 2)),
    [
      ['GET', '/inbox?limit=25'],
      ['GET', '/inbox?offset=10&limit=5'],
    ],
  );
});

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
  const override = await call({ action: 'comment_add', keys: ['AA-201'], text: 'Explicit attribution', agent: 'someone-else' });
  assert.deepEqual(override.details.keys, ['AA-201']);
  const fallback = await invoke({ action: 'comment_add', keys: ['AA-201'], text: 'From session ID' }, undefined, {
    sessionManager: { ...ctx.sessionManager, getSessionName: () => undefined },
  });
  assert.equal(fallback.isError, undefined, fallback.content[0].text);
  const detail = await call({ action: 'task_view', keys: ['AA-201', dependent.details.keys[0]] });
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

test('task receipts show one unchecked result from the returned task without extra reads or implicit completion', async t => {
  const { call, client } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const subtasks = ['Build', `Check\n  rollout ${'🧪'.repeat(100)}`, 'Publish', 'Later'];
  const created = await call({ action: 'task_create', project: 'AA', title: 'Release', subtasks });
  const keys = created.details.keys;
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
    requests.mock.calls.map(c => c.arguments[0]),
    ['POST', 'POST', 'GET', 'PATCH', 'PATCH', 'PATCH', 'PATCH'],
  );
  const { task } = await client.request('GET', '/tasks/AA-201');
  assert.equal(task.status, 'done');
  assert.deepEqual(
    task.subtasks.map(s => s.done),
    [true, false, true, false],
  );
  assert.deepEqual(Object.keys(marked.details).sort(), ['action', 'count', 'keys', 'rev']);
});

test('parallel completion receipts show which checklist is newer when the second call commits first', async t => {
  const { client, call } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const created = await call({ action: 'task_create', project: 'AA', title: 'Release', subtasks: ['Build', 'Publish', 'Verify'] });
  const keys = created.details.keys;
  await call({ action: 'subtask_done', keys, targets: ['1', '2'] });

  // Pi presents results in call order. Hold only the final subtask write until the close commits.
  const closed = Promise.withResolvers();
  const request = Gr8rClient.prototype.request;
  const requests = t.mock.method(Gr8rClient.prototype, 'request', async function (method, path, body) {
    if (path.includes('/subtasks/')) await closed.promise;
    return request.call(this, method, path, body);
  });
  const [marked, done] = await Promise.all([
    call({ action: 'subtask_done', keys, targets: ['3'] }),
    call({ action: 'task_done', keys }).finally(closed.resolve),
  ]);
  assert.equal(requests.mock.callCount(), 3);
  assert.ok(marked.details.rev > done.details.rev);
  assert.equal(marked.text, `Completed 1 subtask on AA-201 (3/3 done) · rev ${marked.details.rev}.`);
  assert.equal(done.text, `Updated 1 task.\nAA-201 [done] Release · subtasks 2/3 · rev ${done.details.rev} · unchecked #3: Verify`);
});

test('batch closures keep unchecked items with their own task and stay quiet for one-offs and completed lists', async t => {
  const { client, call } = await startWorkspace(t);
  await client.request('POST', '/projects', { name: 'Alpha', key: 'AA' });
  const create = (title, subtasks) => call({ action: 'task_create', project: 'AA', title, subtasks });
  const one = await create('One-off');
  assert.doesNotMatch(one.text, /subtasks|unchecked/);
  await create('Ready', ['Check']);
  await create('Deferred', ['Run audit']);
  await create('Follow-up', ['Notify']);
  const complete = await call({ action: 'subtask_done', keys: ['AA-202'], all: true });
  assert.match(complete.text, /1\/1 done\) · rev \d+\.$/);
  const batch = await call({ action: 'task_update', keys: ['AA-201', 'AA-202', 'AA-203', 'AA-204'], status: 'done' });
  assert.deepEqual(batch.text.split('\n'), [
    'Updated 4 tasks.',
    'AA-201 [done] One-off',
    'AA-202 [done] Ready',
    `AA-203 [done] Deferred · subtasks 0/1 · rev ${batch.details.rev - 1} · unchecked #1: Run audit`,
    `AA-204 [done] Follow-up · subtasks 0/1 · rev ${batch.details.rev} · unchecked #1: Notify`,
  ]);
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
  await client.request('POST', '/tasks', { project: 'AA', title: 'First', subtasks: ['Deferred audit'] });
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
  const { task } = await client.request('GET', '/tasks/AA-201');
  assert.equal(task.status, 'done');
  assert.equal(task.subtasks[0].done, false);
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
  const { client, call, emit } = await startWorkspace(t);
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

  // A failed removal must not skip another output or leave stale paths for a later shutdown.
  const second = /Full output: (.+?result\.txt)\./.exec((await call(args)).text)[1];
  const originalRm = rm;
  const failure = new Error('busy');
  const remove = t.mock.method(fs, 'rm', async (dir, opts) => {
    if (join(dir, 'result.txt') === saved) throw failure;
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

test('ensureDiscovery requests deferred images when inspecting the session branch', async () => {
  const { emit, notify } = register();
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
  await emit('session_start', { type: 'session_start', reason: 'startup' }, ctx);
  await emit('session_tree', {}, ctx);
  assert.deepEqual(calls, [
    [undefined, { images: 'defer' }],
    [undefined, { images: 'defer' }],
  ]);
});

async function recoverySession(t) {
  let sequence = 0;
  const branch = [{ type: 'message', id: 'root', message: { role: 'user', content: 'Start' } }];
  const appendEntry = (customType, data) => branch.push({ type: 'custom', id: `custom-${++sequence}`, customType, data });
  const { client, ctx, invoke, emit, events } = await startWorkspace(t, appendEntry);
  const manager = ctx.sessionManager;
  manager.getBranch = () => branch.slice();
  manager.getLeafId = () => branch.at(-1)?.id;
  const lifecycle = name => emit(name, { type: name }, ctx);
  await lifecycle('session_start');
  await client.request('POST', '/projects', { key: 'AA', name: 'Recovery' });
  const create = (title, fields) => client.request('POST', '/tasks', { project: 'AA', title, ...fields });
  const evidence = (overrides = {}, bus = events) => {
    const sections = [];
    bus.emit(
      'pi-posthorse:recovery-evidence',
      Object.freeze({
        version: 1,
        sessionId: manager.getSessionId(),
        branchLeafId: branch.at(-1).id,
        chainStartId: null,
        cwd: process.cwd(),
        maxChars: 800,
        ...overrides,
        addSection: section => sections.push(section),
      }),
    );
    assert.ok(sections.length <= 1);
    return sections.join('');
  };
  const expect = (pattern, options, bus) => t.waitFor(() => assert.match(evidence(options, bus), pattern));
  // Like Pi, dispatch tool_result before appending the final top-level message.
  const record = async (toolName, input, result, nested) => {
    const id = `call-${++sequence}`;
    const call = { type: 'toolCall', id, name: nested ? 'codemode' : toolName, arguments: nested ? { code: '/* suppressed */' } : input };
    const assistant = `assistant-${sequence}`;
    branch.push({ type: 'message', id: assistant, message: { role: 'assistant', content: [call] } });
    const receipt = { role: 'toolResult', toolName, toolCallId: nested ? `${id}/1` : id, ...result };
    await emit('tool_result', { type: 'tool_result', input, ...receipt, ...(nested && { parentToolCallId: id }) }, ctx);
    const message = nested ? { role: 'toolResult', toolName: 'codemode', toolCallId: id, content: [] } : receipt;
    branch.push({ type: 'message', id: `result-${sequence}`, message });
    return assistant;
  };
  const direct = async (input, nested = false) => {
    const result = await invoke(input);
    await record('gr8r', input, result, nested);
    return result;
  };
  const bash = (command, output, options = {}, nested = false) =>
    record('bash', { command }, { content: [{ type: 'text', text: output }], ...options }, nested);
  const cli = async (args, nested = false) => {
    const lines = [];
    assert.equal(await runCli(args, { stdout: line => lines.push(line) }), 0);
    const command = `gr8r ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}`;
    const output = lines.join('\n');
    return bash(command, output, nested ? { content: [], structuredContent: { output, truncated: false, exit_code: 0 } } : {}, nested);
  };
  return { client, ctx, create, lifecycle, evidence, expect, direct, bash, cli, branch };
}

test('recovery uses only confirmed direct mutations, including the applied prefix of a failed batch', async t => {
  const { create, direct, evidence, expect, lifecycle } = await recoverySession(t);
  await create('First');
  await create('Second', { subtasks: ['Check'] });
  const keys = ['AA-201', 'AA-202'];
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  for (const input of [
    { action: 'tasks' },
    { action: 'task_view', keys },
    { action: 'search', query: 'First' },
    { action: 'status' },
    { action: 'inbox' },
    { action: 'doc_upsert', project: 'AA', title: 'AA-201' },
    { action: 'doc_view', project: 'AA', doc: 'AA-201' },
    { action: 'task_claim', keys: ['AA-999'] },
  ])
    await direct(input);
  await lifecycle('agent_settled');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(evidence(), '');
  assert.deepEqual(
    requests.mock.calls.filter(call => call.arguments[0] === 'GET' && call.arguments[1].startsWith('/tasks/')).map(call => call.arguments[1]),
    ['/tasks/AA-201', '/tasks/AA-202'],
  );
  const partial = await direct({ action: 'task_update', title: 'Changed', keys: ['AA-201', 'AA-999', 'AA-202'] });
  assert.equal(partial.isError, true);
  await expect(/AA-201 \[\w+\] Changed/);
  assert.doesNotMatch(evidence(), /AA-999|AA-202/);
  await direct({ action: 'task_done', keys: ['AA-201'] });
  assert.equal(evidence(), '');
  await direct({ action: 'task_claim', keys: ['AA-202'] });
  await expect(/AA-202/);
  await direct({ action: 'task_release', keys: ['AA-202'] });
  assert.equal(evidence(), '');
  await direct({ action: 'subtask_done', keys: ['AA-202'], targets: ['1'] });
  await expect(/AA-202 .*subtasks 1\/1/);
  await direct({ action: 'task_done', keys: ['AA-202'] });
  assert.equal(evidence(), '');
  await create('Third');
  await direct({ action: 'comment_add', keys: ['AA-203'], text: 'Private comment' });
  await expect(/AA-203/);
  assert.doesNotMatch(evidence(), /Private comment/);
  await direct({ action: 'task_cancel', keys: ['AA-203'] });
  assert.equal(evidence(), '');
});

test('recovery checks branch bounds synchronously before turn_end and restores only ancestral receipts', async t => {
  const { direct, branch, evidence, expect, lifecycle, ctx } = await recoverySession(t);
  await direct({ action: 'task_create', project: 'AA', title: 'Before' });
  const first = branch.at(-1).id;
  await expect(/AA-201/);
  const split = branch.length;
  await direct({ action: 'task_create', project: 'AA', title: 'After' });
  const second = branch.at(-1).id;
  await expect(/AA-202/);
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  branch.push({ type: 'message', id: 'new-leaf', message: { role: 'assistant', content: [] } });
  const section = evidence({ chainStartId: second });
  assert.match(section, /^Gr8r Studio \(last checked \d{4}-\d\d-\d\dT[\d:.]+Z; verify before acting\):\nAA-202 /);
  assert.doesNotMatch(section, /Before/);
  assert.match(evidence({ branchLeafId: first }), /Before/);
  assert.doesNotMatch(evidence({ branchLeafId: first }), /After/);
  for (const invalid of [
    { version: 2 },
    { sessionId: 'another' },
    { branchLeafId: 'other' },
    { branchLeafId: null },
    { chainStartId: 'other' },
    { chainStartId: second, branchLeafId: first },
    { chainStartId: 'new-leaf' },
  ]) {
    assert.equal(evidence(invalid), '');
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.mock.callCount(), 0);
  await lifecycle('turn_end');
  branch.splice(split, Infinity, { id: 'sibling', type: 'message', message: { role: 'user', content: 'Different branch' } });
  ctx.sessionManager.getBranch = (...args) => {
    if (args.length) throw new TypeError('legacy host');
    return branch;
  };
  await lifecycle('session_tree');
  await expect(/Before/);
  assert.doesNotMatch(evidence(), /After/);
  assert.equal(evidence({ chainStartId: second }), '');
});

test('bash recovery matches real CLI receipts, nested codemode results and JSON batches, never queried tasks', async t => {
  const { create, cli, direct, evidence, expect, branch, ctx, lifecycle } = await recoverySession(t);
  await create('Ready', { status: 'todo', subtasks: ['Test'] });
  await cli(['task', 'view', 'AA-201', '--json']);
  await cli(['tasks', '--json']);
  await cli(['search', 'Ready']);
  assert.equal(evidence(), '');
  const assistant = await cli(['--json', 'task', 'claim', '--next', '-p', 'AA'], true);
  await expect(/AA-201/, { chainStartId: assistant });
  const custom = branch.find(entry => entry.type === 'custom');
  assert.equal(custom.customType, 'gr8r-recovery:mutation');
  assert.doesNotMatch(JSON.stringify(custom.data), /Ready|Test|gr8r task/);
  assert.equal(evidence({ chainStartId: custom.id }), '');
  await direct({ action: 'task_create', project: 'AA', title: 'Nested direct' }, true);
  await expect(/AA-202/);
  const restarted = register();
  await restarted.emit('session_start', {}, ctx);
  await expect(/AA-202.*\nAA-201/, {}, restarted.events);
  await restarted.emit('session_shutdown');
  assert.equal(restarted.events.listenerCount('pi-posthorse:recovery-evidence'), 0);
  await cli(['task', 'release', 'AA-201']);
  await cli(['task', 'delete', 'AA-202', '--yes', '--json']);
  assert.equal(evidence(), '');
  await cli(['task', 'start', 'AA-201'], true);
  await expect(/AA-201 \[progress\]/);
  await cli(['task', 'release', 'AA-201', '--json']);
  assert.equal(evidence(), '');
  await cli(['subtask', 'done', 'AA-201', '1']);
  await expect(/subtasks 1\/1/);
  await cli(['task', 'update', 'AA-201', '--status', 'done']);
  assert.equal(evidence(), '');
  await cli(['task', 'create', 'Other task', '-p', 'AA']);
  await expect(/Other task/);
  const other = evidence().match(/\n(AA-\d+) /)[1];
  await cli(['task', 'update', 'AA-201', other, '--status', 'review', '--json']);
  await expect(/Other task.*\nAA-201 \[review\]/);
  await cli(['task', 'cancel', 'AA-201', other]);
  assert.equal(evidence(), '');
  await cli(['task', 'reopen', 'AA-201']);
  await expect(/AA-201 \[todo\]/);
  await cli(['task', 'update', 'AA-201', '--archive']);
  assert.equal(evidence(), '');
  await lifecycle('session_tree');
  assert.equal(evidence(), '');
});

test('bash recovery rejects failed, ambiguous, truncated or cross-workspace receipts and incidental key mentions', async t => {
  const { bash, create, evidence, lifecycle } = await recoverySession(t);
  await create('Ready');
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const command = 'gr8r task start AA-201';
  const receipt = 'Updated AA-201 -> progress: Ready [rev 1]';
  for (const invalid of [
    'echo gr8r task start AA-201',
    'gr8r task view AA-201',
    'gr8r task claim AA-201',
    'gr8r task start AA-202',
    `false && ${command}`,
    `${command} | tail`,
    `GR8R_URL=https://elsewhere ${command}`,
    `${command} --url=https://elsewhere`,
    'gr8r search "gr8r task start AA-201"',
    'gr8r task view AA-201 --json',
  ])
    await bash(invalid, receipt);
  for (const output of ['AA-201 is ready', `Maybe ${receipt}`, `${receipt}\nmore text`, `${receipt}\nUpdated AA-202 -> todo: Not changed [rev 1]`])
    await bash(command, output);
  for (const options of [
    { isError: true },
    { structuredContent: { output: receipt, truncated: true } },
    { structuredContent: { output: receipt, exit_code: 1 } },
    { structuredContent: { output: 'wrong output' } },
    { details: { truncation: { truncated: true } } },
  ])
    await bash(command, receipt, options);
  await lifecycle('agent_settled');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(evidence(), '');
});

test('recovery refreshes live progress and blockers, retaining only the latest three compact complete lines', async t => {
  const { create, client, direct, evidence, expect, lifecycle } = await recoverySession(t);
  await create('Dependency');
  await direct({ action: 'task_create', project: 'AA', title: 'First\nstep', description: 'Private body', deps: ['AA-201'], subtasks: ['Check'] });
  await expect(/First step · subtasks 0\/1 · blocked by AA-201 · rev \d+ · unchecked #1: Check$/);
  assert.doesNotMatch(evidence(), /Private body/);
  await client.markSubtasksDone('AA-202', ['1']);
  await client.request('PATCH', '/tasks/AA-202', { status: 'review' });
  await lifecycle('agent_settled');
  await expect(/AA-202 \[review\] First step · subtasks 1\/1/);
  assert.doesNotMatch(evidence(), /unchecked/);
  await client.request('PATCH', '/tasks/AA-202', { status: 'done' });
  await lifecycle('agent_settled');
  await expect(/^$/);
  for (const title of ['Old', 'Second', 'Third', 'Latest']) {
    await direct({ action: 'task_create', project: 'AA', title: `${title} ${'🧪'.repeat(100)}` });
  }
  await expect(/Latest.*\n.*Third.*\n.*Second/);
  const section = evidence({ maxChars: 5000 });
  assert.ok(section.length <= 800);
  assert.doesNotMatch(section, /Old|\p{Surrogate}/u);
  const first = section.split('\n').slice(0, 2).join('\n');
  assert.match(first, / · rev \d+$/);
  assert.equal(evidence({ maxChars: first.length }).length, first.length);
  assert.equal(evidence({ maxChars: 50 }), '');
  const deps = [];
  for (let i = 0; i < 12; i++) deps.push((await create(`Dependency ${i}`)).task.key);
  await direct({ action: 'task_update', keys: ['AA-204', 'AA-205', 'AA-206'], deps });
  await expect(/Latest.*blocked by.*\n.*Third.*blocked by/);
  const capped = evidence({ maxChars: 5000 });
  assert.ok(capped.length <= 800);
  assert.equal(capped.split('\n').length, 3);
  assert.match(capped, / · rev \d+$/);
});

test('recovery spends only spare space on unchecked results and persists no preview in nested receipts', async t => {
  const { branch, create, direct, evidence, expect, lifecycle } = await recoverySession(t);
  const keys = [];
  for (const title of ['Oldest', 'Middle', 'Recent']) {
    const subtasks = [`${title}\n  check ${'🧪'.repeat(100)}`, 'Not shown'];
    keys.push((await create(`${title} ${'x'.repeat(150)}`, { subtasks })).task.key);
  }
  await direct({ action: 'task_update', keys, status: 'progress' }, true);
  await expect(/Recent.*\n.*Middle.*\n.*Oldest/);
  const section = evidence({ maxChars: 5000 });
  assert.ok(section.length <= 800);
  assert.equal(section.split('\n').length, 4);
  assert.match(section, /Recent.*unchecked #1: Recent check 🧪+…/u);
  assert.doesNotMatch(section, /Middle check|Oldest check|Not shown|\p{Surrogate}/u);
  const base = section.replace(/ · unchecked .+$/gm, '');
  assert.equal(evidence({ maxChars: base.length }), base);
  assert.deepEqual(
    branch.find(entry => entry.type === 'custom').data.changes,
    keys.map(key => ({ key, remove: false })),
  );
  await direct({ action: 'subtask_done', keys: ['AA-203'], targets: ['1'] }, true);
  await lifecycle('session_tree');
  await expect(/Recent.*subtasks 1\/2.*unchecked #2: Not shown/);
  assert.doesNotMatch(evidence(), /Recent check/);
});

test('recovery promotes earlier mutations when the latest tasks are released, closed or deleted', async t => {
  const { client, create, direct, evidence, expect, lifecycle } = await recoverySession(t);
  const keys = [];
  for (const title of ['A', 'B', 'C', 'D', 'E', 'F']) keys.push((await create(title)).task.key);
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const reads = () => requests.mock.calls.filter(call => call.arguments[0] === 'GET').map(call => call.arguments[1]);
  await direct({ action: 'task_update', keys, status: 'progress' });
  await expect(/AA-206.*\nAA-205.*\nAA-204/);
  assert.deepEqual(reads().sort(), ['/tasks/AA-204', '/tasks/AA-205', '/tasks/AA-206']);

  await direct({ action: 'task_release', keys: ['AA-206'] });
  await expect(/AA-205.*\nAA-204.*\nAA-203/);
  assert.doesNotMatch(evidence(), /AA-206/);
  await client.request('PATCH', '/tasks/AA-205', { status: 'done' });
  await client.request('DELETE', '/tasks/AA-204');
  requests.mock.resetCalls();
  await lifecycle('agent_settled');
  await expect(/AA-203.*\nAA-202.*\nAA-201/);
  assert.equal(evidence().split('\n').length, 4);
  assert.deepEqual(reads().sort(), ['/tasks/AA-201', '/tasks/AA-202', '/tasks/AA-203', '/tasks/AA-204', '/tasks/AA-205']);
});

test('settling skips branch scans and turn_end reuses the indexed leaf after synchronous evidence collection', async t => {
  const { ctx, direct, branch, lifecycle, expect } = await recoverySession(t);
  const scans = t.mock.method(ctx.sessionManager, 'getBranch');
  await lifecycle('agent_settled');
  await lifecycle('turn_end');
  assert.equal(scans.mock.callCount(), 0);

  await direct({ action: 'task_create', project: 'AA', title: 'Before rollover' });
  await expect(/Before rollover/, { chainStartId: branch.at(-1).id });
  scans.mock.resetCalls();
  await lifecycle('turn_end');
  await lifecycle('agent_settled');
  assert.equal(scans.mock.callCount(), 0);
  branch.push({ id: 'new-leaf', type: 'message', message: { role: 'user', content: 'more' } });
  await lifecycle('turn_end');
  await lifecycle('turn_end');
  assert.equal(scans.mock.callCount(), 1);
});

test('recovery coalesces background checks, retains last verification on network failure, and rejects stale generations', async t => {
  const { create, cli, evidence, expect, ctx, lifecycle, branch } = await recoverySession(t);
  await create('Real task');
  await cli(['comment', 'add', 'AA-201', 'Private note']);
  await expect(/Real task/);
  const saved = evidence();
  const reads = [];
  t.mock.method(Gr8rClient.prototype, 'request', function (method, path) {
    assert.equal(method, 'GET');
    assert.equal(path, '/tasks/AA-201');
    const deferred = Promise.withResolvers();
    reads.push({ ...deferred, signal: this.signal });
    return deferred.promise;
  });
  await lifecycle('agent_settled');
  await t.waitFor(() => assert.equal(reads.length, 1));
  await lifecycle('agent_settled');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 1);
  reads[0].reject(new Error('offline'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(evidence(), saved);
  await lifecycle('agent_settled');
  await t.waitFor(() => assert.equal(reads.length, 2));
  await lifecycle('session_tree');
  assert.equal(reads[1].signal.aborted, true);
  await t.waitFor(() => assert.equal(reads.length, 3));
  reads[1].resolve({ task: { key: 'AA-201', title: 'Stale', status: 'todo' }, rev: 10 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(evidence(), '');
  reads[2].resolve({ task: { key: 'AA-201', title: 'Fresh', status: 'progress' }, rev: 11 });
  await expect(/Fresh/);
  await lifecycle('agent_settled');
  await t.waitFor(() => assert.equal(reads.length, 4));
  reads[3].reject(Object.assign(new Error('deleted'), { status: 404 }));
  await expect(/^$/);
  await lifecycle('session_tree');
  await t.waitFor(() => assert.equal(reads.length, 5));
  ctx.sessionManager.getSessionId = () => 'new-session';
  branch.splice(1);
  await lifecycle('session_switch');
  assert.equal(reads[4].signal.aborted, true);
  reads[4].resolve({ task: { key: 'AA-201', title: 'Stale', status: 'todo' }, rev: 12 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(evidence(), '');
});

test('a completion invalidates the cached unchecked item and any pre-completion read still in flight', async t => {
  const { direct, lifecycle, expect, evidence } = await recoverySession(t);
  await direct({ action: 'task_create', project: 'AA', title: 'Release', subtasks: ['Build', 'Verify'] });
  await expect(/unchecked #1: Build/);
  const held = Promise.withResolvers();
  const request = Gr8rClient.prototype.request;
  let before;
  t.mock.method(
    Gr8rClient.prototype,
    'request',
    async function (...args) {
      before = await request.apply(this, args);
      return held.promise;
    },
    { times: 1 },
  );
  await lifecycle('agent_settled');
  await t.waitFor(() => assert.ok(before));
  await direct({ action: 'subtask_done', keys: ['AA-201'], targets: ['1'] });
  assert.doesNotMatch(evidence(), /Build/);
  held.resolve(before);
  await expect(/subtasks 1\/2.*unchecked #2: Verify/);
});

test('gr8r extension defers loading gr8r-actions.js, cli/gr8r.js, and src/core/domain.js until first execute()', async () => {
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
          res.url.endsWith('/cli/gr8r.js') ||
          res.url.endsWith('/src/core/domain.js')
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
  const { beforeExecute, afterExecute } = JSON.parse(stdout);
  assert.deepEqual(beforeExecute, []);
  assert.ok(afterExecute.some(url => url.endsWith('/extensions/gr8r-actions.js')));
  assert.ok(afterExecute.some(url => url.endsWith('/cli/gr8r.js')));
  assert.ok(afterExecute.some(url => url.endsWith('/src/core/domain.js')));
});
