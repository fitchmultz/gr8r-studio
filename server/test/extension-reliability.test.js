import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs, { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { executeGr8rAction } from '../../extensions/gr8r-action-core.js';
import { expectArray, expectString, expectTask, expectToolResult, firstText, isRecord, register, startWorkspace, withEnv } from './extension-harness.js';

/** @import { PiToolDefinition, RegisteredTool, ToolResult } from './extension-harness.js' */

/** @param {unknown} value @returns {value is import('@earendil-works/pi-ai').JsonValue} */
function isJsonValue(value) {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  return isRecord(value) && Object.values(value).every(isJsonValue);
}

/**
 * @param {import('node:test').TestContext} t
 * @param {http.RequestListener} handler
 * @returns {Promise<number>}
 */
async function startStubServer(t, handler) {
  const srv = http.createServer(handler);
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(
    () =>
      new Promise(resolve => {
        srv.closeAllConnections();
        srv.close(() => {
          resolve(undefined);
        });
      }),
  );
  const addr = srv.address();
  assert.ok(addr !== null && typeof addr === 'object');
  return addr.port;
}

/**
 * @param {import('node:test').TestContext} t
 * @param {RegisteredTool} tool
 * @param {(args: unknown, signal?: AbortSignal) => Promise<ToolResult>} invoke
 */
async function createCodemodeRunner(t, tool, invoke) {
  const {
    createCodemodeExtension,
    createEventBus,
    createExtensionRuntime,
    ExtensionRunner,
    initTheme,
    ModelRegistry,
    ModelRuntime,
    SessionManager,
    SettingsManager,
  } = await import('@earendil-works/pi-coding-agent');
  initTheme('dark');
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
  const sessionManager = SessionManager.inMemory();
  const modelRegistry = new ModelRegistry(modelRuntime);
  const ui = new ExtensionRunner([], createExtensionRuntime(), process.cwd(), sessionManager, modelRegistry).getUIContext();
  /** @type {ToolResult | undefined} */
  let lastResult;
  /** @type {import('@earendil-works/pi-coding-agent').ExtensionToolContext} */
  const codemodeCtx = {
    ui,
    mode: 'print',
    hasUI: false,
    cwd: process.cwd(),
    sessionManager,
    modelRegistry,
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
      lastResult = await invoke(args, options?.signal);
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
        result: lastResult,
        isError: lastResult.isError === true,
      };
    },
  };
  return { codemode, codemodeCtx, getLastResult: () => lastResult };
}

await test('a long committed prefix never hides the first batch error', async t => {
  const { api, invoke } = await startWorkspace(t, { projects: ['AA'] });
  const tasks = Array.from({ length: 65 }, (_, i) => ({ title: `Item ${i}` }));
  const created = await api('POST', '/tasks', { project: 'AA', tasks });
  const keys = expectArray(created['tasks']).map(item => expectTask(item).key);
  const partial = await invoke({ action: 'task_update', keys: [...keys, 'AA-999'], priority: 'high' });
  assert.equal(partial.isError, true);
  assert.deepEqual(partial.details.keys, keys);
  assert.match(firstText(partial), /Stopped at AA-999: Task not found: AA-999\n65 change\(s\) applied: AA-201/);
});

