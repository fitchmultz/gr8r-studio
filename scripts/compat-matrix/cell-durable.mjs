import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  assertArray,
  assertBoolean,
  assertRecord,
  assertString,
  callAsyncMethod,
  callMethod,
  createShortTempDir,
  errorMessage,
  isRecord,
  removeTempDir,
  runCheck,
  startEphemeralGr8rServer,
  writeReportFile,
} from './common.mjs';
import {
  allConversationEntries,
  createRoutedResponder,
  extractTaskKey,
  findToolResults,
  getFauxHelpers,
  hasTerminalToolTaskWrite,
  hasToolMemoWrite,
  lastNonSystemMessage,
  latestUserText,
  loadDurableHost,
  makeTextMessage,
  makeToolCallMessage,
  messageText,
  openDurableHarness,
  replayGr8rSection,
  requestUrlString,
  submitAndWait,
  submitUntilCrash,
  waitForHarnessQuiet,
} from './durable-harness.mjs';

/** @type {(actual: unknown, expected: unknown, message?: string | Error) => void} */
const strictEqual = assert.strictEqual;

/**
 * @import { CellCheckResult, CellId, CellReport, EphemeralGr8rServer, PlainRecord } from './common.mjs';
 * @import { DurableHost } from './durable-harness.mjs';
 */

/**
 * @param {DurableHost} host
 * @param {EphemeralGr8rServer} server
 * @param {CellCheckResult[]} checks
 * @param {boolean} keepTemp
 * @returns {Promise<void>}
 */
async function checkCrudLifecycle(host, server, checks, keepTemp) {
  await runCheck(checks, 'durable: read + write lifecycle (status/create/claim/comment/view/done)', async () => {
    const dir = createShortTempDir('gr8r-dur-crud-');
    const helpers = getFauxHelpers(host);
    let createdKey = '';
    const responses = createRoutedResponder(ctx => {
      const last = lastNonSystemMessage(ctx);
      if (last?.['role'] === 'toolResult') {
        const text = messageText(last);
        if (createdKey === '' && /Created AA-\d+/.test(text)) {
          createdKey = extractTaskKey(text);
        }
        return makeTextMessage(helpers, `ACK:${text.slice(0, 60)}`);
      }
      const prompt = latestUserText(ctx);
      if (prompt === 'STEP_STATUS') {
        return makeToolCallMessage(helpers, 'gr8r', { action: 'status' }, 'call-status');
      }
      if (prompt === 'STEP_CREATE') {
        return makeToolCallMessage(helpers, 'gr8r', { action: 'task_create', project: 'AA', title: 'Durable CRUD Task' }, 'call-create');
      }
      if (prompt === 'STEP_CLAIM') {
        return makeToolCallMessage(helpers, 'gr8r', { action: 'task_claim', keys: [createdKey] }, 'call-claim');
      }
      if (prompt === 'STEP_COMMENT') {
        return makeToolCallMessage(helpers, 'gr8r', { action: 'comment_add', keys: [createdKey], text: 'Durable note' }, 'call-comment');
      }
      if (prompt === 'STEP_VIEW') {
        return makeToolCallMessage(helpers, 'gr8r', { action: 'task_view', keys: [createdKey] }, 'call-view');
      }
      if (prompt === 'STEP_DONE') {
        return makeToolCallMessage(helpers, 'gr8r', { action: 'task_done', keys: [createdKey], verified: 'durable-cell' }, 'call-done');
      }
      return makeTextMessage(helpers, 'IDLE');
    });

    try {
      const opened = await openDurableHarness(host, {
        sqliteFile: join(dir, 'crud.sqlite'),
        extensionOptions: { url: server.url, token: server.token },
        responses,
      });
      try {
        for (const step of ['STEP_STATUS', 'STEP_CREATE', 'STEP_CLAIM', 'STEP_COMMENT', 'STEP_VIEW', 'STEP_DONE']) {
          await submitAndWait(host, opened.root, step);
        }
        const results = findToolResults(await allConversationEntries(host, opened.root), 'gr8r');
        assert.equal(results.length, 6, `Expected 6 gr8r tool results, got ${results.length}`);
        for (const res of results) {
          assert.notEqual(res['isError'], true, `Unexpected tool error: ${messageText(res)}`);
        }
        assert.match(messageText(results[4]), /Durable CRUD Task/);

        const persisted = await server.api('GET', `/tasks/${encodeURIComponent(createdKey)}`);
        const persistedTask = assertRecord(persisted['task'], 'persisted.task');
        assert.strictEqual(persistedTask['key'], createdKey, 'Persisted task key mismatch');
        assert.strictEqual(persistedTask['title'], 'Durable CRUD Task', 'Persisted task title mismatch');
        assert.strictEqual(persistedTask['status'], 'done', 'Persisted task status must be done');
        const persistedComments = assertArray(persisted['comments'], 'persisted.comments');
        assert.ok(
          persistedComments.some(c => isRecord(c) && c['text'] === 'Durable note'),
          `Expected persisted comment "Durable note", got ${JSON.stringify(persistedComments)}`,
        );
        return `task ${createdKey}: 6/6 actions succeeded & persisted (done + comment read-back verified)`;
      } finally {
        await opened.close();
      }
    } finally {
      if (!keepTemp) {
        removeTempDir(dir);
      }
    }
  });
}

