import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  assertArray,
  assertFunction,
  assertRecord,
  assertString,
  callAsyncMethod,
  callMethod,
  createShortTempDir,
  errorMessage,
  getProp,
  importDynamicModule,
  isRecord,
  removeTempDir,
  runCheck,
  runCommandSync,
  startEphemeralGr8rServer,
  verifyPackageGraph,
  writeReportFile,
} from './common.mjs';

/**
 * @import { CellCheckResult, CellId, CellReport, DynamicFn, EphemeralGr8rServer, PlainRecord } from './common.mjs';
 */

/**
 * @typedef {{
 *   readonly backgroundContext: unknown;
 *   readonly serverRuntime: unknown;
 *   readonly testServer: DynamicFn;
 *   readonly testHarness: DynamicFn;
 *   readonly builtInPlugin: DynamicFn;
 *   readonly testModelProvider: string;
 *   readonly fauxAssistantMessage: DynamicFn;
 *   readonly fauxText: DynamicFn;
 *   readonly fauxToolCall: DynamicFn;
 * }} RoamHost
 */

const STAGED_REPO_PATHS = [
  'package.json',
  'roam',
  'skills/gr8r-studio/SKILL.md',
  'extensions/durable',
  'extensions/gr8r-schema.js',
  'extensions/gr8r-action-core.js',
  'extensions/gr8r-shared.js',
  'cli/client-helpers.js',
  'cli/task-format.js',
  'cli/json.js',
  'src/core/constants.js',
  'src/core/dates.js',
  'src/core/domain.js',
  'src/core/markdown.js',
  'src/core/domain',
  'src/data',
];

/**
 * @param {string} repoRoot
 * @returns {{ readonly parentDir: string; readonly stagedRoot: string }}
 */
function stageCleanRoamPluginRepo(repoRoot) {
  const parentDir = createShortTempDir('gr8r-6cell-roam-stage-');
  const stagedRoot = join(parentDir, 'gr8r-studio');
  try {
    mkdirSync(stagedRoot, { recursive: true });
    for (const relPath of STAGED_REPO_PATHS) {
      const src = join(repoRoot, relPath);
      assert.ok(existsSync(src), `Missing required Roam staged path: ${src}`);
      const dst = join(stagedRoot, relPath);
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(src, dst, { recursive: true });
    }
    assert.strictEqual(existsSync(join(stagedRoot, 'node_modules')), false, 'Staged Roam repo MUST NOT contain node_modules');
    return { parentDir, stagedRoot: realpathSync(stagedRoot) };
  } catch (error) {
    removeTempDir(parentDir);
    throw error;
  }
}

/**
 * @param {string} pluginName
 * @returns {{ readonly parentDir: string; readonly pluginDir: string }}
 */
function stageMinimalSiblingPlugin(pluginName) {
  const parentDir = createShortTempDir('gr8r-6cell-roam-sib-');
  const dir = join(parentDir, pluginName);
  const pkgSlug = pluginName.replace(/[^a-z0-9-]+/gi, '-');
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'plugin.json'),
      `${JSON.stringify(
        {
          name: pluginName,
          version: '1.0.0',
          title: `Compat Sibling (${pluginName})`,
          description: 'Minimal sibling plugin for Roam coexistence verification.',
          default: 'on',
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: `@compat/${pkgSlug}`, private: true, version: '1.0.0', type: 'module' }, null, 2)}\n`);
    writeFileSync(
      join(dir, 'worker.js'),
      `import { defineFacet } from '@earendil-works/pi-roam/v1';
import { defineExtension, defineTool } from '@earendil-works/pi-roam/v1/worker';
import { HarnessPlugins } from '@earendil-works/pi-roam/v1/worker/harness';

export default defineFacet((_host, self) => {
  const tool = defineTool({
    name: 'compat_roam_ping',
    description: 'Return a deterministic sibling ping.',
    parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
    direct: true,
    execute: async rawArgs => {
      const tag = typeof rawArgs === 'object' && rawArgs !== null && typeof rawArgs.tag === 'string' ? rawArgs.tag : 'empty';
      return { output: [{ type: 'text', text: 'SIBLING_ROAM_PONG:' + tag }], details: { tag } };
    },
  });
  self.contribute(HarnessPlugins, [defineExtension({ name: ${JSON.stringify(pluginName)}, tools: [tool] })]);
});
`,
    );
    return { parentDir, pluginDir: realpathSync(dir) };
  } catch (error) {
    removeTempDir(parentDir);
    throw error;
  }
}

