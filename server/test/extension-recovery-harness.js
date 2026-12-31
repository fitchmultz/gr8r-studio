import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Gr8rClient } from '../../cli/client.js';
import { runCli } from '../../cli/gr8r.js';
import { startServer } from '../server.js';
import { startWorkspace } from './extension-harness.js';

/** @typedef {{ type: string; id: string; customType?: string; data?: unknown; message?: { role: string; content?: unknown; toolName?: string; toolCallId?: string } }} BranchEntry */
/** @import { RecoveryBus } from './extension-harness.js' */

/**
 * @param {string[]} args
 * @returns {Promise<string>}
 */
export async function runCliOutput(args) {
  /** @type {string[]} */
  const lines = [];
  assert.equal(
    await runCli(args, {
      stdout: line => {
        lines.push(line.toString());
      },
    }),
    0,
  );
  return lines.join('\n');
}

/** @param {import('node:test').TestContext} t */
export async function recoverySession(t) {
  let sequence = 0;
  /** @type {BranchEntry[]} */
  const branch = [{ type: 'message', id: 'root', message: { role: 'user', content: 'Start' } }];
  /**
   * @param {string} customType
   * @param {unknown} data
   */
  const appendEntry = (customType, data) => {
    branch.push({ type: 'custom', id: `custom-${++sequence}`, customType, data });
  };
  const { api, client, ctx: baseCtx, invoke, emit, events, server } = await startWorkspace(t, { appendEntry });
  const sessionManager = Object.assign(baseCtx.sessionManager, {
    getBranch: () => /** @type {unknown} */ (branch.slice()),
    getLeafId: () => branch.at(-1)?.id,
  });
  const ctx = { sessionManager };
  /** @param {string} name */
  const lifecycle = name => emit(name, { type: name }, ctx);
  await lifecycle('session_start');
  await api('POST', '/projects', { key: 'AA', name: 'Recovery' });
  /**
   * @param {string} title
   * @param {Record<string, unknown>} [fields]
   */
  const create = (title, fields) => api('POST', '/tasks', { project: 'AA', title, ...fields });
  /**
   * @param {Record<string, unknown>} [overrides]
   * @param {RecoveryBus} [bus]
   */
  const evidence = (overrides = {}, bus = events) => {
    /** @type {string[]} */
    const sections = [];
    const last = branch.at(-1);
    assert.ok(last);
    bus.emit(
      'pi-posthorse:recovery-evidence',
      Object.freeze({
        version: 1,
        sessionId: sessionManager.getSessionId(),
        branchLeafId: last.id,
        chainStartId: null,
        cwd: process.cwd(),
        maxChars: 800,
        ...overrides,
        addSection: (/** @type {string} */ section) => {
          sections.push(section);
        },
      }),
    );
    assert.ok(sections.length <= 1);
    return sections.join('');
  };
  /**
   * @param {RegExp} pattern
   * @param {Record<string, unknown>} [options]
   * @param {RecoveryBus} [bus]
   */
  const expect = (pattern, options, bus) => t.waitFor(() => assert.match(evidence(options, bus), pattern));
  // Like Pi, dispatch tool_result before appending the final top-level message.
  /**
   * @param {string} toolName
   * @param {Record<string, unknown>} input
   * @param {Record<string, unknown>} result
   * @param {boolean} nested
   */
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
  /**
   * @param {Record<string, unknown>} input
   * @param {boolean} [nested]
   */
  const direct = async (input, nested = false) => {
    const result = await invoke(input);
    await record('gr8r', input, result, nested);
    return result;
  };
  /**
   * @param {string} command
   * @param {string} output
   * @param {Record<string, unknown>} [options]
   * @param {boolean} [nested]
   */
  const bash = (command, output, options = {}, nested = false) =>
    record('bash', { command }, { content: [{ type: 'text', text: output }], ...options }, nested);
  /**
   * @param {string[]} args
   * @param {boolean} [nested]
   */
  const cli = async (args, nested = false) => {
    const output = await runCliOutput(args);
    const command = `gr8r ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}`;
    return bash(command, output, nested ? { content: [], structuredContent: { output, truncated: false, exit_code: 0 } } : {}, nested);
  };
  return { api, client, ctx, create, lifecycle, evidence, expect, direct, bash, cli, branch, emit, record, server };
}

/** @param {import('node:test').TestContext} t */
export async function betaWorkspace(t) {
  const betaDir = await mkdtemp(join(tmpdir(), 'gr8r-ext-beta-'));
  const betaSrv = await startServer({ dataFile: join(betaDir, 'state.sqlite'), distDir: betaDir, token: 'beta-token' });
  t.after(async () => {
    await betaSrv.close();
    await rm(betaDir, { recursive: true, force: true });
  });
  const betaUrl = `http://127.0.0.1:${String(betaSrv.port)}`;
  const betaClient = new Gr8rClient({ url: betaUrl, token: 'beta-token', env: { GR8R_CONFIG: '/dev/null' } });
  t.after(() => betaClient.destroy());
  await betaClient.request('POST', '/projects', { key: 'AA', name: 'Beta' });
  await betaClient.request('POST', '/tasks', { project: 'AA', title: 'Beta same-key task' });
  return betaUrl;
}
