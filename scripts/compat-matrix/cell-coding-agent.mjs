import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ai from '@earendil-works/pi-ai';
import * as sdk from '@earendil-works/pi-coding-agent';
import {
  assertArray,
  assertRecord,
  assertString,
  callAsyncMethod,
  callMethod,
  createShortTempDir,
  errorMessage,
  getProp,
  isRecord,
  pollUntil,
  probeCodingAgentBuildInfo,
  readPackageVersion,
  removeTempDir,
  runCheck,
  startEphemeralGr8rServer,
  verifyPackageGraph,
  withEnv,
  writeReportFile,
} from './common.mjs';

/** @type {(actual: unknown, expected: unknown, message?: string | Error) => void} */
const strictEqual = assert.strictEqual;

/**
 * @import { CellCheckResult, CellId, CellReport, EphemeralGr8rServer, PlainRecord } from './common.mjs';
 */

/**
 * @typedef {{
 *   readonly root: string;
 *   readonly session: sdk.AgentSession;
 *   readonly loader: sdk.DefaultResourceLoader;
 *   readonly eventBus: sdk.EventBusController;
 *   readonly faux: ReturnType<typeof ai.fauxProvider>;
 *   readonly errors: unknown[];
 *   readonly close: () => Promise<void>;
 * }} CodingAgentFixture
 */

/**
 * @param {Array<() => Promise<void> | void>} cleanups
 * @returns {Promise<void>}
 */
async function runCleanups(cleanups) {
  /** @type {Error[]} */
  const errors = [];
  for (let i = cleanups.length - 1; i >= 0; i -= 1) {
    const fn = cleanups[i];
    if (fn === undefined) {
      continue;
    }
    try {
      await Promise.resolve(fn());
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(errorMessage(error), { cause: error }));
    }
  }
  if (errors.length === 1 && errors[0] !== undefined) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, 'One or more cleanup handlers failed');
  }
}

/**
 * @param {CellId} cell
 * @param {string} hostRoot
 * @returns {Record<string, string>}
 */
function verifyHostProvenance(cell, hostRoot) {
  const resolvedEntry = realpathSync(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));
  const expectedRoot = realpathSync(hostRoot);
  const expectedEntry = realpathSync(join(expectedRoot, 'dist/index.js'));
  strictEqual(resolvedEntry, expectedEntry, `Cell ${cell} expected ${expectedEntry}, got ${resolvedEntry}`);
  const version = readPackageVersion(expectedRoot);
  assert.strictEqual(version, '1.12.0', `Cell ${cell} expected Pi 1.12.0, got ${version}`);
  const expectedAncestor = cell === 1 ? realpathSync(dirname(expectedRoot)) : realpathSync(join(expectedRoot, '../..'));
  const packageGraph = verifyPackageGraph(
    join(expectedRoot, 'package.json'),
    expectedAncestor,
    ['@earendil-works/pi-coding-agent'],
    '1.12.0',
    cell === 2 ? expectedAncestor : undefined,
  );

  const info = probeCodingAgentBuildInfo(expectedRoot);
  if (cell === 1) {
    assert.strictEqual(info.isFitch, false, 'Cell 1 must NOT be a Fitch Pi build (--build-info succeeded)');
    assert.strictEqual(info.hasForkChangelog, false, 'Cell 1 must NOT contain FORK_CHANGELOG.md');
  } else {
    assert.ok(info.isFitch || info.hasForkChangelog, 'Cell 2 must be a Fitch Pi build (--build-info or FORK_CHANGELOG.md)');
  }
  return {
    ...packageGraph,
    cli: info.cli,
    fitchBuild: String(info.isFitch),
    hasForkChangelog: String(info.hasForkChangelog),
    ...(info.commit !== null ? { fitchCommit: info.commit } : {}),
  };
}

/**
 * @param {{
 *   readonly repoRoot: string;
 *   readonly packageMode: 'package' | 'extensions';
 *   readonly extensionPaths?: readonly string[] | undefined;
 *   readonly extensionFactories?: readonly sdk.ExtensionFactory[] | undefined;
 *   readonly sessionManager?: sdk.SessionManager | undefined;
 *   readonly noBuiltinTools?: boolean | undefined;
 *   readonly keepTemp: boolean;
 * }} options
 * @returns {Promise<CodingAgentFixture>}
 */