/**
 * @param {CellId} cell
 * @param {string} roamRoot
 * @param {string} expectedAncestor
 * @param {string} stagedRoot
 * @returns {Promise<{ readonly host: RoamHost; readonly graph: Record<string, string> }>}
 */
async function loadRoamHost(cell, roamRoot, expectedAncestor, stagedRoot) {
  const anchor = join(roamRoot, 'package.json');
  const graph = verifyPackageGraph(
    anchor,
    expectedAncestor,
    [
      '@earendil-works/pi-roam',
      '@earendil-works/chord',
      '@earendil-works/pi-durable',
      '@earendil-works/pi-env',
      '@earendil-works/pi-ai',
      '@earendil-works/pi-schema',
    ],
    '1.12.0',
    cell === 6 ? expectedAncestor : undefined,
  );
  /** @type {unknown} */
  const rawManifest = JSON.parse(readFileSync(join(stagedRoot, 'roam/plugin.json'), 'utf8'));
  const manifest = assertRecord(rawManifest, 'roam/plugin.json');
  assert.strictEqual(manifest.name, 'fitchmultz.gr8r', `Expected roam plugin name fitchmultz.gr8r, got ${String(manifest.name)}`);
  graph['fitchmultz.gr8r'] = stagedRoot;

  const [v1, serverApi, worker, testing] = await Promise.all([
    importDynamicModule(join(roamRoot, 'dist/src/api/v1/index.js')),
    importDynamicModule(join(roamRoot, 'dist/src/api/v1/server.js')),
    importDynamicModule(join(roamRoot, 'dist/src/api/v1/worker.js')),
    importDynamicModule(join(roamRoot, 'dist/src/api/v1/testing.js')),
  ]);
  assert.ok(serverApi.ServerRuntime !== undefined, 'pi-roam/v1/server must export ServerRuntime');

  return {
    graph,
    host: {
      backgroundContext: v1.BACKGROUND_CONTEXT,
      serverRuntime: serverApi.ServerRuntime,
      testServer: assertFunction(testing.testServer, 'testing.testServer'),
      testHarness: assertFunction(testing.testHarness, 'testing.testHarness'),
      builtInPlugin: assertFunction(testing.builtInPlugin, 'testing.builtInPlugin'),
      testModelProvider: assertString(testing.TEST_MODEL_PROVIDER, 'testing.TEST_MODEL_PROVIDER'),
      fauxAssistantMessage: assertFunction(worker.fauxAssistantMessage, 'worker.fauxAssistantMessage'),
      fauxText: assertFunction(worker.fauxText, 'worker.fauxText'),
      fauxToolCall: assertFunction(worker.fauxToolCall, 'worker.fauxToolCall'),
    },
  };
}

/**
 * @param {unknown} message
 * @returns {string}
 */
function messageText(message) {
  if (!isRecord(message)) {
    return '';
  }
  const content = message.content;
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content.map(part => (isRecord(part) && typeof part.text === 'string' ? part.text : '')).join('\n');
}

/**
 * @param {PlainRecord} ctx
 * @returns {string}
 */
function latestUserText(ctx) {
  const msgs = assertArray(ctx.messages, 'ctx.messages');
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    if (isRecord(msg) && msg.role === 'user') {
      return messageText(msg);
    }
  }
  return '';
}

/**
 * @param {PlainRecord} ctx
 * @returns {PlainRecord | undefined}
 */
function lastNonSystemMessage(ctx) {
  const msgs = assertArray(ctx.messages, 'ctx.messages');
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    if (isRecord(msg) && msg.role !== 'system') {
      return msg;
    }
  }
  return;
}

/**
 * @param {RoamHost} host
 * @param {string} name
 * @param {PlainRecord} args
 * @param {string} [id]
 * @returns {unknown}
 */
function makeCall(host, name, args, id) {
  const block = id === undefined ? host.fauxToolCall(name, args) : host.fauxToolCall(name, args, { id });
  return host.fauxAssistantMessage([block], { stopReason: 'toolUse' });
}

/**
 * @param {RoamHost} host
 * @param {string} text
 * @returns {unknown}
 */
