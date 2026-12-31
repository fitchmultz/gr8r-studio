import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asRecord } from '../../cli/json.js';
import { FetchGr8rClient, GR8R_SECTION_KEY, createGr8rDurableExtension } from '../../extensions/durable/index.js';
import { startServer } from '../server.js';

/** @import { TestContext } from 'node:test' */
/** @import { Conversation, Extension, Harness as DurableHarness, JsonObject } from '@earendil-works/pi-durable' */
/** @import { ExecutionEnv } from '@earendil-works/pi-durable/env' */
/** @typedef {Awaited<ReturnType<typeof workspace>>} Workspace */

const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } = await import('@earendil-works/pi-ai');
const { Harness, createRegistry } = await import('@earendil-works/pi-durable');
const { openNodeSqliteStorage } = await import('@earendil-works/pi-durable/storage/sqlite/node');

export const context = BACKGROUND_CONTEXT;

/** @param {Parameters<typeof fetch>[0]} input */
export function inputUrl(input) {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

/** @param {AbortSignal | null | undefined} signal */
export async function untilClose(signal) {
  assert.ok(signal);
  if (!signal.aborted) {
    await once(signal, 'abort');
  }
}

/** @param {Conversation} conversation */
export async function lastToolResult(conversation) {
  const { messages } = await conversation.context(context);
  const result = messages.findLast(message => message.role === 'toolResult');
  assert.ok(result);
  assert.equal(result.toolName, 'gr8r');
  const text = result.content.map(part => (part.type === 'text' ? part.text : '')).join('\n');
  return { text, content: result.content, isError: result.isError, details: asRecord(result.details) };
}

/** @param {DurableHarness} harness @param {Conversation} conversation */
export async function prompt(harness, conversation) {
  const agent = await conversation.agent(context);
  const section = agent.sections.find(item => item.key === GR8R_SECTION_KEY);
  assert.ok(section);
  const rendered = await section.render({ read: harness, conversationId: conversation.id, agent, shown: {}, env: undefined }, context);
  assert.ok(rendered !== undefined);
  return rendered;
}

/** @param {string} directory */
function harnessControls(directory) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  /** @type {DurableHarness | undefined} */
  let current;
  /** @type {unknown[]} */
  const reports = [];

  /** @param {Extension} extension @param {ExecutionEnv} [env] */
  async function open(extension, env) {
    await current?.close(context);
    const registry = createRegistry();
    registry.install(extension);
    const storage = await openNodeSqliteStorage(join(directory, 'session.sqlite'));
    const harness = await Harness.open(
      storage,
      { models, registry, ...(env ? { env: () => env } : {}), onReport: report => reports.push(report.error) },
      context,
    );
    current = harness;
    const root = await harness.root(context, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
    harness.resume();
    return { harness, root };
  }

  /** @param {Conversation} conversation @param {JsonObject} args */
  async function submit(conversation, args) {
    const toolCall = fauxToolCall('gr8r', args);
    faux.setResponses([fauxAssistantMessage([toolCall], { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
    return conversation.submit({ type: 'input', content: 'Run Gr8r' }, context);
  }

  /** @param {Conversation} conversation @param {JsonObject} args */
  async function call(conversation, args) {
    const submission = await submit(conversation, args);
    assert.equal((await submission.wait(context)).status, 'done');
    const result = await lastToolResult(conversation);
    assert.equal(result.isError, false, result.text);
    return result;
  }

  return {
    open,
    submit,
    call,
    close: async () => {
      await current?.close(context);
    },
    assertClean: () => {
      assert.deepEqual(reports, []);
    },
  };
}

/** @param {TestContext} t */
export async function createHarness(t) {
  const directory = await mkdtemp(join(tmpdir(), 'gr8r-durable-'));
  const { open, submit, call, close, assertClean } = harnessControls(directory);
  t.after(async () => {
    await close();
    await rm(directory, { recursive: true, force: true });
    assertClean();
  });
  return { open, submit, call, directory };
}

/** @param {TestContext} t @param {string} [project] */
export async function workspace(t, project = 'AA') {
  const directory = await mkdtemp(join(tmpdir(), 'gr8r-durable-'));
  const { open: openWith, submit, call, close, assertClean } = harnessControls(directory);
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  cleanup.defer(assertClean);
  cleanup.defer(() => rm(directory, { recursive: true, force: true }));
  const token = 'durable-local-test';
  const server = await startServer({ dataFile: join(directory, 'state.sqlite'), distDir: directory, token, trustBootstrap: 'none' });
  cleanup.defer(() => server.close());
  cleanup.defer(close);
  /** @type {{ url: string; token: string; env: Record<string, string | undefined> }} */
  const options = { url: `http://127.0.0.1:${server.port}`, token, env: {} };
  const client = new FetchGr8rClient(options);
  /** @param {Extension} [extension] @param {ExecutionEnv} [env] */
  const open = (extension = createGr8rDurableExtension(options), env) => openWith(extension, env);
  await client.request('POST', '/projects', { key: project, name: `Project ${project}` });
  return { options, client, open, submit, call, directory };
}