/**
 * @param {DurableHost} host
 * @param {EphemeralGr8rServer} server
 * @param {CellCheckResult[]} checks
 * @param {boolean} keepTemp
 * @returns {Promise<void>}
 */
async function checkReadCrashRecovery(host, server, checks, keepTemp) {
  await runCheck(checks, 'durable: read crash recovery (crash before settle -> reopen & resume)', async () => {
    const dir = createShortTempDir('gr8r-dur-readcrash-');
    const sqliteFile = join(dir, 'read-crash.sqlite');
    const helpers = getFauxHelpers(host);
    const makeResponses = () =>
      createRoutedResponder(ctx => {
        const last = lastNonSystemMessage(ctx);
        if (last?.['role'] === 'toolResult') {
          return makeTextMessage(helpers, 'READ_RECOVERED_OK');
        }
        return makeToolCallMessage(helpers, 'gr8r', { action: 'status' }, 'call-read-crash');
      });

    const countWorkspaceGets = () => server.requests.filter(req => req.method === 'GET' && req.url === '/api/workspace').length;
    const beforeCrashGets = countWorkspaceGets();

    try {
      let crashed = false;
      const opened1 = await openDurableHarness(host, {
        sqliteFile,
        extensionOptions: { url: server.url, token: server.token },
        responses: makeResponses(),
        beforeCommit: batches => {
          if (crashed) {
            throw new Error('Simulated crash: store unavailable');
          }
          if (hasTerminalToolTaskWrite(batches)) {
            crashed = true;
            throw new Error('SIMULATED_READ_SETTLE_CRASH');
          }
        },
      });
      await submitUntilCrash(host, opened1, 'RUN_READ', () => crashed, 'simulated read terminal crash');
      const afterCrashGets = countWorkspaceGets();
      assert.ok(afterCrashGets > beforeCrashGets, `Expected GET /api/workspace before crash (before=${beforeCrashGets}, after=${afterCrashGets})`);

      const opened2 = await openDurableHarness(host, {
        sqliteFile,
        extensionOptions: { url: server.url, token: server.token },
        responses: makeResponses(),
      });
      try {
        callMethod(opened2.harness, 'resume');
        await waitForHarnessQuiet(host, opened2.harness, 'read crash resume quiet');
        const results = findToolResults(await allConversationEntries(host, opened2.root), 'gr8r');
        assert.strictEqual(results.length, 1, 'Expected 1 recovered status tool result');
        assert.notEqual(results[0]?.['isError'], true, `Recovered status failed: ${messageText(results[0])}`);

        const afterResumeGets = countWorkspaceGets();
        assert.ok(
          afterResumeGets > afterCrashGets,
          `Expected fresh GET /api/workspace after SQLite reopen (beforeReopen=${afterCrashGets}, afterResume=${afterResumeGets})`,
        );
        const liveWorkspace = await server.api('GET', '/workspace');
        const liveRev = liveWorkspace['rev'];
        assert.ok(typeof liveRev === 'number', 'Expected numeric workspace rev from ephemeral Gr8r server');
        const liveProjectCount = assertArray(liveWorkspace['projects'], 'workspace.projects').length;
        const expectedStatusLine = `connected, ${liveProjectCount} projects (rev ${liveRev}).`;
        const recoveredText = messageText(results[0]);
        assert.ok(recoveredText.includes(expectedStatusLine), `Expected recovered status output to include "${expectedStatusLine}", got: ${recoveredText}`);
        return `read crash recovered cleanly on SQLite reopen (GET /api/workspace: ${afterCrashGets - beforeCrashGets} pre-crash, ${afterResumeGets - afterCrashGets} post-reopen)`;
      } finally {
        await opened2.close();
      }
    } finally {
      if (!keepTemp) {
        removeTempDir(dir);
      }
    }
  });
}