function makeText(host, text) {
  return host.fauxAssistantMessage([host.fauxText(text)]);
}

/**
 * @param {unknown} parsed
 * @returns {readonly unknown[] | undefined}
 */
function extractCheckFindings(parsed) {
  if (Array.isArray(parsed)) {
    return assertArray(parsed, 'plugin check findings');
  }
  if (isRecord(parsed) && Array.isArray(parsed.findings)) {
    return assertArray(parsed.findings, 'plugin check findings');
  }
  return;
}

/**
 * @param {CellCheckResult[]} checks
 * @param {string} roamCli
 * @param {string} stagedRoot
 * @returns {Promise<void>}
 */
async function checkPluginCli(checks, roamCli, stagedRoot) {
  await runCheck(checks, 'roam: pi-roam plugin check exit 0 & zero findings', async () => {
    const isJs = roamCli.endsWith('.js') || roamCli.endsWith('.mjs');
    const cmd = isJs ? process.execPath : roamCli;
    const args = isJs ? [roamCli, 'plugin', 'check', stagedRoot, '--json'] : ['plugin', 'check', stagedRoot, '--json'];
    const res = runCommandSync(cmd, args, { cwd: stagedRoot, env: process.env, timeoutMs: 60_000 });
    assert.equal(res.status, 0, `pi-roam plugin check failed (exit ${String(res.status)}):\n${res.stdout}\n${res.stderr}`);
    /** @type {unknown} */
    const parsed = JSON.parse(res.stdout);
    const findings = extractCheckFindings(parsed);
    assert.ok(findings !== undefined, `Unexpected plugin check JSON output: ${res.stdout}`);
    assert.deepEqual(findings, [], `pi-roam plugin check must emit zero findings, got: ${JSON.stringify(findings)}`);
    return '0 findings (exit 0)';
  });
}

/**
 * @param {unknown} harness
 * @returns {Promise<ReadonlyMap<string, string>>}
 */
async function readSectionsMap(harness) {
  const raw = await callAsyncMethod(harness, 'sections');
  assert.ok(raw instanceof Map, `Expected harness.sections() to return a Map, got ${typeof raw}`);
  return /** @type {ReadonlyMap<string, string>} */ (raw);
}

/**
 * @param {unknown} harness
 * @returns {Promise<readonly PlainRecord[]>}
 */
async function readToolResults(harness) {
  const raw = assertArray(await callAsyncMethod(harness, 'results'), 'harness.results()');
  return raw.map((item, idx) => assertRecord(item, `results[${idx}]`));
}

/**
 * @param {PlainRecord} ctx
 * @returns {readonly string[]}
 */
function emittedGr8rSections(ctx) {
  /** @type {string[]} */
  const deltas = [];
  const msgs = Array.isArray(ctx.messages) ? ctx.messages : [];
  for (const msg of msgs) {
    if (isRecord(msg) && msg.role === 'system' && isRecord(msg.sections) && typeof msg.sections.gr8r === 'string') {
      deltas.push(msg.sections.gr8r);
    }
  }
  return deltas;
}

/**
 * @param {RoamHost} host
 * @param {string} taskTitle
 * @param {string} postRestartTitle
 * @param {(prompt: string, emittedSections: readonly string[]) => void} onPromptObserved
 * @returns {(requestContext: unknown) => unknown}
 */
