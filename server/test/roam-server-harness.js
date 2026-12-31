import assert from 'node:assert/strict';
import files, { mkdir, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { Gr8rProxy, Gr8rSettingsKind } from '../../roam/settings.ts';
import { EMPTY_GR8R_ENV, stageRoamPlugin } from './roam-fixture.js';

/** @import { JsonObject } from '@earendil-works/pi-roam/v1' */
/** @import { TestHarness, TestHarnessOptions, TestServer } from '@earendil-works/pi-roam/v1/testing' */
/** @import { TestContext } from 'node:test' */
/** @typedef {Parameters<Parameters<TestServer['host']['root']>[0]>[0]} HostContext */

const { BACKGROUND_CONTEXT, until, withTicks } = await import('@earendil-works/pi-roam/v1');
const { FileVaultKind } = await import('@earendil-works/pi-roam/v1/secrets');
const { OneThing, Things } = await import('@earendil-works/pi-roam/v1/server');
const { owner, TEST_MODEL_PROVIDER, testHarness, testServer, within } = await import('@earendil-works/pi-roam/v1/testing');
const { fauxAssistantMessage, fauxText, fauxToolCall } = await import('@earendil-works/pi-roam/v1/worker');

export const context = BACKGROUND_CONTEXT;

/** @param {TestServer} server */
async function settingsSeed(server) {
  return server.host.root(async ctx => {
    const vault = await ctx.get(OneThing, { kind: FileVaultKind.name });
    await until(vault.thing, id => id !== '', within('file vault ready', ctx));
    const workspace = await (await ctx.get(Things, {})).pi({}, ctx);
    const seed = await ctx.get(OneThing, { kind: Gr8rSettingsKind.name });
    const thing = await until(seed.thing, value => value !== '', within('Gr8r Studio settings seed', ctx));
    assert.ok(thing !== '');
    return { workspace, thing };
  }, context);
}

/** @param {HostContext} ctx @param {Awaited<ReturnType<typeof settingsSeed>>} seed */
async function getEditor(ctx, seed) {
  const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
  if (edit === undefined) {
    assert.fail('Expected edit tick on Gr8r settings');
  }
  return edit;
}

/** @param {HostContext} ctx @param {TestHarness['session']} session @param {Awaited<ReturnType<typeof settingsSeed>>['thing']} thing */
function getProxy(ctx, session, thing) {
  return ctx.get(Gr8rProxy, { session, thing });
}

/** @param {TestContext} t @param {{ withModelProvider?: boolean }} [options] */
export async function startRoamServer(t, options = {}) {
  const { directory: plugin, close } = await stageRoamPlugin();
  const cleanup = new AsyncDisposableStack();
  cleanup.defer(close);
  t.after(() => cleanup.disposeAsync());
  t.mock.property(process, 'env', { ...process.env, ...EMPTY_GR8R_ENV });
  const plugins = options.withModelProvider === true ? [plugin, TEST_MODEL_PROVIDER] : [plugin];
  let active = await testServer({ plugins }, context);
  cleanup.defer(() => active.close(context));
  const seed = await settingsSeed(active);
  const principal = await owner(active, context);
  return {
    get server() {
      return active;
    },
    seed,
    principal,
    /** @param {(edit: Awaited<ReturnType<typeof getEditor>>, ctx: HostContext) => Promise<unknown>} run */
    edit: run => active.host.root(async ctx => run(await getEditor(ctx, seed), ctx), context, { principal }),
    restart: async () => {
      active = await active.restart(context);
      return active;
    },
    /** @param {Omit<TestHarnessOptions, 'plugins'> & { plugins?: TestHarnessOptions['plugins'] }} [harnessOptions] */
    openHarness: async (harnessOptions = {}) => {
      const harness = await testHarness(active, { ...harnessOptions, plugins: [plugin, ...(harnessOptions.plugins ?? [])] }, context);
      cleanup.defer(() => harness.close(context));
      return harness;
    },
    /**
     * @param {TestHarness} harness
     * @param {(proxy: Awaited<ReturnType<typeof getProxy>>, ctx: HostContext) => Promise<unknown>} run
     */
    withProxy: (harness, run) => harness.host.root(async ctx => run(await getProxy(ctx, harness.session, seed.thing), ctx), context),
  };
}

/** @param {TestHarness} harness */
export async function askListProjects(harness) {
  harness.respond([fauxAssistantMessage([fauxToolCall('gr8r', { action: 'projects' })], { stopReason: 'toolUse' }), fauxAssistantMessage([fauxText('Done')])]);
  assert.equal((await harness.ask('List Gr8r projects', within('Gr8r tool call', context))).status, 'done');
  const result = harness.results()[0];
  assert.equal(result?.isError, false, result?.text);
}

/** @param {TestContext} t @param {TestServer} server @param {() => void | Promise<void>} beforeRead */
export function beforeVaultKeyRead(t, server, beforeRead) {
  const keyDirectory = join(dirname(server.dataDir), `.${basename(server.dataDir)}.secrets-key-`);
  const open = files.open;
  const spy = t.mock.method(files, 'open', async (/** @type {Parameters<typeof open>} */ ...args) => {
    const [path] = args;
    if (typeof path === 'string' && path.startsWith(keyDirectory) && path.endsWith('/key')) {
      await beforeRead();
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  return () => {
    spy.mock.restore();
    syncBuiltinESMExports();
  };
}

/** @param {TestContext} t @param {(url: URL, headers: Headers) => Response | Promise<Response>} [respond] */
export function mockGr8rFetch(t, respond = () => Response.json({ rev: 1, projects: [], tasks: [], docs: [] })) {
  /** @type {Array<{ url: string; token: string | null; agent: string | null; viaProxy: boolean }>} */
  const calls = [];
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ input, /** @type {RequestInit | undefined} */ init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!url.hostname.endsWith('.gr8r.test')) {
      return originalFetch(input, init);
    }
    const headers = new Headers(init?.headers);
    assert.equal(init?.redirect, 'error');
    calls.push({ url: url.href, token: headers.get('authorization'), agent: headers.get('x-gr8r-agent'), viaProxy: input instanceof URL });
    return respond(url, headers);
  });
  return calls;
}

/** @param {TestServer} server @param {JsonObject} value @param {{ lock?: boolean }} [extra] */
export async function writePolicyFile(server, value, extra = {}) {
  await writeFile(join(server.dataDir, 'pi.json'), JSON.stringify({ kinds: { [Gr8rSettingsKind.name]: { value, ...extra } } }), { mode: 0o600 });
}

/** @param {string} file @param {string | JsonObject} content */
export async function writeFallbackConfig(file, content) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content), { mode: 0o600 });
}