/**
 * @param {DurableHost} host
 * @param {EphemeralGr8rServer} server
 * @param {CellCheckResult[]} checks
 * @param {boolean} keepTemp
 * @returns {Promise<void>}
 */
async function checkPostReceiptWriteCrashRecovery(host, server, checks, keepTemp) {
  await runCheck(checks, 'durable: post-receipt write crash replay (0 extra HTTP requests on resume)', async () => {
    const dir = createShortTempDir('gr8r-dur-postreceipt-');
    const sqliteFile = join(dir, 'post-receipt.sqlite');
    const helpers = getFauxHelpers(host);
    const title = `Post-Receipt Task ${Date.now()}`;

    let postCount = 0;
    let preCrashKey = '';
    let afterReopen = false;
    let requestsAfterReopen = 0;
    /** @type {typeof globalThis.fetch} */
    const countingFetch = async (input, init) => {
      const urlText = requestUrlString(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (afterReopen) {
        requestsAfterReopen += 1;
      }
      const response = await globalThis.fetch(input, init);
      if (method === 'POST' && urlText.endsWith('/api/tasks')) {
        postCount += 1;
        /** @type {unknown} */
        const body = await response.clone().json();
        const task = isRecord(body) && isRecord(body['task']) ? body['task'] : undefined;
        if (task !== undefined && typeof task['key'] === 'string') {
          preCrashKey = task['key'];
        }
      }
      return response;
    };

    const makeResponses = () =>
      createRoutedResponder(ctx => {
        const last = lastNonSystemMessage(ctx);
        if (last?.['role'] === 'toolResult') {
          return makeTextMessage(helpers, 'POST_RECEIPT_DONE');
        }
        return makeToolCallMessage(helpers, 'gr8r', { action: 'task_create', project: 'AA', title }, 'call-post-receipt');
      });

    try {
      let receiptPersisted = false;
      let crashed = false;
      const opened1 = await openDurableHarness(host, {
        sqliteFile,
        extensionOptions: { url: server.url, token: server.token, fetch: countingFetch },
        responses: makeResponses(),
        beforeCommit: batches => {
          if (crashed) {
            throw new Error('Simulated crash: store unavailable');
          }
          if (!receiptPersisted && hasToolMemoWrite(batches, 'gr8r.receipt')) {
            receiptPersisted = true;
            return;
          }
          if (receiptPersisted && hasTerminalToolTaskWrite(batches)) {
            crashed = true;
            throw new Error('SIMULATED_POST_RECEIPT_CRASH');
          }
        },
      });
      await submitUntilCrash(
        host,
        opened1,
        'CREATE_POST_RECEIPT',
        () => crashed,
        'simulated post-receipt crash before terminal settle',
        () => {
          assert.equal(postCount, 1, `Expected exactly 1 POST /tasks before crash, got ${postCount}`);
          assert.ok(preCrashKey !== '', 'Expected pre-crash POST /tasks response to return a task key');
        },
      );

      afterReopen = true;
      const opened2 = await openDurableHarness(host, {
        sqliteFile,
        extensionOptions: { url: server.url, token: server.token, fetch: countingFetch },
        responses: makeResponses(),
      });
      try {
        callMethod(opened2.harness, 'resume');
        await waitForHarnessQuiet(host, opened2.harness, 'post-receipt resume quiet');
        const results = findToolResults(await allConversationEntries(host, opened2.root), 'gr8r');
        assert.equal(results.length, 1, 'Expected 1 replayed tool result');
        const resultText = messageText(results[0]);
        assert.notEqual(results[0]?.['isError'], true, `Post-receipt replay errored: ${resultText}`);
        const key = extractTaskKey(resultText);
        strictEqual(key, preCrashKey, `Resumed post-receipt key (${key}) must match pre-crash key (${preCrashKey})`);
        assert.equal(requestsAfterReopen, 0, `Post-receipt replay must make 0 HTTP requests after reopen, got ${requestsAfterReopen}`);
        assert.equal(postCount, 1, `Expected 1 total POST /tasks, got ${postCount}`);
        return `replayed exact ${key} from gr8r.receipt memo with 0 extra HTTP requests`;
      } finally {
        await opened2.close();
      }
    } finally {
      if (!keepTemp) {
        removeTempDir(dir);
      }
    }
  });
}

/**
 * @param {DurableHost} host
 * @param {EphemeralGr8rServer} server
 * @param {CellCheckResult[]} checks
 * @param {boolean} keepTemp
 * @returns {Promise<void>}
 */
async function checkVerifiedAutoMidFlightRecovery(host, server, checks, keepTemp) {
  await runCheck(checks, 'durable: mid-flight crash auto-recovery (upgraded idempotencyKeys: true server)', async () => {
    const dir = createShortTempDir('gr8r-dur-autofly-');
    const sqliteFile = join(dir, 'midflight-auto.sqlite');
    const helpers = getFauxHelpers(host);
    const title = `Auto-Recovered Midflight ${Date.now()}`;

    /** @type {Array<{ readonly idempotencyKey: string; readonly replayHeader: string | null }>} */
    const taskPosts = [];
    /** @type {Array<{ readonly idempotencyKey: string; readonly replayHeader: string | null; readonly payload: PlainRecord }>} */
    const replayPosts = [];
    /** @type {typeof globalThis.fetch} */
    const countingFetch = async (input, init) => {
      const urlText = requestUrlString(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const response = await globalThis.fetch(input, init);
      if (method === 'POST' && urlText.endsWith('/api/tasks')) {
        const headers = new Headers(init?.headers);
        taskPosts.push({
          idempotencyKey: headers.get('idempotency-key') ?? '',
          replayHeader: response.headers.get('x-idempotent-replay'),
        });
      } else if (method === 'POST' && urlText.endsWith('/api/idempotency/replay')) {
        const headers = new Headers(init?.headers);
        /** @type {unknown} */
        const parsed = typeof init?.body === 'string' && init.body !== '' ? JSON.parse(init.body) : {};
        replayPosts.push({
          idempotencyKey: headers.get('idempotency-key') ?? '',
          replayHeader: response.headers.get('x-idempotent-replay'),
          payload: isRecord(parsed) ? parsed : {},
        });
      }
      return response;
    };

    const makeResponses = () =>
      createRoutedResponder(ctx => {
        const last = lastNonSystemMessage(ctx);
        if (last?.['role'] === 'toolResult') {
          return makeTextMessage(helpers, 'MIDFLIGHT_AUTO_OK');
        }
        return makeToolCallMessage(helpers, 'gr8r', { action: 'task_create', project: 'AA', title }, 'call-midflight-auto');
      });

    try {
      let crashed = false;
      const opened1 = await openDurableHarness(host, {
        sqliteFile,
        extensionOptions: { url: server.url, token: server.token, fetch: countingFetch },
        responses: makeResponses(),
        beforeCommit: batches => {
          if (crashed) {
            throw new Error('Simulated crash: store unavailable');
          }
          if (hasToolMemoWrite(batches, 'gr8r.receipt')) {
            crashed = true;
            throw new Error('SIMULATED_MIDFLIGHT_BEFORE_RECEIPT');
          }
        },
      });
      await submitUntilCrash(
        host,
        opened1,
        'CREATE_MIDFLIGHT_AUTO',
        () => crashed,
        'mid-flight crash before gr8r.receipt commit',
        () => {
          assert.equal(taskPosts.length, 1, `Expected 1 POST /tasks before crash, got ${taskPosts.length}`);
          assert.equal(replayPosts.length, 0, `Expected 0 POST /idempotency/replay before crash, got ${replayPosts.length}`);
          assert.ok((taskPosts[0]?.idempotencyKey ?? '') !== '', 'Pre-crash POST /tasks must send a non-empty Idempotency-Key');
        },
      );

      const opened2 = await openDurableHarness(host, {
        sqliteFile,
        extensionOptions: { url: server.url, token: server.token, fetch: countingFetch },
        responses: makeResponses(),
      });
      try {
        callMethod(opened2.harness, 'resume');
        await waitForHarnessQuiet(host, opened2.harness, 'mid-flight auto recovery quiet');
        const results = findToolResults(await allConversationEntries(host, opened2.root), 'gr8r');
        assert.equal(results.length, 1, 'Expected 1 recovered tool result');
        const text = messageText(results[0]);
        assert.notEqual(results[0]?.['isError'], true, `Auto recovery failed: ${text}`);
        const recoveredKey = extractTaskKey(text);

        assert.equal(taskPosts.length, 1, `Expected exactly 1 POST /tasks total (no duplicate write on recovery), got ${taskPosts.length}`);
        assert.equal(replayPosts.length, 1, `Expected exactly 1 POST /idempotency/replay on recovery, got ${replayPosts.length}`);
        const initialPost = taskPosts[0];
        const recoveryPost = replayPosts[0];
        assert.ok(initialPost !== undefined && recoveryPost !== undefined);
        strictEqual(recoveryPost.idempotencyKey, initialPost.idempotencyKey, 'Recovery replay must send the exact same Idempotency-Key as pre-crash POST');
        assert.strictEqual(recoveryPost.payload['method'], 'POST', 'Recovery replay payload must carry original method POST');
        assert.strictEqual(recoveryPost.payload['path'], '/api/tasks', 'Recovery replay payload must carry original path /api/tasks');
        assert.strictEqual(recoveryPost.replayHeader, 'true', 'Server must mark recovery response with x-idempotent-replay: true');

        const tasksRes = await server.api('GET', '/tasks?project=AA');
        const matching = assertArray(tasksRes['tasks'], 'server tasks').filter(t => isRecord(t) && t['title'] === title);
        assert.strictEqual(matching.length, 1, `Expected exactly 1 task created on server for "${title}", found ${matching.length}`);
        assert.strictEqual(assertRecord(matching[0], 'matching[0]')['key'], recoveredKey, 'Recovered key must match the single server task');
        return `auto-recovered ${recoveredKey} via x-idempotent-replay=true with 1 server task`;
      } finally {
        await opened2.close();
      }
    } finally {
      if (!keepTemp) {
        removeTempDir(dir);
      }
    }
  });
}

/**
 * @param {DurableHost} host
 * @param {EphemeralGr8rServer} server
 * @param {CellCheckResult[]} checks
 * @param {boolean} keepTemp
 * @returns {Promise<void>}
 */
async function checkLegacyFailClosedUncertainRecovery(host, server, checks, keepTemp) {
  await runCheck(checks, 'durable: mid-flight crash fail-closed uncertain (legacy server without idempotencyKeys)', async () => {
    const dir = createShortTempDir('gr8r-dur-legacy-');
    const sqliteFile = join(dir, 'midflight-legacy.sqlite');
    const helpers = getFauxHelpers(host);
    const title = `Legacy Uncertain Midflight ${Date.now()}`;

    let postCount = 0;
    /** @type {typeof globalThis.fetch} */
    const legacyFetch = async (input, init) => {
      const urlText = requestUrlString(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && urlText.endsWith('/api/tasks')) {
        postCount += 1;
      }
      const res = await globalThis.fetch(input, init);
      if (method === 'GET' && (urlText.endsWith('/api/config') || urlText.endsWith('/api/status'))) {
        /** @type {unknown} */
        const body = JSON.parse(await res.text());
        if (isRecord(body)) {
          const legacyBody = { ...body };
          delete legacyBody['idempotencyKeys'];
          delete legacyBody['idempotencyReplayOnly'];
          return new Response(JSON.stringify(legacyBody), {
            status: res.status,
            headers: { 'content-type': 'application/json' },
          });
        }
      }
      return res;
    };

    const makeResponses = () =>
      createRoutedResponder(ctx => {
        const last = lastNonSystemMessage(ctx);
        if (last?.['role'] === 'toolResult') {
          return makeTextMessage(helpers, 'LEGACY_UNCERTAIN_ACK');
        }
        return makeToolCallMessage(helpers, 'gr8r', { action: 'task_create', project: 'AA', title }, 'call-midflight-legacy');
      });

    try {
      let crashed = false;
      const opened1 = await openDurableHarness(host, {
        sqliteFile,
        extensionOptions: { url: server.url, token: server.token, fetch: legacyFetch },
        responses: makeResponses(),
        beforeCommit: batches => {
          if (crashed) {
            throw new Error('Simulated crash: store unavailable');
          }
          if (hasToolMemoWrite(batches, 'gr8r.receipt')) {
            crashed = true;
            throw new Error('SIMULATED_LEGACY_MIDFLIGHT_CRASH');
          }
        },
      });
      await submitUntilCrash(
        host,
        opened1,
        'CREATE_MIDFLIGHT_LEGACY',
        () => crashed,
        'legacy mid-flight crash before gr8r.receipt commit',
        () => {
          assert.equal(postCount, 1, `Expected 1 POST /tasks before legacy crash, got ${postCount}`);
        },
      );

      const opened2 = await openDurableHarness(host, {
        sqliteFile,
        extensionOptions: { url: server.url, token: server.token, fetch: legacyFetch },
        responses: makeResponses(),
      });
      try {
        callMethod(opened2.harness, 'resume');
        await waitForHarnessQuiet(host, opened2.harness, 'legacy uncertain resume quiet');
        const results = findToolResults(await allConversationEntries(host, opened2.root), 'gr8r');
        assert.equal(results.length, 1, 'Expected 1 uncertain tool result on legacy server');
        const msg = assertRecord(results[0], 'legacy tool result');
        assert.equal(assertBoolean(msg['isError'], 'legacy tool result isError'), true, 'Legacy mid-flight crash must return isError: true');
        assert.match(messageText(msg), /uncertain/i, `Expected "uncertain" message, got: ${messageText(msg)}`);
        assert.equal(postCount, 1, `Legacy server recovery must NOT blindly resend POST /tasks; got ${postCount}`);
        return 'returned isError: true + uncertain with 1 POST total (no blind resend)';
      } finally {
        await opened2.close();
      }
    } finally {
      if (!keepTemp) {
        removeTempDir(dir);
      }
    }
  });
}

/**
 * @param {DurableHost} host
 * @param {EphemeralGr8rServer} server
 * @param {CellCheckResult[]} checks
 * @param {boolean} keepTemp
 * @returns {Promise<void>}
 */
async function checkForkAsOfIsolationAndCodemode(host, server, checks, keepTemp) {
  await runCheck(checks, 'durable: fork asOf session doc & prompt section isolation + codemode coexistence', async () => {
    const dir = createShortTempDir('gr8r-dur-fork-');
    const helpers = getFauxHelpers(host);

    let rootPromptObserved = '';
    let forkPromptObserved = '';
    const responses = createRoutedResponder(ctx => {
      const last = lastNonSystemMessage(ctx);
      if (last?.['role'] === 'toolResult') {
        return makeTextMessage(helpers, `TOOL_OK:${messageText(last).slice(0, 60)}`);
      }
      const prompt = latestUserText(ctx);
      const gr8rSection = replayGr8rSection(ctx);
      if (prompt === 'CREATE_TASK_A') {
        return makeToolCallMessage(helpers, 'gr8r', { action: 'task_create', project: 'AA', title: 'FORK_BASE_TASK_A' }, 'call-task-a');
      }
      if (prompt === 'CREATE_TASK_B') {
        return makeToolCallMessage(helpers, 'gr8r', { action: 'task_create', project: 'AA', title: 'ROOT_ONLY_TASK_B' }, 'call-task-b');
      }
      if (prompt === 'CREATE_TASK_C') {
        return makeToolCallMessage(helpers, 'gr8r', { action: 'task_create', project: 'AA', title: 'FORK_ONLY_TASK_C' }, 'call-task-c');
      }
      if (prompt === 'INSPECT_ROOT_SECTION') {
        rootPromptObserved = gr8rSection;
        return makeTextMessage(helpers, 'ROOT_SECTION_CAPTURED');
      }
      if (prompt === 'INSPECT_FORK_SECTION') {
        forkPromptObserved = gr8rSection;
        return makeTextMessage(helpers, 'FORK_SECTION_CAPTURED');
      }
      if (prompt === 'RUN_CODEMODE_GR8R') {
        return makeToolCallMessage(
          helpers,
          'codemode',
          {
            code: 'const r = await tools.gr8r({ action: "status" }); if (r && typeof r === "object" && r.isError) throw new Error("nested gr8r error: " + JSON.stringify(r)); return r;',
          },
          'call-codemode-gr8r',
        );
      }
      return makeTextMessage(helpers, 'OK');
    });

    try {
      const opened = await openDurableHarness(host, {
        sqliteFile: join(dir, 'fork.sqlite'),
        extensionOptions: { url: server.url, token: server.token },
        withCodemode: true,
        responses,
      });
      try {
        await submitAndWait(host, opened.root, 'CREATE_TASK_A');
        const rootEntriesAtFork = await allConversationEntries(host, opened.root);
        const forkEntry = rootEntriesAtFork.at(-1);
        assert.ok(forkEntry !== undefined && forkEntry['id'] !== undefined, 'Expected entry id for fork');

        // Mutate Task B on root BEFORE forking at forkEntry.id to genuinely prove historical `asOf` fork semantics!
        await submitAndWait(host, opened.root, 'CREATE_TASK_B');

        const forked = await callAsyncMethod(
          opened.root,
          'fork',
          forkEntry['id'],
          { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
          host.backgroundContext,
        );

        await submitAndWait(host, forked, 'CREATE_TASK_C');
        await submitAndWait(host, opened.root, 'INSPECT_ROOT_SECTION');
        await submitAndWait(host, forked, 'INSPECT_FORK_SECTION');

        assert.ok(rootPromptObserved.includes('FORK_BASE_TASK_A'), 'Root prompt section must include pre-fork task A');
        assert.ok(rootPromptObserved.includes('ROOT_ONLY_TASK_B'), 'Root prompt section must include post-fork root task B');
        assert.equal(rootPromptObserved.includes('FORK_ONLY_TASK_C'), false, 'Root prompt section must NOT see fork-only task C');

        assert.ok(forkPromptObserved.includes('FORK_BASE_TASK_A'), 'Fork prompt section must inherit pre-fork task A (asOf)');
        assert.ok(forkPromptObserved.includes('FORK_ONLY_TASK_C'), 'Fork prompt section must include fork-only task C');
        assert.equal(forkPromptObserved.includes('ROOT_ONLY_TASK_B'), false, 'Fork prompt section must NOT see root post-fork task B');

        const liveWorkspace = await server.api('GET', '/workspace');
        const liveRev = liveWorkspace['rev'];
        assert.ok(typeof liveRev === 'number', 'Expected numeric workspace rev from ephemeral Gr8r server');
        const liveProjectCount = assertArray(liveWorkspace['projects'], 'workspace.projects').length;

        await submitAndWait(host, opened.root, 'RUN_CODEMODE_GR8R');
        const codemodeResults = findToolResults(await allConversationEntries(host, opened.root), 'codemode');
        assert.equal(codemodeResults.length, 1, 'Expected 1 codemode tool result');
        const cm = assertRecord(codemodeResults[0], 'codemode result');
        const cmText = messageText(cm);
        assert.notEqual(cm['isError'], true, `Codemode tools.gr8r failed: ${cmText}`);
        const expectedStatusLine = `connected, ${liveProjectCount} projects (rev ${liveRev}).`;
        assert.ok(cmText.includes(expectedStatusLine), `Codemode output missing live workspace status "${expectedStatusLine}": ${cmText}`);

        return 'fork asOf session/section isolated; codemode tools.gr8r({ action: "status" }) ok';
      } finally {
        await opened.close();
      }
    } finally {
      if (!keepTemp) {
        removeTempDir(dir);
      }
    }
  });
}

/** @returns {Promise<void>} */
async function main() {
  const cellNum = Number(process.env['COMPAT_CELL']);
  assert.ok(cellNum === 3 || cellNum === 4, `Expected COMPAT_CELL=3 or 4, got ${String(process.env['COMPAT_CELL'])}`);
  /** @type {CellId} */
  const cell = cellNum;
  const label = cell === 3 ? 'Official Durable 1.12.0' : 'Fitch Durable 1.12.0';
  const repoRoot = assertString(process.env['COMPAT_REPO_ROOT'], 'COMPAT_REPO_ROOT');
  const durableRoot = assertString(process.env['COMPAT_DURABLE_ROOT'], 'COMPAT_DURABLE_ROOT');
  const expectedAncestor = assertString(process.env['COMPAT_EXPECTED_ANCESTOR'], 'COMPAT_EXPECTED_ANCESTOR');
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
    /** @type {DurableHost | undefined} */
    let loadedHost;
    await runCheck(checks, `host provenance & package graph (${label})`, async () => {
      const loaded = await loadDurableHost(cell, durableRoot, expectedAncestor, repoRoot);
      loadedHost = loaded.host;
      graph = loaded.graph;
      return `${Object.keys(graph).length} packages verified under ${expectedAncestor}`;
    });
    assert.ok(loadedHost !== undefined, 'Durable host failed to load');
    server = await startEphemeralGr8rServer(repoRoot, { seedProject: { key: 'AA', name: 'Alpha' }, keepTemp });

    await checkCrudLifecycle(loadedHost, server, checks, keepTemp);
    await checkReadCrashRecovery(loadedHost, server, checks, keepTemp);
    await checkPostReceiptWriteCrashRecovery(loadedHost, server, checks, keepTemp);
    await checkVerifiedAutoMidFlightRecovery(loadedHost, server, checks, keepTemp);
    await checkLegacyFailClosedUncertainRecovery(loadedHost, server, checks, keepTemp);
    await checkForkAsOfIsolationAndCodemode(loadedHost, server, checks, keepTemp);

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