function buildRoamResponder(host, taskTitle, postRestartTitle, onPromptObserved) {
  return requestContext => {
    const ctx = assertRecord(requestContext, 'roam requestContext');
    const last = lastNonSystemMessage(ctx);
    if (last?.role === 'toolResult') {
      return makeText(host, `ROAM_TOOL_ACK:${messageText(last).slice(0, 60)}`);
    }
    const prompt = latestUserText(ctx);
    onPromptObserved(prompt, emittedGr8rSections(ctx));
    if (prompt.includes('ROAM_CREATE_POST_RESTART_TASK')) {
      return makeCall(host, 'gr8r', { action: 'task_create', project: 'AA', title: postRestartTitle }, 'roam-create-post-restart');
    }
    if (prompt.includes('ROAM_STATUS_POST_RESTART')) {
      return makeCall(host, 'gr8r', { action: 'status' }, 'roam-status-post-restart');
    }
    if (prompt.includes('ROAM_STATUS_AFTER_RELOAD')) {
      return makeCall(host, 'gr8r', { action: 'status' }, 'roam-status-post-reload');
    }
    if (prompt.includes('ROAM_STATUS')) {
      return makeCall(host, 'gr8r', { action: 'status' }, 'roam-status');
    }
    if (prompt.includes('ROAM_CREATE_TASK')) {
      return makeCall(host, 'gr8r', { action: 'task_create', project: 'AA', title: taskTitle }, 'roam-create');
    }
    if (prompt.includes('ROAM_CODEMODE_STATUS')) {
      return makeCall(
        host,
        'codemode',
        {
          code: 'const r = await tools.gr8r({ action: "status" }); if (r && typeof r === "object" && r.isError) throw new Error("nested gr8r error: " + JSON.stringify(r)); return r;',
        },
        'roam-codemode',
      );
    }
    if (prompt.includes('ROAM_PING_SIBLING')) {
      return makeCall(host, 'compat_roam_ping', { tag: 'coexist-ok' }, 'roam-sibling');
    }
    return makeText(host, 'ROAM_IDLE');
  };
}

/**
 * @param {{
 *   readonly host: RoamHost;
 *   readonly harness: unknown;
 *   readonly installResponder: () => void;
 *   readonly expectedStatusLine: string;
 * }} ctx
 * @returns {Promise<void>}
 */
async function verifyRoamHotReload(ctx) {
  const { host, harness, installResponder, expectedStatusLine } = ctx;
  const preReloadCount = (await readToolResults(harness)).length;
  await callAsyncMethod(harness, 'reload', host.backgroundContext);
  installResponder();
  const askSibling = assertRecord(await callAsyncMethod(harness, 'ask', 'ROAM_PING_SIBLING', host.backgroundContext), 'askSibling');
  assert.strictEqual(askSibling.status, 'done', 'ROAM_PING_SIBLING must settle as done');

  const askAfterReload = assertRecord(await callAsyncMethod(harness, 'ask', 'ROAM_STATUS_AFTER_RELOAD', host.backgroundContext), 'askAfterReload');
  assert.strictEqual(askAfterReload.status, 'done', 'Post-reload ROAM_STATUS_AFTER_RELOAD must settle as done');

  const postReloadSlice = (await readToolResults(harness)).slice(preReloadCount);
  const sibRes = postReloadSlice.findLast(r => r.tool === 'compat_roam_ping');
  assert.ok(
    sibRes !== undefined && sibRes.isError === false && String(sibRes.text).includes('SIBLING_ROAM_PONG:coexist-ok'),
    `Sibling plugin failed after reload: ${JSON.stringify(sibRes)}`,
  );
  const postReloadGr8r = postReloadSlice.findLast(r => r.tool === 'gr8r');
  assert.ok(
    postReloadGr8r !== undefined && postReloadGr8r.isError === false && String(postReloadGr8r.text).includes(expectedStatusLine),
    `Post-reload gr8r status missing "${expectedStatusLine}": ${JSON.stringify(postReloadGr8r)}`,
  );
}

/**
 * @param {{
 *   readonly host: RoamHost;
 *   readonly gr8rServer: EphemeralGr8rServer;
 *   readonly harness: unknown;
 *   readonly installResponder: () => void;
 *   readonly readObservedDeltas: () => { readonly preRestartCount: number; readonly postRestartDeltas: readonly string[] };
 *   readonly createdTaskKey: string;
 *   readonly taskTitle: string;
 *   readonly postRestartTitle: string;
 * }} ctx
 * @returns {Promise<void>}
 */