async function openSessionFixture(options) {
  const root = createShortTempDir('gr8r-6cell-ca-');
  const workDir = join(root, 'work');
  const agentDir = join(root, 'agent');

  /** @type {sdk.AgentSession | undefined} */
  let session;
  try {
    mkdirSync(workDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const eventBus = sdk.createEventBus();
    const settingsManager =
      options.packageMode === 'package'
        ? sdk.SettingsManager.inMemory({ packages: [options.repoRoot], compaction: { enabled: false }, retry: { enabled: false } })
        : sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
    const loader = new sdk.DefaultResourceLoader({
      cwd: workDir,
      agentDir,
      settingsManager,
      eventBus,
      additionalExtensionPaths: options.packageMode === 'extensions' ? [...(options.extensionPaths ?? [])] : [],
      ...(options.extensionFactories !== undefined ? { extensionFactories: [...options.extensionFactories] } : {}),
      noSkills: options.packageMode !== 'package',
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, [], `loader errors: ${JSON.stringify(loader.getExtensions().errors)}`);

    const modelRuntime = await sdk.ModelRuntime.create({
      credentials: new ai.InMemoryCredentialStore(),
      refreshOnCreate: false,
      modelsPath: null,
      modelsStorePath: join(agentDir, 'models-store.json'),
      allowModelNetwork: false,
    });
    const faux = ai.fauxProvider({ provider: 'gr8r-compat', models: [{ id: 'faux-1' }] });
    modelRuntime.registerNativeProvider(faux.provider);

    const sessionManager = options.sessionManager ?? sdk.SessionManager.inMemory(workDir);
    const created = await sdk.createAgentSession({
      cwd: workDir,
      agentDir,
      settingsManager,
      resourceLoader: loader,
      modelRuntime,
      model: faux.getModel(),
      thinkingLevel: 'off',
      sessionManager,
      ...(options.noBuiltinTools === false ? {} : { noTools: 'builtin' }),
    });
    session = created.session;
    /** @type {unknown[]} */
    const errors = [];
    await session.bindExtensions({
      mode: 'print',
      onError: err => {
        errors.push(err);
      },
    });

    const boundSession = session;
    const close = async () => {
      try {
        await boundSession.abort();
        await boundSession.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
        await Promise.try(boundSession.dispose.bind(boundSession));
      } finally {
        if (!options.keepTemp) {
          removeTempDir(root);
        }
      }
    };
    return { root, session: boundSession, loader, eventBus, faux, errors, close };
  } catch (error) {
    try {
      if (session !== undefined) {
        await session.abort();
        await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
        await Promise.try(session.dispose.bind(session));
      }
    } finally {
      if (!options.keepTemp) {
        removeTempDir(root);
      }
    }
    throw error;
  }
}

/**
 * @param {sdk.AgentSession} session
 * @param {string} name
 * @param {PlainRecord} input
 * @param {string} [callId]
 * @returns {Promise<PlainRecord>}
 */
async function execRegisteredTool(session, name, input, callId) {
  const registered = session.extensionRunner.getAllRegisteredTools().find(item => item.definition.name === name);
  assert.ok(registered !== undefined, `Expected registered tool "${name}"`);
  const ctx = session.extensionRunner.createContext();
  const raw = await callAsyncMethod(
    registered.definition,
    'execute',
    callId ?? `call-${name}-${Date.now()}`,
    input,
    new AbortController().signal,
    undefined,
    ctx,
  );
  return assertRecord(raw, `tool ${name} result`);
}

/**
 * @param {PlainRecord} result
 * @returns {string}
 */
function firstTextBlock(result) {
  const blocks = assertArray(result['content'], 'tool result content');
  const first = assertRecord(blocks[0], 'tool result content[0]');
  return assertString(first['text'], 'tool result content[0].text');
}

/**
 * @param {sdk.SessionManager} sessionManager
 * @param {string} toolName
 * @returns {readonly PlainRecord[]}
 */
function findBranchToolResults(sessionManager, toolName) {
  /** @type {PlainRecord[]} */
  const found = [];
  for (const entry of sessionManager.getBranch()) {
    if (entry.type !== 'message' || entry.message.role !== 'toolResult' || entry.message.toolName !== toolName) {
      continue;
    }
    found.push(assertRecord(entry.message, `toolResult ${toolName}`));
  }
  return found;
}

/**
 * @param {sdk.EventBusController} eventBus
 * @param {sdk.SessionManager} sessionManager
 * @returns {string[]}
 */
function collectRecoverySections(eventBus, sessionManager) {
  const leafId = sessionManager.getLeafId();
  assert.ok(typeof leafId === 'string' && leafId !== '', 'Expected non-empty session leafId');
  /** @type {string[]} */
  const sections = [];
  eventBus.emit('pi-posthorse:recovery-evidence', {
    version: 1,
    sessionId: sessionManager.getSessionId(),
    branchLeafId: leafId,
    chainStartId: null,
    maxChars: 2000,
    addSection: (/** @type {string} */ text) => {
      sections.push(text);
    },
  });
  return sections;
}

/**
 * @param {EphemeralGr8rServer} server
 * @param {string} taskKey
 * @returns {Promise<void>}
 */
async function verifyPersistedLifecycleRecords(server, taskKey) {
  const fetchedTaskRes = await server.api('GET', `/tasks/${encodeURIComponent(taskKey)}`);
  const persistedTask = assertRecord(fetchedTaskRes['task'], 'persisted task');
  assert.strictEqual(persistedTask['key'], taskKey, 'Persisted task key mismatch');
  assert.strictEqual(persistedTask['title'], 'Matrix E2E Task', 'Persisted task title mismatch');
  assert.strictEqual(persistedTask['status'], 'done', 'Persisted task status must be done');

  const persistedSubtasks = assertArray(persistedTask['subtasks'], 'persisted subtasks');
  const firstSub = persistedSubtasks.find(item => isRecord(item) && item['title'] === 'Verify API');
  const secondSub = persistedSubtasks.find(item => isRecord(item) && item['title'] === 'Ship matrix');
  assert.ok(isRecord(firstSub) && firstSub['done'] === true, `Expected subtask "Verify API" done=true, got ${JSON.stringify(persistedSubtasks)}`);
  assert.ok(isRecord(secondSub) && secondSub['done'] === false, `Expected subtask "Ship matrix" done=false, got ${JSON.stringify(persistedSubtasks)}`);

  const persistedComments = assertArray(fetchedTaskRes['comments'], 'persisted comments');
  assert.ok(
    persistedComments.some(item => isRecord(item) && item['text'] === 'Verified comment'),
    `Expected persisted comment "Verified comment", got ${JSON.stringify(persistedComments)}`,
  );

  const docsRes = await server.api('GET', '/docs?project=AA');
  const persistedDocs = assertArray(docsRes['docs'], 'persisted docs');
  assert.ok(
    persistedDocs.some(item => isRecord(item) && item['title'] === 'Matrix Runbook' && item['body'] === 'Live check ok'),
    `Expected persisted doc "Matrix Runbook" with body "Live check ok", got ${JSON.stringify(persistedDocs)}`,
  );
}

/**
 * @param {CellCheckResult[]} checks
 * @param {string} repoRoot
 * @param {EphemeralGr8rServer} server
 * @param {boolean} keepTemp
 * @returns {Promise<void>}
 */
async function checkPackageLoadAndLifecycle(checks, repoRoot, server, keepTemp) {
  await withEnv({ GR8R_URL: server.url, GR8R_TOKEN: server.token }, async () => {
    const fixture = await openSessionFixture({
      repoRoot,
      packageMode: 'package',
      extensionFactories: [sdk.createToolSearchExtension()],
      keepTemp,
    });
    try {
      await runCheck(checks, 'coding-agent: DefaultResourceLoader package, tool, command, skill path & deferred discovery', async () => {
        const registeredTools = fixture.session.extensionRunner.getAllRegisteredTools();
        const gr8rTool = registeredTools.find(item => item.definition.name === 'gr8r');
        assert.ok(gr8rTool !== undefined, 'Expected gr8r tool to be registered');
        assert.strictEqual(gr8rTool.definition.exposure, 'deferred', 'gr8r tool must have exposure: deferred');

        const commands = fixture.session.extensionRunner.getRegisteredCommands();
        assert.ok(
          commands.some(cmd => cmd.name === 'gr8r'),
          'Expected /gr8r command to be registered',
        );

        const skills = fixture.loader.getSkills().skills;
        const gr8rSkill = skills.find(skill => skill.name === 'gr8r-studio');
        assert.ok(gr8rSkill !== undefined, `Expected gr8r-studio skill, found ${skills.map(s => s.name).join(', ')}`);
        const expectedSkillPath = realpathSync(join(repoRoot, 'skills', 'gr8r-studio', 'SKILL.md'));
        strictEqual(
          realpathSync(gr8rSkill.filePath),
          expectedSkillPath,
          `Expected gr8r-studio skill to resolve to ${expectedSkillPath}, got ${gr8rSkill.filePath}`,
        );

        // Gr8r's session_start discovery handler must auto-activate tool_search (registered defaultActive: false) while gr8r stays deferred.
        const activeBeforeSearch = fixture.session.getActiveToolNames();
        assert.strictEqual(
          activeBeforeSearch.includes('tool_search'),
          true,
          `Expected gr8r discovery handler to activate tool_search; active=${JSON.stringify(activeBeforeSearch)}`,
        );
        assert.strictEqual(
          activeBeforeSearch.includes('gr8r'),
          false,
          `Expected deferred gr8r to remain inactive before tool_search; active=${JSON.stringify(activeBeforeSearch)}`,
        );

        // Exercise real deferred discovery and invocation through session.prompt().
        fixture.faux.setResponses([
          ai.fauxAssistantMessage(ai.fauxToolCall('tool_search', { query: 'gr8r' }, { id: 'call-discover-gr8r' }), { stopReason: 'toolUse' }),
          ai.fauxAssistantMessage(ai.fauxToolCall('gr8r', { action: 'status' }, { id: 'call-gr8r-discovered-status' }), { stopReason: 'toolUse' }),
          ai.fauxAssistantMessage('DISCOVERY_FLOW_DONE'),
        ]);
        await fixture.session.prompt('Discover gr8r via tool_search and check workspace status.', { expandPromptTemplates: false });
        await fixture.session.waitForIdle();

        assert.strictEqual(
          fixture.session.getActiveToolNames().includes('gr8r'),
          true,
          `Expected tool_search to activate gr8r on session; active=${JSON.stringify(fixture.session.getActiveToolNames())}`,
        );
        const searchResults = findBranchToolResults(fixture.session.sessionManager, 'tool_search');
        assert.ok(searchResults.length >= 1 && searchResults[0]?.['isError'] !== true, `tool_search failed: ${JSON.stringify(searchResults)}`);
        const liveWorkspace = await server.api('GET', '/workspace');
        const liveRev = liveWorkspace['rev'];
        assert.ok(typeof liveRev === 'number', 'Expected numeric workspace rev from ephemeral Gr8r server');
        const liveProjectCount = assertArray(liveWorkspace['projects'], 'workspace.projects').length;
        const expectedStatusLine = `connected, ${liveProjectCount} projects (rev ${liveRev}).`;
        const gr8rResults = findBranchToolResults(fixture.session.sessionManager, 'gr8r');
        assert.ok(gr8rResults.length >= 1 && gr8rResults[0]?.['isError'] !== true, `gr8r status after discovery failed: ${JSON.stringify(gr8rResults)}`);
        const statusText = firstTextBlock(assertRecord(gr8rResults[0], 'gr8r result'));
        assert.ok(statusText.includes(expectedStatusLine), `Expected gr8r status "${expectedStatusLine}", got: ${statusText}`);
        assert.deepEqual(fixture.errors, [], `unexpected extension errors: ${JSON.stringify(fixture.errors)}`);
        return 'gr8r deferred discovery via tool_search, /gr8r command, and repo SKILL.md verified';
      });

      await runCheck(checks, 'coding-agent: end-to-end tool lifecycle & live server read-back', async () => {
        const status = await execRegisteredTool(fixture.session, 'gr8r', { action: 'status' });
        assert.notEqual(status['isError'], true, firstTextBlock(status));

        const created = await execRegisteredTool(fixture.session, 'gr8r', {
          action: 'task_create',
          project: 'AA',
          title: 'Matrix E2E Task',
          subtasks: ['Verify API', 'Ship matrix'],
        });
        assert.notEqual(created['isError'], true, firstTextBlock(created));
        const taskKey = assertString(assertArray(assertRecord(created['details'], 'created.details')['keys'], 'keys')[0], 'task key');

        const claimed = await execRegisteredTool(fixture.session, 'gr8r', { action: 'task_claim', keys: [taskKey] });
        assert.notEqual(claimed['isError'], true, firstTextBlock(claimed));

        const viewed = await execRegisteredTool(fixture.session, 'gr8r', { action: 'task_view', keys: [taskKey] });
        assert.notEqual(viewed['isError'], true, firstTextBlock(viewed));
        assert.match(firstTextBlock(viewed), /Matrix E2E Task/);

        const commented = await execRegisteredTool(fixture.session, 'gr8r', { action: 'comment_add', keys: [taskKey], text: 'Verified comment' });
        assert.notEqual(commented['isError'], true, firstTextBlock(commented));

        const subtask = await execRegisteredTool(fixture.session, 'gr8r', { action: 'subtask_done', keys: [taskKey], targets: ['1'] });
        assert.notEqual(subtask['isError'], true, firstTextBlock(subtask));

        const doc = await execRegisteredTool(fixture.session, 'gr8r', {
          action: 'doc_upsert',
          project: 'AA',
          title: 'Matrix Runbook',
          body: 'Live check ok',
        });
        assert.notEqual(doc['isError'], true, firstTextBlock(doc));

        const done = await execRegisteredTool(fixture.session, 'gr8r', { action: 'task_done', keys: [taskKey], verified: '6-cell matrix' });
        assert.notEqual(done['isError'], true, firstTextBlock(done));

        await verifyPersistedLifecycleRecords(server, taskKey);
        assert.deepEqual(fixture.errors, [], `unexpected extension errors: ${JSON.stringify(fixture.errors)}`);
        return `task ${taskKey} lifecycle persisted (task/comment/subtask/doc/done read-back verified)`;
      });

      await runCheck(checks, 'coding-agent: Connected Mac / tool-only host (hasUI: false, print)', async () => {
        const ctx = fixture.session.extensionRunner.createContext();
        assert.strictEqual(ctx.hasUI, false, 'Expected print mode context hasUI === false');
        const res = await execRegisteredTool(fixture.session, 'gr8r', { action: 'projects' });
        assert.notEqual(res['isError'], true, firstTextBlock(res));
        assert.match(firstTextBlock(res), /AA/);
        return 'tool-only print host executed cleanly';
      });
    } finally {
      await fixture.close();
    }
  });
}

/**
 * @param {CellCheckResult[]} checks
 * @param {string} repoRoot
 * @param {EphemeralGr8rServer} server
 * @param {boolean} keepTemp
 * @returns {Promise<void>}
 */
async function checkUuidV7DistinctSessions(checks, repoRoot, server, keepTemp) {
  await runCheck(checks, 'coding-agent: UUIDv7 distinct unnamed sessions & HTTP 409 claim conflict', async () =>
    withEnv({ GR8R_URL: server.url, GR8R_TOKEN: server.token }, async () => {
      const uuidV7Re = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      const sm1 = sdk.SessionManager.inMemory();
      const sm2 = sdk.SessionManager.inMemory();
      const id1 = sm1.getSessionId();
      const id2 = sm2.getSessionId();
      assert.match(id1, uuidV7Re, `Expected session 1 ID to be UUIDv7, got ${id1}`);
      assert.match(id2, uuidV7Re, `Expected session 2 ID to be UUIDv7, got ${id2}`);
      assert.notEqual(id1, id2, 'Back-to-back SessionManager.inMemory() sessions must have distinct IDs');
      const expected1 = `pi:${id1.slice(0, 8)}-${id1.slice(-8)}`;
      const expected2 = `pi:${id2.slice(0, 8)}-${id2.slice(-8)}`;
      assert.notEqual(expected1, expected2, 'Distinct UUIDv7 sessions must derive distinct pi:<first8>-<last8> agents');

      /** @type {Array<() => Promise<void> | void>} */
      const cleanups = [];
      try {
        const fix1 = await openSessionFixture({ repoRoot, packageMode: 'package', sessionManager: sm1, keepTemp });
        cleanups.push(() => fix1.close());
        const fix2 = await openSessionFixture({ repoRoot, packageMode: 'package', sessionManager: sm2, keepTemp });
        cleanups.push(() => fix2.close());

        const created1 = await execRegisteredTool(fix1.session, 'gr8r', { action: 'task_create', project: 'AA', title: 'Claim Conflict Probe 1' });
        assert.notEqual(created1['isError'], true, firstTextBlock(created1));
        const key1 = assertString(assertArray(assertRecord(created1['details'], 'details')['keys'], 'keys')[0], 'task1 key');

        const claim1 = await execRegisteredTool(fix1.session, 'gr8r', { action: 'task_claim', keys: [key1] });
        assert.notEqual(claim1['isError'], true, firstTextBlock(claim1));

        const fetched1 = await server.api('GET', `/tasks/${encodeURIComponent(key1)}`);
        const claimedBy1 = assertString(assertRecord(fetched1['task'], 'fetched1.task')['claimedBy'], 'task1.claimedBy');
        strictEqual(claimedBy1, expected1, `Expected session 1 claimedBy=${expected1}, got ${claimedBy1}`);

        const beforeConflictCount = server.requests.length;
        const claim2Conflict = await execRegisteredTool(fix2.session, 'gr8r', { action: 'task_claim', keys: [key1] });
        assert.strictEqual(claim2Conflict['isError'], true, 'Second distinct session claim without force must fail with HTTP 409');
        const conflictText = firstTextBlock(claim2Conflict);
        assert.ok(
          conflictText.includes(`already claimed by ${expected1}`),
          `Expected conflict message to include "already claimed by ${expected1}", got: ${conflictText}`,
        );
        assert.ok(
          conflictText.includes('Use gr8r with action "task_view" to check the affected tasks.'),
          `Expected HTTP 409 task_claim hint in conflict output, got: ${conflictText}`,
        );
        const claimPath = `/api/tasks/${encodeURIComponent(key1)}/claim`;
        const conflictHttpReq = server.requests.slice(beforeConflictCount).find(req => req.method === 'POST' && req.url === claimPath);
        assert.ok(conflictHttpReq !== undefined, `Expected server to observe POST ${claimPath} for session 2 claim`);
        assert.strictEqual(conflictHttpReq.statusCode, 409, `Expected session 2 claim HTTP status 409, got ${conflictHttpReq.statusCode}`);

        const created2 = await execRegisteredTool(fix2.session, 'gr8r', { action: 'task_create', project: 'AA', title: 'Claim Conflict Probe 2' });
        assert.notEqual(created2['isError'], true, firstTextBlock(created2));
        const key2 = assertString(assertArray(assertRecord(created2['details'], 'details')['keys'], 'keys')[0], 'task2 key');

        const claim2 = await execRegisteredTool(fix2.session, 'gr8r', { action: 'task_claim', keys: [key2] });
        assert.notEqual(claim2['isError'], true, firstTextBlock(claim2));

        const fetched2 = await server.api('GET', `/tasks/${encodeURIComponent(key2)}`);
        const claimedBy2 = assertString(assertRecord(fetched2['task'], 'fetched2.task')['claimedBy'], 'task2.claimedBy');
        strictEqual(claimedBy2, expected2, `Expected session 2 claimedBy=${expected2}, got ${claimedBy2}`);
        assert.deepEqual(fix1.errors, [], `unexpected fixture 1 extension errors: ${JSON.stringify(fix1.errors)}`);
        assert.deepEqual(fix2.errors, [], `unexpected fixture 2 extension errors: ${JSON.stringify(fix2.errors)}`);
        return `session1=${claimedBy1}, session2=${claimedBy2}, 409 conflict verified`;
      } finally {
        await runCleanups(cleanups);
      }
    }),
  );
}

/**
 * @param {CellCheckResult[]} checks
 * @param {string} repoRoot
 * @param {boolean} keepTemp
 * @returns {Promise<void>}
 */
async function checkCrossWorkspaceRecoveryIsolation(checks, repoRoot, keepTemp) {
  await runCheck(checks, 'coding-agent: cross-workspace recovery isolation (Alpha -> Beta, same key)', async () => {
    /** @type {Array<() => Promise<void> | void>} */
    const cleanups = [];
    try {
      const alphaServer = await startEphemeralGr8rServer(repoRoot, { seedProject: { key: 'AA', name: 'Alpha Workspace' }, keepTemp });
      cleanups.push(() => alphaServer.close());
      const betaServer = await startEphemeralGr8rServer(repoRoot, { seedProject: { key: 'AA', name: 'Beta Workspace' }, keepTemp });
      cleanups.push(() => betaServer.close());

      const betaCreated = await betaServer.api('POST', '/tasks', { project: 'AA', title: 'BETA_SECRET_SHOULD_NEVER_LEAK' });
      const betaKey = assertString(assertRecord(betaCreated['task'], 'beta task')['key'], 'beta task key');
      await betaServer.api('POST', '/projects', { key: 'BB', name: 'Beta Barrier' });

      return await withEnv({ GR8R_URL: alphaServer.url, GR8R_TOKEN: alphaServer.token }, async () => {
        const fixture = await openSessionFixture({ repoRoot, packageMode: 'package', keepTemp });
        cleanups.push(() => fixture.close());

        fixture.session.setActiveToolsByName(['gr8r']);
        fixture.faux.setResponses([
          ai.fauxAssistantMessage(ai.fauxToolCall('gr8r', { action: 'task_create', project: 'AA', title: 'ALPHA_ORIGIN_TASK' }, { id: 'call-alpha-1' }), {
            stopReason: 'toolUse',
          }),
          ai.fauxAssistantMessage('ALPHA_CREATED_ACK'),
        ]);
        await fixture.session.prompt('Create the Alpha origin task.', { expandPromptTemplates: false });
        await fixture.session.waitForIdle();

        const alphaTasks = assertArray((await alphaServer.api('GET', '/tasks?project=AA'))['tasks'], 'alpha tasks');
        const alphaKey = assertString(assertRecord(alphaTasks[0], 'alpha task')['key'], 'alpha task key');
        strictEqual(alphaKey, betaKey, `Alpha key (${alphaKey}) and Beta key (${betaKey}) must collide to make isolation falsifiable`);

        // Positive control: recovery evidence MUST include ALPHA_ORIGIN_TASK while pointed at Alpha.
        let alphaEvidence = '';
        await pollUntil(
          () => {
            alphaEvidence = collectRecoverySections(fixture.eventBus, fixture.session.sessionManager).join('\n');
            return alphaEvidence.includes('ALPHA_ORIGIN_TASK');
          },
          'positive recovery evidence containing ALPHA_ORIGIN_TASK on Alpha workspace',
          10_000,
        );

        // Switch workspace to Beta, emit session_start, and create a distinct sentinel task in project BB on Beta.
        // Polling until the sentinel appears in pi-posthorse:recovery-evidence acts as a deterministic synchronization
        // barrier proving Beta's background recovery refresh ran to completion.
        return await withEnv({ GR8R_URL: betaServer.url, GR8R_TOKEN: betaServer.token }, async () => {
          const betaRequestsBeforeSwitch = betaServer.requests.length;
          await fixture.session.extensionRunner.emit({ type: 'session_start', reason: 'resume' });
          assert.deepEqual(
            collectRecoverySections(fixture.eventBus, fixture.session.sessionManager),
            [],
            'Expected zero recovery sections immediately after switching workspace to Beta',
          );

          fixture.faux.setResponses([
            ai.fauxAssistantMessage(
              ai.fauxToolCall('gr8r', { action: 'task_create', project: 'BB', title: 'BETA_SENTINEL_REFRESH_BARRIER' }, { id: 'call-beta-sentinel' }),
              { stopReason: 'toolUse' },
            ),
            ai.fauxAssistantMessage('BETA_SENTINEL_ACK'),
          ]);
          await fixture.session.prompt('Create the Beta sentinel barrier task.', { expandPromptTemplates: false });
          await fixture.session.waitForIdle();

          const betaBarrierTasks = assertArray((await betaServer.api('GET', '/tasks?project=BB'))['tasks'], 'beta BB tasks');
          const sentinelKey = assertString(assertRecord(betaBarrierTasks[0], 'beta sentinel task')['key'], 'beta sentinel key');

          let betaEvidence = '';
          await pollUntil(
            () => {
              betaEvidence = collectRecoverySections(fixture.eventBus, fixture.session.sessionManager).join('\n');
              return betaEvidence.includes('BETA_SENTINEL_REFRESH_BARRIER') && betaEvidence.includes(sentinelKey);
            },
            `Beta recovery refresh barrier containing ${sentinelKey} / BETA_SENTINEL_REFRESH_BARRIER`,
            10_000,
          );

          assert.strictEqual(betaEvidence.includes('BETA_SENTINEL_REFRESH_BARRIER'), true, `Missing Beta sentinel in recovery evidence: ${betaEvidence}`);
          assert.strictEqual(betaEvidence.includes('BETA_SECRET_SHOULD_NEVER_LEAK'), false, `Beta workspace task leaked: ${betaEvidence}`);
          assert.strictEqual(betaEvidence.includes(alphaKey), false, `Alpha colliding key ${alphaKey} leaked into Beta recovery evidence: ${betaEvidence}`);

          const betaRequestsAfterSwitch = betaServer.requests.slice(betaRequestsBeforeSwitch);
          assert.ok(
            betaRequestsAfterSwitch.some(req => req.method === 'GET' && req.url === `/api/tasks/${encodeURIComponent(sentinelKey)}`),
            `Expected Beta recovery refresher to GET /api/tasks/${sentinelKey}; saw ${JSON.stringify(betaRequestsAfterSwitch)}`,
          );
          const leakedTaskLookups = betaRequestsAfterSwitch.filter(req => req.url.startsWith(`/api/tasks/${encodeURIComponent(alphaKey)}`));
          assert.deepEqual(
            leakedTaskLookups,
            [],
            `Beta server must receive ZERO task lookup requests for ${alphaKey} after switch; saw ${JSON.stringify(leakedTaskLookups)}`,
          );
          assert.deepEqual(fixture.errors, [], `unexpected extension errors: ${JSON.stringify(fixture.errors)}`);
          return `colliding key ${alphaKey}: Alpha recovery verified; Beta barrier ${sentinelKey} refreshed with 0 ${alphaKey} lookups & 0 leaks`;
        });
      });
    } finally {
      await runCleanups(cleanups);
    }
  });
}

/**
 * @param {CellCheckResult[]} checks
 * @param {string} repoRoot
 * @param {EphemeralGr8rServer} server
 * @param {boolean} keepTemp
 * @returns {Promise<void>}
 */
async function checkSiblingCoexistence(checks, repoRoot, server, keepTemp) {
  await runCheck(checks, 'coding-agent: coexistence with synthetic sibling extension (both load orders)', async () =>
    withEnv({ GR8R_URL: server.url, GR8R_TOKEN: server.token }, async () => {
      const siblingDir = createShortTempDir('gr8r-6cell-sib-');
      try {
        const siblingPath = join(siblingDir, 'sibling-ext.js');
        const gr8rPath = join(repoRoot, 'extensions/gr8r.js');
        writeFileSync(
          siblingPath,
          `export default function (pi) {
  pi.registerTool({
    name: 'compat_sibling_tool',
    label: 'Compat Sibling',
    description: 'Synthetic sibling tool for coexistence verification',
    parameters: { type: 'object', properties: { echo: { type: 'string' } }, required: ['echo'] },
    async execute(_id, args) {
      const value = typeof args === 'object' && args !== null && typeof args.echo === 'string' ? args.echo : '';
      return { content: [{ type: 'text', text: 'SIBLING:' + value }], details: { echo: value } };
    },
  });
  pi.events.on('pi-posthorse:recovery-evidence', req => {
    if (req && typeof req === 'object' && typeof req.addSection === 'function') {
      req.addSection('SIBLING_RECOVERY_OK');
    }
  });
}
`,
        );

        const orders = [
          { label: 'gr8r-first', paths: [gr8rPath, siblingPath] },
          { label: 'sibling-first', paths: [siblingPath, gr8rPath] },
        ];
        for (const order of orders) {
          const fixture = await openSessionFixture({ repoRoot, packageMode: 'extensions', extensionPaths: order.paths, keepTemp });
          try {
            const taskTitle = `SIBLING_COEXIST_${order.label}`;
            fixture.session.setActiveToolsByName(['gr8r', 'compat_sibling_tool']);
            fixture.faux.setResponses([
              ai.fauxAssistantMessage(
                [
                  ai.fauxToolCall('gr8r', { action: 'task_create', project: 'AA', title: taskTitle }, { id: `call-gr8r-${order.label}` }),
                  ai.fauxToolCall('compat_sibling_tool', { echo: order.label }, { id: `call-sib-${order.label}` }),
                ],
                { stopReason: 'toolUse' },
              ),
              ai.fauxAssistantMessage(`COEXIST_DONE_${order.label}`),
            ]);
            await fixture.session.prompt(`Run gr8r mutation and sibling tool (${order.label}).`, { expandPromptTemplates: false });
            await fixture.session.waitForIdle();

            const sibResults = findBranchToolResults(fixture.session.sessionManager, 'compat_sibling_tool');
            assert.strictEqual(sibResults.length, 1, `${order.label}: expected 1 sibling tool result`);
            const sibText = firstTextBlock(assertRecord(sibResults[0], 'sibling result'));
            strictEqual(sibText, `SIBLING:${order.label}`, `${order.label}: expected SIBLING:${order.label}, got ${sibText}`);

            /** @type {string[]} */
            let combinedSections = [];
            await pollUntil(
              () => {
                combinedSections = collectRecoverySections(fixture.eventBus, fixture.session.sessionManager);
                return combinedSections.includes('SIBLING_RECOVERY_OK') && combinedSections.some(sec => sec.includes(taskTitle));
              },
              `${order.label}: single pi-posthorse:recovery-evidence event returning BOTH Gr8r (${taskTitle}) and sibling marker`,
              10_000,
            );
            assert.ok(combinedSections.includes('SIBLING_RECOVERY_OK'), `${order.label}: missing sibling recovery marker`);
            assert.ok(
              combinedSections.some(sec => sec.includes(taskTitle)),
              `${order.label}: missing Gr8r recovery evidence for ${taskTitle}`,
            );
            assert.deepEqual(fixture.errors, [], `${order.label} errors: ${JSON.stringify(fixture.errors)}`);
          } finally {
            await fixture.close();
          }
        }
        return 'both load orders (gr8r-first & sibling-first) produced Gr8r + sibling recovery evidence together';
      } finally {
        if (!keepTemp) {
          removeTempDir(siblingDir);
        }
      }
    }),
  );
}

/**
 * @param {readonly unknown[]} entries
 * @returns {PlainRecord}
 */
function findUserImageBlock(entries) {
  for (const entry of entries) {
    if (!isRecord(entry) || entry['type'] !== 'message' || !isRecord(entry['message']) || entry['message']['role'] !== 'user') {
      continue;
    }
    if (!Array.isArray(entry['message']['content'])) {
      continue;
    }
    const content = assertArray(entry['message']['content'], 'user message content');
    const image = content.find(part => isRecord(part) && part['type'] === 'image');
    if (isRecord(image)) {
      return image;
    }
  }
  assert.fail('Expected a user message containing an image content block in session branch');
}

/**
 * @param {CellCheckResult[]} checks
 * @param {string} repoRoot
 * @param {boolean} keepTemp
 * @returns {Promise<void>}
 */
async function checkFitchSpecificCapabilities(checks, repoRoot, keepTemp) {
  await runCheck(checks, 'fitch-coding-agent: real ToolInfo.deactivated & disk-backed getBranch({ images: "defer" })', async () => {
    const smDir = createShortTempDir('gr8r-6cell-fitch-sm-');
    try {
      const imgPayload = Buffer.alloc(128, 0x41).toString('base64');
      const writer = sdk.SessionManager.create(smDir, smDir);
      writer.appendMessage({
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect deferred disk image' },
          { type: 'image', data: imgPayload, mimeType: 'image/png' },
        ],
        timestamp: Date.now(),
      });
      writer.appendMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'Persisted image turn' }],
        api: 'faux',
        provider: 'faux',
        model: 'faux-1',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: Date.now(),
      });
      const sessionFile = assertString(writer.getSessionFile(), 'file-backed sessionFile');

      const reopened = sdk.SessionManager.open(sessionFile, smDir);
      const deferredBranch = assertArray(callMethod(reopened, 'getBranch', undefined, { images: 'defer' }), 'deferred getBranch');
      const materializedBranch = assertArray(reopened.getBranch(), 'materialized getBranch');
      const deferredImg = findUserImageBlock(deferredBranch);
      const materializedImg = findUserImageBlock(materializedBranch);
      assert.strictEqual(deferredImg['data'], '', `Expected deferred disk image data to be "", got length ${String(deferredImg['data']).length}`);
      assert.strictEqual(materializedImg['data'], imgPayload, 'Expected default getBranch() to materialize full disk-backed image payload');

      const fixture = await openSessionFixture({
        repoRoot,
        packageMode: 'package',
        sessionManager: reopened,
        noBuiltinTools: false,
        extensionFactories: [sdk.createToolSearchExtension()],
        keepTemp,
      });
      try {
        // Activate tool_search, then explicitly deselect it on the REAL Fitch AgentSession so Fitch marks tool_search deactivated: true.
        const beforeTools = fixture.session.getAllTools();
        assert.ok(
          beforeTools.some(tool => tool.name === 'tool_search'),
          `Expected real Fitch AgentSession to have tool_search registered, got ${beforeTools.map(t => t.name).join(', ')}`,
        );
        fixture.session.setActiveToolsByName(['read', 'tool_search']);
        fixture.session.setActiveToolsByName(['read']);

        const afterDeselect = fixture.session.getAllTools();
        const toolSearchInfo = afterDeselect.find(tool => tool.name === 'tool_search');
        assert.strictEqual(getProp(toolSearchInfo, 'deactivated'), true, 'Real Fitch getAllTools() must expose deactivated: true on tool_search');

        // Trigger Gr8r's real session_start discovery handler and verify tool_search stays inactive!
        await fixture.session.extensionRunner.emit({ type: 'session_start', reason: 'resume' });
        const activeAfterStart = fixture.session.getActiveToolNames();
        assert.strictEqual(
          activeAfterStart.includes('tool_search'),
          false,
          `Gr8r discovery(pi) must NOT re-enable deactivated tool_search; active=${JSON.stringify(activeAfterStart)}`,
        );
        assert.deepEqual(fixture.errors, [], `unexpected Fitch extension errors: ${JSON.stringify(fixture.errors)}`);
        return 'real Fitch deactivated tool_search preserved; disk-backed getBranch({ images: "defer" }) deferred vs materialized verified';
      } finally {
        await fixture.close();
      }
    } finally {
      if (!keepTemp) {
        removeTempDir(smDir);
      }
    }
  });
}