await test('native gr8r failures reject through codemode and report which batch changes applied', async t => {
  const { api, invoke, tool } = await startWorkspace(t, { projects: ['AA'] });
  await api('POST', '/tasks', { project: 'AA', title: 'First', subtasks: ['Deferred audit'] });
  await api('POST', '/tasks', { project: 'AA', title: 'Second' });

  const missing = await invoke({ action: 'task_view', keys: ['AA-999'] });
  assert.equal(missing.isError, true);
  assert.match(firstText(missing), /Task not found.*AA-999/);
  assert.match(firstText(missing), /gr8r search/);

  const invalid = await invoke({ action: 'task_create', project: 'AA', ttlMs: 1000 });
  assert.equal(invalid.isError, true);
  assert.match(firstText(invalid), /ttlMs does not apply to task_create/);

  const { codemode, codemodeCtx, getLastResult } = await createCodemodeRunner(t, tool, invoke);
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
  const partial = getLastResult();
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
  const { api, invoke } = await startWorkspace(t, { projects: ['AA'] });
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
  const proxyPort = await startStubServer(t, (req, res) => {
    res.on('close', () => {
      socketClosed.resolve();
    });
    const handle = async () => {
      /** @type {Buffer[]} */
      const chunks = [];
      for await (const rawChunk of req) {
        /** @type {unknown} */
        const chunk = rawChunk;
        chunks.push(chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(expectString(chunk)));
      }
      /** @type {unknown} */
      const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const result = await api(req.method ?? 'GET', (req.url ?? '/').slice('/api'.length), parsedBody);
      reached.resolve(result);
      // The real server committed, but the client has not received a response.
    };
    handle().catch((/** @type {unknown} */ err) => {
      reached.reject(err);
      res.destroy(err instanceof Error ? err : new Error(String(err)));
    });
  });
  process.env['GR8R_URL'] = `http://127.0.0.1:${proxyPort}`;
  const inFlight = invoke({ action: 'task_update', keys: ['AA-201'], title: 'Committed without response' }, controller.signal);
  assert.equal(expectTask((await reached.promise)['task']).title, 'Committed without response');
  controller.abort();
  const interrupted = await inFlight;
  await socketClosed.promise;
  assert.equal(interrupted.isError, true);
  assert.match(firstText(interrupted), /Cancelled.*\n.*unknown outcome.*\n.*task_view/);
});

await test('native gr8r caps large tool replies, saves full output, and cleans remaining temp dirs on shutdown', async t => {
  const { api, call, emit } = await startWorkspace(t, { projects: ['AA'] });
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

await test('non-JSON HTTP 200 HTML response and malformed or whitespace confirmations reject with outcomeUnknown', async t => {
  const htmlPort = await startStubServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>Proxy auth page</body></html>');
  });
  withEnv(t, { GR8R_URL: `http://127.0.0.1:${htmlPort}`, GR8R_TOKEN: 'test-token', GR8R_CONFIG: '/dev/null' });

  const { tool, emit } = register();
  t.after(() => emit('session_shutdown'));
  const ctx = { sessionManager: { getSessionId: () => 'html-session', getSessionName: () => 'tester' } };
  const created = expectToolResult(await tool.execute('call-html', { action: 'task_create', project: 'AA', title: 'Should fail' }, undefined, undefined, ctx));
  assert.equal(created.isError, true);
  assert.equal(created.details.count, 0);
  assert.equal(created.structuredContent, undefined);
  assert.match(firstText(created), /Invalid JSON response.*HTTP 200/);
  assert.match(firstText(created), /unknown outcome/);
  assert.match(firstText(created), /action "tasks" or "search"/);
  assert.doesNotMatch(firstText(created), /action "task_view"/);
  assert.doesNotMatch(firstText(created), /Created \[\]/);

  /** @param {unknown} response @returns {import('../../extensions/gr8r-action-core.js').Gr8rActionClient} */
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

  for (const item of [
    { args: { action: 'task_create', project: 'AA', title: 'Whitespace key' }, response: { rev: 1, task: { key: '   ' } } },
    { args: { action: 'task_create', project: 'AA', title: 'Missing rev' }, response: { rev: '1', task: { key: 'AA-1' } } },
    { args: { action: 'comment_add', keys: ['AA-1'], text: 'Hello' }, response: { rev: 2, comment: { id: '  ', taskKey: 'AA-1' } } },
    { args: { action: 'comment_add', keys: ['AA-1'], text: 'Hello' }, response: { rev: 2, comment: { id: 'c1', taskKey: '\t ' } } },
    { args: { action: 'doc_upsert', project: 'AA', title: 'Doc', body: 'hi' }, response: { rev: 3, doc: { id: '   ' } } },
    { args: { action: 'subtask_done', keys: ['AA-1'], all: true }, response: { rev: 4, task: { key: '  ' } } },
  ]) {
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