async function verifyRoamRestartAndReload(ctx) {
  const { host, gr8rServer, harness, installResponder, readObservedDeltas, createdTaskKey, taskTitle, postRestartTitle } = ctx;
  const preRestartCount = (await readToolResults(harness)).length;
  await callAsyncMethod(harness, 'restart', host.backgroundContext);
  installResponder();

  // Mutate a second task AFTER restart so the restarted worker must read persisted fitchmultz.gr8r.session
  // and emit a brand-new post-restart system delta containing BOTH pre-restart and post-restart tasks.
  const askPostRestartCreate = assertRecord(
    await callAsyncMethod(harness, 'ask', 'ROAM_CREATE_POST_RESTART_TASK', host.backgroundContext),
    'askPostRestartCreate',
  );
  assert.strictEqual(askPostRestartCreate.status, 'done', 'ROAM_CREATE_POST_RESTART_TASK must settle as done');
  const postCreateRes = (await readToolResults(harness)).slice(preRestartCount).findLast(r => r.tool === 'gr8r');
  assert.ok(postCreateRes !== undefined && postCreateRes.isError === false, `Post-restart create failed: ${JSON.stringify(postCreateRes)}`);
  const postCreateKeyMatch = /\bAA-\d+\b/.exec(String(postCreateRes.text));
  assert.ok(postCreateKeyMatch !== null, `Expected post-restart AA-<n> key, got: ${String(postCreateRes.text)}`);
  const postRestartTaskKey = postCreateKeyMatch[0];

  const liveAfterRestart = await gr8rServer.api('GET', '/workspace');
  const liveRev = liveAfterRestart.rev;
  assert.ok(typeof liveRev === 'number', 'Expected numeric workspace rev after restart');
  const expectedPostRestartStatus = `connected, ${assertArray(liveAfterRestart.projects, 'projects').length} projects (rev ${liveRev}).`;

  const preStatusCount = (await readToolResults(harness)).length;
  const askPostRestart = assertRecord(await callAsyncMethod(harness, 'ask', 'ROAM_STATUS_POST_RESTART', host.backgroundContext), 'askPostRestart');
  assert.strictEqual(askPostRestart.status, 'done', 'Post-restart ROAM_STATUS_POST_RESTART must settle as done');

  const { preRestartCount: preDeltaCount, postRestartDeltas } = readObservedDeltas();
  assert.ok(
    postRestartDeltas.length > preDeltaCount,
    `Expected restarted worker to emit a fresh gr8r system section delta after post-restart mutation (before=${preDeltaCount}, after=${postRestartDeltas.length})`,
  );
  const freshPostRestartSection = postRestartDeltas.at(-1) ?? '';
  assert.ok(
    freshPostRestartSection.includes(createdTaskKey) &&
      freshPostRestartSection.includes(taskTitle) &&
      freshPostRestartSection.includes(postRestartTaskKey) &&
      freshPostRestartSection.includes(postRestartTitle),
    `Fresh post-restart gr8r section must contain BOTH persisted pre-restart (${createdTaskKey}) and new (${postRestartTaskKey}) tasks; got: ${freshPostRestartSection}`,
  );
  const postRestartGr8r = (await readToolResults(harness)).slice(preStatusCount).findLast(r => r.tool === 'gr8r');
  assert.ok(
    postRestartGr8r !== undefined && postRestartGr8r.isError === false && String(postRestartGr8r.text).includes(expectedPostRestartStatus),
    `Post-restart gr8r status missing "${expectedPostRestartStatus}": ${JSON.stringify(postRestartGr8r)}`,
  );

  await verifyRoamHotReload({ host, harness, installResponder, expectedStatusLine: expectedPostRestartStatus });
}

/**
 * @param {RoamHost} host
 * @param {unknown} server
 * @returns {Promise<readonly string[]>}
 */
async function readDiscoveredWorkerPluginOrder(host, server) {
  const runtimeEntry = assertRecord(
    await callAsyncMethod(getProp(server, 'host'), 'registry', host.serverRuntime, host.backgroundContext),
    'server ServerRuntime registry',
  );
  const scripts = assertArray(await callAsyncMethod(runtimeEntry.value, 'workerScripts', host.backgroundContext), 'runtime.workerScripts()');
  return scripts.map((script, idx) => assertString(getProp(getProp(assertRecord(script, `script[${idx}]`), 'plugin'), 'name'), `script[${idx}].plugin.name`));
}

/**
 * @param {{
 *   readonly host: RoamHost;
 *   readonly gr8rServer: EphemeralGr8rServer;
 *   readonly stagedRoot: string;
 *   readonly siblingPluginName: string;
 *   readonly siblingPluginDir: string;
 *   readonly siblingBeforeGr8r: boolean;
 *   readonly orderLabel: string;
 *   readonly checks: CellCheckResult[];
 * }} options
 * @returns {Promise<readonly string[]>}
 */