/** @returns {Promise<void>} */
async function main() {
  const cellNum = Number(process.env['COMPAT_CELL']);
  assert.ok(cellNum === 1 || cellNum === 2, `Expected COMPAT_CELL=1 or 2, got ${String(process.env['COMPAT_CELL'])}`);
  /** @type {CellId} */
  const cell = cellNum;
  const label = cell === 1 ? 'Official Pi 1.12.0 (coding-agent)' : 'Fitch Pi 1.12.0 (coding-agent)';
  const repoRoot = assertString(process.env['COMPAT_REPO_ROOT'], 'COMPAT_REPO_ROOT');
  const hostRoot = assertString(process.env['COMPAT_HOST_ROOT'], 'COMPAT_HOST_ROOT');
  const reportFile = process.env['COMPAT_REPORT_FILE'];
  const keepTemp = process.env['COMPAT_KEEP_TEMP'] === '1';

  const startedAt = Date.now();
  /** @type {CellCheckResult[]} */
  const checks = [];
  /** @type {Record<string, string>} */
  let graph = {};
  /** @type {EphemeralGr8rServer | undefined} */
  let server;

  try {
    await runCheck(checks, `host provenance (${label})`, async () => {
      graph = verifyHostProvenance(cell, hostRoot);
      return graph['@earendil-works/pi-coding-agent'];
    });
    server = await startEphemeralGr8rServer(repoRoot, { seedProject: { key: 'AA', name: 'Alpha' }, keepTemp });
    await checkPackageLoadAndLifecycle(checks, repoRoot, server, keepTemp);
    await checkUuidV7DistinctSessions(checks, repoRoot, server, keepTemp);
    await checkCrossWorkspaceRecoveryIsolation(checks, repoRoot, keepTemp);
    await checkSiblingCoexistence(checks, repoRoot, server, keepTemp);
    if (cell === 2) {
      await checkFitchSpecificCapabilities(checks, repoRoot, keepTemp);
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
    if (server !== undefined) {
      await server.close();
    }
  }
}

await main();