async function runRoamOrderScenario(options) {
  const { host, gr8rServer, stagedRoot, siblingPluginName, siblingPluginDir, siblingBeforeGr8r, orderLabel, checks } = options;
  /** @type {readonly string[]} */
  let discoveredOrder = [];
  await runCheck(checks, `roam (${orderLabel}): direct, codemode, sections, restart, reload & sibling coexistence`, async () => {
    const builtInFiles = assertString(host.builtInPlugin('files'), 'builtInPlugin(files)');
    const builtInDocs = assertString(host.builtInPlugin('docs'), 'builtInPlugin(docs)');
    const builtInContext = assertString(host.builtInPlugin('context'), 'builtInPlugin(context)');
    const builtInMentions = assertString(host.builtInPlugin('mentions'), 'builtInPlugin(mentions)');

    const serverPlugins = siblingBeforeGr8r ? [siblingPluginDir, stagedRoot, host.testModelProvider] : [host.testModelProvider, stagedRoot, siblingPluginDir];
    const harnessPlugins = siblingBeforeGr8r
      ? [siblingPluginDir, stagedRoot, builtInMentions, builtInFiles, builtInDocs, builtInContext]
      : [builtInMentions, builtInFiles, builtInDocs, builtInContext, stagedRoot, siblingPluginDir];

    const server = await Promise.resolve(host.testServer({ plugins: serverPlugins }, host.backgroundContext));
    /** @type {unknown} */
    let harness;
    try {
      discoveredOrder = await readDiscoveredWorkerPluginOrder(host, server);
      const gr8rDiscoveredName = 'gr8r-studio/roam';
      const gr8rIdx = discoveredOrder.indexOf(gr8rDiscoveredName);
      const siblingIdx = discoveredOrder.indexOf(siblingPluginName);
      assert.ok(gr8rIdx >= 0, `Expected ${gr8rDiscoveredName} in discovered plugins: ${JSON.stringify(discoveredOrder)}`);
      assert.ok(siblingIdx >= 0, `Expected ${siblingPluginName} in discovered plugins: ${JSON.stringify(discoveredOrder)}`);
      if (siblingBeforeGr8r) {
        assert.ok(
          siblingIdx < gr8rIdx,
          `Expected ${siblingPluginName} (idx ${siblingIdx}) to sort BEFORE ${gr8rDiscoveredName} (idx ${gr8rIdx}); order=${JSON.stringify(discoveredOrder)}`,
        );
      } else {
        assert.ok(
          gr8rIdx < siblingIdx,
          `Expected ${gr8rDiscoveredName} (idx ${gr8rIdx}) to sort BEFORE ${siblingPluginName} (idx ${siblingIdx}); order=${JSON.stringify(discoveredOrder)}`,
        );
      }

      harness = await Promise.resolve(host.testHarness(server, { plugins: harnessPlugins, settings: 'agent thing' }, host.backgroundContext));
      const taskTitle = `ROAM_TASK_${orderLabel.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
      const postRestartTitle = `${taskTitle}_POST_RESTART`;
      let preRestartDeltaCount = 0;
      /** @type {readonly string[]} */
      let postRestartDeltas = [];
      const installResponder = () => {
        const responder = buildRoamResponder(host, taskTitle, postRestartTitle, (prompt, emittedSections) => {
          if (prompt.includes('ROAM_CODEMODE_STATUS')) {
            preRestartDeltaCount = emittedSections.length;
          }
          if (prompt.includes('ROAM_STATUS_POST_RESTART')) {
            postRestartDeltas = emittedSections;
          }
        });
        callMethod(
          harness,
          'respond',
          Array.from({ length: 30 }, () => responder),
        );
      };
      installResponder();

      // 1. Direct gr8r calls (status + task_create)
      const askStatus = assertRecord(await callAsyncMethod(harness, 'ask', 'ROAM_STATUS', host.backgroundContext), 'askStatus');
      assert.strictEqual(askStatus.status, 'done', 'ROAM_STATUS must settle as done');
      const statusResults = await readToolResults(harness);
      assert.ok(
        statusResults.some(r => r.tool === 'gr8r' && r.isError === false),
        `Expected successful gr8r status result, got ${JSON.stringify(statusResults)}`,
      );

      const preCreateCount = statusResults.length;
      const askCreate = assertRecord(await callAsyncMethod(harness, 'ask', 'ROAM_CREATE_TASK', host.backgroundContext), 'askCreate');
      assert.strictEqual(askCreate.status, 'done', 'ROAM_CREATE_TASK must settle as done');
      const createResults = (await readToolResults(harness)).slice(preCreateCount);
      const createRes = createResults.findLast(r => r.tool === 'gr8r');
      assert.ok(createRes !== undefined && createRes.isError === false, `gr8r task_create failed: ${JSON.stringify(createRes)}`);
      const createdKeyMatch = /\bAA-\d+\b/.exec(String(createRes.text));
      assert.ok(createdKeyMatch !== null, `Expected created AA-<n> task key in createRes.text, got: ${String(createRes.text)}`);
      const createdTaskKey = createdKeyMatch[0];

      // 2. Codemode call + gr8r prompt section reflecting mutated task
      const liveWorkspace = await gr8rServer.api('GET', '/workspace');
      const liveRev = liveWorkspace.rev;
      assert.ok(typeof liveRev === 'number', 'Expected numeric workspace rev from ephemeral Gr8r server');
      const liveProjectCount = assertArray(liveWorkspace.projects, 'workspace.projects').length;

      const askCodemode = assertRecord(await callAsyncMethod(harness, 'ask', 'ROAM_CODEMODE_STATUS', host.backgroundContext), 'askCodemode');
      assert.strictEqual(askCodemode.status, 'done', 'ROAM_CODEMODE_STATUS must settle as done');
      const cmResults = await readToolResults(harness);
      const cmRes = cmResults.findLast(r => r.tool === 'codemode');
      const cmText = cmRes !== undefined ? String(cmRes.text) : '';
      assert.ok(cmRes !== undefined && cmRes.isError === false, `Roam codemode tools.gr8r failed: ${JSON.stringify(cmRes)}`);
      const expectedStatusLine = `connected, ${liveProjectCount} projects (rev ${liveRev}).`;
      assert.ok(cmText.includes(expectedStatusLine), `Roam codemode output missing live ephemeral workspace status "${expectedStatusLine}"; got: ${cmText}`);

      const sectionsBeforeRestart = await readSectionsMap(harness);
      const gr8rSectionBefore = sectionsBeforeRestart.get('gr8r') ?? '';
      assert.ok(gr8rSectionBefore.includes(taskTitle), `Expected gr8r section to include ${taskTitle}, got: ${gr8rSectionBefore}`);

      // 3. Worker restart + 4. Hot-reload & sibling coexistence
      await verifyRoamRestartAndReload({
        host,
        gr8rServer,
        harness,
        installResponder,
        readObservedDeltas: () => ({ preRestartCount: preRestartDeltaCount, postRestartDeltas }),
        createdTaskKey,
        taskTitle,
        postRestartTitle,
      });

      // 5. Assert ZERO server.errors and ZERO harness.errors!
      const serverErrors = assertArray(assertRecord(server, 'server').errors, 'server.errors');
      const harnessErrors = assertArray(assertRecord(harness, 'harness').errors, 'harness.errors');
      assert.deepEqual(serverErrors, [], `Roam server errors (${orderLabel}): ${JSON.stringify(serverErrors)}`);
      assert.deepEqual(harnessErrors, [], `Roam harness errors (${orderLabel}): ${JSON.stringify(harnessErrors)}`);
      return `${orderLabel} (${siblingPluginName} idx=${siblingIdx}, fitchmultz.gr8r idx=${gr8rIdx}): direct + codemode + section + restart + reload + sibling ok, 0 errors`;
    } finally {
      try {
        if (harness !== undefined) {
          await callAsyncMethod(harness, 'close', host.backgroundContext);
        }
      } finally {
        await callAsyncMethod(server, 'close', host.backgroundContext);
      }
    }
  });
  return discoveredOrder;
}

/** @returns {Promise<void>} */
async function main() {
  const cellNum = Number(process.env.COMPAT_CELL);
  assert.ok(cellNum === 5 || cellNum === 6, `Expected COMPAT_CELL=5 or 6, got ${String(process.env.COMPAT_CELL)}`);
  /** @type {CellId} */
  const cell = cellNum;
  const label = cell === 5 ? 'Official Roam 1.12.0' : 'Fitch Roam 1.12.0';
  const repoRoot = assertString(process.env.COMPAT_REPO_ROOT, 'COMPAT_REPO_ROOT');
  const roamRoot = assertString(process.env.COMPAT_ROAM_ROOT, 'COMPAT_ROAM_ROOT');
  const roamCli = assertString(process.env.COMPAT_ROAM_CLI, 'COMPAT_ROAM_CLI');
  const expectedAncestor = assertString(process.env.COMPAT_EXPECTED_ANCESTOR, 'COMPAT_EXPECTED_ANCESTOR');
  const reportFile = process.env.COMPAT_REPORT_FILE;
  const keepTemp = process.env.COMPAT_KEEP_TEMP === '1';

  const startedAt = Date.now();
  /** @type {CellCheckResult[]} */
  const checks = [];
  /** @type {Record<string, string>} */
  let graph = {};
  /** @type {{ readonly parentDir: string; readonly stagedRoot: string } | undefined} */
  let staged;
  /** @type {{ readonly parentDir: string; readonly pluginDir: string } | undefined} */
  let siblingBefore;
  /** @type {{ readonly parentDir: string; readonly pluginDir: string } | undefined} */
  let siblingAfter;
  /** @type {EphemeralGr8rServer | undefined} */
  let gr8rServer;

  try {
    staged = stageCleanRoamPluginRepo(repoRoot);
    siblingBefore = stageMinimalSiblingPlugin('a.compat-sibling');
    siblingAfter = stageMinimalSiblingPlugin('z.compat-sibling');
    gr8rServer = await startEphemeralGr8rServer(repoRoot, { seedProject: { key: 'AA', name: 'Alpha' }, keepTemp });
    process.env.GR8R_URL = gr8rServer.url;
    process.env.GR8R_TOKEN = gr8rServer.token;

    /** @type {RoamHost | undefined} */
    let loadedHost;
    await runCheck(checks, `host provenance & package graph (${label})`, async () => {
      const loaded = await loadRoamHost(cell, roamRoot, expectedAncestor, staged?.stagedRoot ?? repoRoot);
      loadedHost = loaded.host;
      graph = loaded.graph;
      return `${Object.keys(graph).length} packages verified under ${expectedAncestor}`;
    });
    assert.ok(loadedHost !== undefined, 'Roam host failed to load');

    /** @type {unknown} */
    let firstError;
    try {
      await checkPluginCli(checks, roamCli, staged.stagedRoot);
    } catch (error) {
      firstError = error;
    }
    const orderBefore = await runRoamOrderScenario({
      host: loadedHost,
      gr8rServer,
      stagedRoot: staged.stagedRoot,
      siblingPluginName: 'a.compat-sibling',
      siblingPluginDir: siblingBefore.pluginDir,
      siblingBeforeGr8r: true,
      orderLabel: 'sibling-before-gr8r',
      checks,
    });
    const orderAfter = await runRoamOrderScenario({
      host: loadedHost,
      gr8rServer,
      stagedRoot: staged.stagedRoot,
      siblingPluginName: 'z.compat-sibling',
      siblingPluginDir: siblingAfter.pluginDir,
      siblingBeforeGr8r: false,
      orderLabel: 'gr8r-before-sibling',
      checks,
    });
    await runCheck(checks, 'roam: verified distinct discovered plugin load orders', async () => {
      assert.notDeepEqual(orderBefore, orderAfter, 'Discovered plugin order must differ between a.compat-sibling and z.compat-sibling scenarios');
      return 'a.compat-sibling -> gr8r-studio/roam vs gr8r-studio/roam -> z.compat-sibling';
    });
    if (firstError !== undefined) {
      throw firstError instanceof Error ? firstError : new Error(errorMessage(firstError));
    }

    /** @type {CellReport} */
    const report = { cell, label, passed: true, durationMs: Date.now() - startedAt, graph, checks };
    writeReportFile(reportFile, report);
  } catch (error) {
    /** @type {CellReport} */
    const report = {
      cell,
      label,
      passed: false,
      durationMs: Date.now() - startedAt,
      graph,
      checks,
      error: error instanceof Error ? (error.stack ?? error.message) : errorMessage(error),
    };
    writeReportFile(reportFile, report);
    process.exitCode = 1;
  } finally {
    try {
      if (gr8rServer !== undefined) {
        await gr8rServer.close();
      }
    } finally {
      if (!keepTemp) {
        removeTempDir(staged?.parentDir);
        removeTempDir(siblingBefore?.parentDir);
        removeTempDir(siblingAfter?.parentDir);
      }
    }
  }
}

await main();
