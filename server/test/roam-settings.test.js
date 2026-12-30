import assert from 'node:assert/strict';
import { unwatchFile } from 'node:fs';
import files, { mkdir, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { errorCode, isOutcomeUnknown } from '../../cli/json.js';
import { Gr8rProxy, Gr8rSettingsKind, tokenChange } from '../../roam/settings.ts';
import { vaultedClient } from '../../roam/worker.ts';
import { stageRoamPlugin } from './roam-fixture.js';

const { BACKGROUND_CONTEXT: context, checkValue, PolicyValuesView, until, withTicks } = await import('@earendil-works/pi-roam/v1');
const { Machine, ThisDevice } = await import('@earendil-works/pi-roam/v1/environments');
const { FileVaultKind } = await import('@earendil-works/pi-roam/v1/secrets');
const { OneThing, ThingKinds, Things } = await import('@earendil-works/pi-roam/v1/server');
const { Secrets, withSecret } = await import('@earendil-works/pi-roam/v1/server/secrets');
const { builtInPlugin, ids, PolicySnapshots, TEST_MODEL_PROVIDER, owner, testHarness, testServer, within } = await import('@earendil-works/pi-roam/v1/testing');
const { fauxAssistantMessage, fauxText, fauxToolCall, withChordHost } = await import('@earendil-works/pi-roam/v1/worker');
const { HarnessPlugins } = await import('@earendil-works/pi-roam/v1/worker/harness');

/** @param {import('@earendil-works/pi-roam/v1/testing').TestServer} server */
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

/**
 * @param {import('node:test').TestContext} t
 * @param {import('@earendil-works/pi-roam/v1/testing').TestServer} server
 * @param {() => void | Promise<void>} beforeRead
 */
function beforeVaultKeyRead(t, server, beforeRead) {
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

/** @param {import('@earendil-works/pi-roam/v1/testing').TestServer} server */
function failVaultPruning(server) {
  // Fail pruning in the real vault without preventing settings from being written.
  const database = new DatabaseSync(join(server.dataDir, 'server', 'store.sqlite'));
  try {
    database.exec(`CREATE TRIGGER fail_vault_cleanup BEFORE DELETE ON "pi.secrets.encrypted-value-store:pi.secrets.encrypted-values"
      BEGIN SELECT RAISE(ABORT, 'private vault failure details'); END`);
  } finally {
    database.close();
  }
}

await test('committed Gr8r settings saves stay successful when vault cleanup fails', async t => {
  const { directory: plugin, close } = await stageRoamPlugin();
  t.after(close);
  const server = await testServer({ plugins: [plugin] }, context);
  t.after(() => server.close(context));
  const seed = await settingsSeed(server);
  const principal = await owner(server, context);
  const warnings = t.mock.method(console, 'warn', () => {});
  await server.host.root(
    async ctx => {
      const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
      assert.ok(edit);
      await edit.setToken({ token: 'first-cleanup-test-token', url: 'https://before.gr8r.test', expectedOrigin: 'https://before.gr8r.test' }, ctx);

      failVaultPruning(server);
      await edit.setToken({ token: 'new-cleanup-test-token', url: 'https://after.gr8r.test', expectedOrigin: 'https://after.gr8r.test' }, ctx);
      await until(edit.url, url => url === 'https://after.gr8r.test', within('rotated Gr8r URL saved', ctx));
      assert.equal(edit.tokenConfigured.value, true);
      await edit.configure({ url: 'http://worker.gr8r.test' }, ctx);
      await until(edit.url, url => url === 'http://worker.gr8r.test', within('Gr8r URL-only change saved', ctx));
      assert.equal(edit.tokenConfigured.value, false);
    },
    context,
    { principal },
  );
  const warning = warnings.mock.calls.map(call => call.arguments.join(' ')).join('\n');
  assert.equal(warning.match(/could not remove superseded vault tokens/gu)?.length, 2);
  assert.doesNotMatch(warning, /private vault failure details/u);
});

await test('clearing a Gr8r token detaches its binding even if vault cleanup fails', async t => {
  const { directory: plugin, close } = await stageRoamPlugin();
  t.after(close);
  const server = await testServer({ plugins: [plugin] }, context);
  t.after(() => server.close(context));
  const seed = await settingsSeed(server);
  const url = 'https://clear.gr8r.test';
  const warnings = t.mock.method(console, 'warn', () => {});
  await server.host.root(
    async ctx => {
      const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
      assert.ok(edit);
      await edit.setToken({ token: 'clear-cleanup-test-token', url, expectedOrigin: url }, ctx);
      await until(edit.tokenSaved, Boolean, within('Gr8r token saved before removal', ctx));
      failVaultPruning(server);
      await edit.clearToken(ctx);
      await until(edit.tokenSaved, saved => !saved, within('Gr8r token unbound despite vault cleanup failure', ctx));
      assert.equal(edit.tokenConfigured.value, false);
    },
    context,
    { principal: await owner(server, context) },
  );
  assert.match(warnings.mock.calls.map(call => call.arguments.join(' ')).join('\n'), /could not remove superseded vault tokens/u);
});

await test('Roam startup prunes superseded vault entries and keeps the selected Gr8r token', async t => {
  const { directory: plugin, close } = await stageRoamPlugin();
  t.after(close);
  let server = await testServer({ plugins: [plugin] }, context);
  t.after(() => server.close(context));
  const seed = await settingsSeed(server);
  const url = 'https://startup.gr8r.test';
  const token = 'selected-startup-test-token';
  await server.host.root(
    async ctx => {
      const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
      assert.ok(edit);
      await edit.setToken({ token, url, expectedOrigin: url }, ctx);
    },
    context,
    { principal: await owner(server, context) },
  );
  function vaultTokens() {
    const database = new DatabaseSync(join(server.dataDir, 'server', 'store.sqlite'), { readOnly: true });
    try {
      return database.prepare('SELECT token FROM "pi.secrets.encrypted-value-store:pi.secrets.encrypted-values" WHERE thing = ?').all(seed.thing);
    } finally {
      database.close();
    }
  }
  const selected = vaultTokens()[0]?.['token'];
  assert.ok(typeof selected === 'string');
  await server.host.root(async ctx => {
    const secrets = await ctx.get(Secrets, {});
    await secrets.put({ thing: seed.thing, value: new TextEncoder().encode('superseded-startup-test-token') }, ctx);
  }, context);
  assert.equal(vaultTokens().length, 2);

  server = await server.restart(context);
  await server.host.root(async ctx => {
    const read = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'read');
    assert.ok(read);
    await until(read.tokenConfigured, Boolean, within('selected Gr8r token ready on startup', ctx));
    const secrets = await ctx.get(Secrets, {});
    const usable = await withSecret(secrets, { thing: seed.thing, token: selected }, value => new TextDecoder().decode(value) === token, ctx);
    assert.ok(usable);
  }, context);
  assert.deepEqual(
    vaultTokens().map(row => row['token']),
    [selected],
  );
});

await test('an invalid fallback file does not block clearing a Gr8r URL and detaching its token', async t => {
  const { directory: plugin, close } = await stageRoamPlugin();
  t.after(close);
  t.mock.property(process, 'env', { ...process.env, GR8R_URL: '', GR8R_CONFIG: '', XDG_CONFIG_HOME: '' });
  const server = await testServer({ plugins: [plugin] }, context);
  t.after(() => server.close(context));
  const seed = await settingsSeed(server);
  const principal = await owner(server, context);
  const url = 'https://explicit.gr8r.test';
  const configDir = join(server.home, '.config', 'gr8r');
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, 'config.json'), '{', { mode: 0o600 });

  await server.host.root(
    async ctx => {
      const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
      assert.ok(edit);
      await edit.setToken({ url, token: 'explicit-vault-test-token', expectedOrigin: url }, ctx);
      await until(edit.tokenConfigured, Boolean, within('explicit Gr8r token saved', ctx));
      await assert.rejects(edit.setToken({ url: null, token: 'invalid-fallback-test-token', expectedOrigin: url }, ctx), /Could not read the Gr8r server URL/u);
      assert.equal(edit.url.value, url);
      assert.equal(edit.tokenConfigured.value, true);

      await edit.configure({ url: null }, ctx);
      await until(edit.url, value => value === null, within('explicit Gr8r URL cleared', ctx));
      assert.equal(edit.tokenConfigured.value, false);
      await edit.configure({ url }, ctx);
      await until(edit.url, value => value === url, within('explicit Gr8r URL restored', ctx));
      assert.equal(edit.tokenConfigured.value, false, 'restoring the old origin does not reactivate the detached token');
    },
    context,
    { principal },
  );
});

await test('a worker uses its own auth after the server fallback origin changes, even with a stale token indicator', async t => {
  const { directory: plugin, close } = await stageRoamPlugin();
  t.after(close);
  t.mock.property(process, 'env', { ...process.env, GR8R_URL: '', GR8R_TOKEN: '', GR8R_CONFIG: '', XDG_CONFIG_HOME: '' });
  const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
  t.after(() => server.close(context));
  const configDir = join(server.home, '.config', 'gr8r');
  const configFile = join(configDir, 'config.json');
  process.env['GR8R_CONFIG'] = configFile;
  const before = 'https://old-fallback.gr8r.test';
  const after = 'https://new-fallback.gr8r.test';
  await mkdir(configDir, { recursive: true });
  await writeFile(configFile, JSON.stringify({ url: before }), { mode: 0o600 });
  const device = await server.host.get(OneThing, { kind: ThisDevice.name }, context);
  const machine = await until(device.thing, id => id !== '', within('test device ready', context));
  device.release();
  const harness = await testHarness(
    server,
    { plugins: [plugin, builtInPlugin('environments')], location: { machine: ids.thing(machine, Machine), folder: ids.folder(server.home) } },
    context,
  );
  t.after(() => harness.close(context));
  const seed = await settingsSeed(server);
  const principal = await owner(server, context);
  await server.host.root(
    async ctx => {
      const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
      assert.ok(edit);
      await edit.setToken({ token: 'displaced-fallback-test-token', expectedOrigin: before }, ctx);
    },
    context,
    { principal },
  );
  await harness.held(seed.thing, held => held.granted.has('read'), within('fallback Gr8r settings held', context));
  await harness.host.root(async ctx => {
    const read = withTicks(await ctx.get(Gr8rSettingsKind.contract, { workspace: harness.session, thing: seed.thing }), 'read');
    assert.ok(read);
    await until(read.tokenConfigured, Boolean, within('fallback token active in the worker', ctx));
    // Keep the old indicator until after the call to test a delayed file notification.
    unwatchFile(configFile);
    await writeFile(configFile, JSON.stringify({ url: after, token: 'worker-fallback-file-test-token' }), { mode: 0o600 });
    assert.equal(read.tokenConfigured.value, true);
  }, context);

  /** @type {Array<{ url: string; token: string | null }>} */
  const calls = [];
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ input, /** @type {RequestInit} */ init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.protocol !== 'https:') {
      return originalFetch(input, init);
    }
    calls.push({ url: url.href, token: new Headers(init.headers).get('authorization') });
    return Response.json({ projects: [] });
  });
  harness.respond([fauxAssistantMessage([fauxToolCall('gr8r', { action: 'projects' })], { stopReason: 'toolUse' }), fauxAssistantMessage([fauxText('Done')])]);
  assert.equal((await harness.ask('List projects at the new fallback URL', within('Gr8r fallback tool call', context))).status, 'done');
  const result = harness.results()[0];
  assert.equal(result?.isError, false, result?.text);
  assert.deepEqual(calls, [{ url: `${after}/api/projects`, token: 'Bearer worker-fallback-file-test-token' }]);

  await server.host.root(
    async ctx => {
      const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
      assert.ok(edit);
      await assert.rejects(edit.setToken({ token: 'stale-fallback-test-token', expectedOrigin: before }, ctx), /Gr8r server changed/u);
      await until(edit.fallbackTokenOrigin, origin => origin === after, within('updated fallback origin', ctx));
      assert.equal(edit.tokenConfigured.value, false);
      assert.equal(edit.tokenSaved.value, true);

      const newOrigin = 'https://changed-during-save.gr8r.test';
      const restore = beforeVaultKeyRead(t, server, () => writeFile(configFile, JSON.stringify({ url: newOrigin }), { mode: 0o600 }));
      try {
        await assert.rejects(edit.setToken({ token: 'racing-token', expectedOrigin: after }, ctx), /Gr8r server changed/u);
      } finally {
        restore();
      }
      await until(edit.fallbackTokenOrigin, origin => origin === newOrigin, within('fallback origin refreshed after a refused commit', ctx));

      await writeFile(configFile, '["not-an-object"]', { mode: 0o600 });
      await assert.rejects(edit.setToken({ token: 'array-fallback-token', expectedOrigin: newOrigin }, ctx), /Could not read the Gr8r server URL/u);
      await until(edit.fallbackTokenOrigin, origin => origin === null, within('non-object fallback no longer shown', ctx));

      await writeFile(configFile, '{', { mode: 0o600 });
      await assert.rejects(edit.setToken({ token: 'invalid-fallback-token', expectedOrigin: newOrigin }, ctx), /Could not read the Gr8r server URL/u);
      await until(edit.fallbackTokenOrigin, origin => origin === null, within('unreadable fallback no longer shown', ctx));
      assert.equal(edit.tokenSaved.value, true);
      await edit.clearToken(ctx);
      await until(edit.tokenSaved, saved => !saved, within('inactive token removed', ctx));
    },
    context,
    { principal },
  );
});

await test('the vault follows a pi.json URL change before the native settings push reaches storage', async t => {
  const { directory: plugin, close } = await stageRoamPlugin();
  t.after(close);
  const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
  t.after(() => server.close(context));
  const harness = await testHarness(server, { plugins: [plugin] }, context);
  t.after(() => harness.close(context));
  const seed = await settingsSeed(server);
  const principal = await owner(server, context);
  const before = 'https://stored.gr8r.test';
  const after = 'https://policy.gr8r.test';
  t.mock.property(process, 'env', {
    ...process.env,
    GR8R_URL: before,
    GR8R_TOKEN: 'old-origin-worker-test-credential',
    GR8R_CONFIG: join(server.home, 'missing-worker-gr8r-config.json'),
  });
  const originalFetch = globalThis.fetch;
  /** @type {Array<{ url: string; token: string | null }>} */
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ input, /** @type {RequestInit} */ init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!url.hostname.endsWith('.gr8r.test')) {
      return originalFetch(input, init);
    }
    calls.push({ url: url.href, token: new Headers(init.headers).get('authorization') });
    if (url.pathname === '/api/config') {
      return Response.json({ token: 'new-origin-worker-test-credential' });
    }
    return Response.json({ projects: [] });
  });
  await server.host.root(
    async ctx => {
      const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
      assert.ok(edit);
      await edit.setToken({ token: 'displaced-policy-test-credential', url: before, expectedOrigin: before }, ctx);
    },
    context,
    { principal },
  );
  await harness.held(seed.thing, held => held.granted.has('read'), within('Gr8r policy test settings', context));

  // The real restore gate pauses native policy pushes while the new file is installed.
  const { restore } = await server.host.root(async ctx => (await ctx.get(Things, {})).beginRestore({ kind: Gr8rSettingsKind.name }, ctx), context);
  try {
    const kind = (await server.host.registry(ThingKinds, context)).value.get(Gr8rSettingsKind.name)?.value.policy;
    assert.ok(kind);
    const snapshots = await server.host.registry(PolicySnapshots, context);
    /** @param {string} url */
    const installPolicyUrl = async url => {
      await writeFile(join(server.dataDir, 'pi.json'), JSON.stringify({ kinds: { [Gr8rSettingsKind.name]: { value: { url } } } }), { mode: 0o600 });
      await until(snapshots, snapshot => snapshot?.compiled.of(kind)?.values.get('url')?.value === url, within('Gr8r URL policy installed', context));
    };

    await installPolicyUrl(`${before}?workspace=typo`);
    await server.host.root(
      async ctx => {
        const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
        assert.ok(edit);
        assert.equal(edit.url.value, before);
        assert.equal(edit.tokenConfigured.value, true);
      },
      context,
      { principal },
    );
    await harness.host.root(async ctx => {
      const proxy = await ctx.get(Gr8rProxy, { session: harness.session, thing: seed.thing });
      const { apiBase } = await proxy.endpoint({}, ctx);
      assert.equal(apiBase, `${before}/api`);
      await proxy.request({ apiBase, method: 'GET', path: '/projects' }, ctx);
    }, context);
    assert.deepEqual(calls.splice(0), [{ url: `${before}/api/projects`, token: 'Bearer displaced-policy-test-credential' }]);

    await installPolicyUrl(after);
    await harness.host.root(async ctx => {
      const proxy = await ctx.get(Gr8rProxy, { session: harness.session, thing: seed.thing });
      assert.deepEqual(await proxy.endpoint({}, ctx), { apiBase: null, url: after });
      await assert.rejects(proxy.request({ apiBase: `${before}/api`, method: 'GET', path: '/projects' }, ctx), /Gr8r server changed/u);
    }, context);
    assert.deepEqual(calls, [], 'do not dispatch with the displaced token');
    await server.host.root(
      async ctx => {
        const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
        assert.ok(edit);
        await until(edit.url, url => url === after, within('effective policy URL', ctx));
        assert.equal(edit.tokenConfigured.value, false, 'a token for the displaced origin is not active while the native push waits');
        await assert.rejects(edit.setToken({ token: 'stale-policy-test-credential', expectedOrigin: before }, ctx), /Gr8r server changed/u);
        await assert.rejects(edit.setToken({ token: 'wrong-target-test-token', url: before, expectedOrigin: after }, ctx), {
          code: 'invalid',
          message: /Gr8r server changed/u,
        });
        await assert.rejects(edit.setToken({ token: 'restore-test-token', url: before, expectedOrigin: before }, ctx), {
          code: 'unavailable',
          message: /restore is under way/u,
        });
      },
      context,
      { principal },
    );
    const staleClient = await vaultedClient(harness.session, seed.thing)(
      { url: before, env: { GR8R_URL: before, GR8R_TOKEN: 'old-origin-worker-test-credential' } },
      undefined,
      withChordHost(harness.host, context),
    );
    assert.equal(staleClient.apiBase, `${after}/api`);
    await staleClient.request('GET', '/projects');
    const workerCalls = [
      { url: `${after}/api/config`, token: null },
      { url: `${after}/api/projects`, token: 'Bearer new-origin-worker-test-credential' },
    ];
    assert.deepEqual(calls.splice(0), workerCalls);
    harness.respond([
      fauxAssistantMessage([fauxToolCall('gr8r', { action: 'projects' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxText('Done')]),
    ]);
    assert.equal((await harness.ask('List projects at the policy URL', within('Gr8r policy URL tool call', context))).status, 'done');
    assert.equal(harness.results()[0]?.isError, false);
    assert.deepEqual(calls.splice(0), workerCalls);
  } finally {
    await server.host.root(async ctx => (await ctx.get(Things, {})).endRestore({ restore }, ctx), context);
  }

  await server.host.root(
    async ctx => {
      const policy = await ctx.get(PolicyValuesView, {});
      await until(
        policy.values,
        value =>
          value?.entries.some(
            entry => entry.key === Gr8rSettingsKind.name && entry.fields.some(field => field.field === 'url' && field.state.kind === 'pushed'),
          ) === true,
        within('Gr8r URL policy pushed', ctx),
      );
      const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
      assert.ok(edit);
      await until(edit.tokenConfigured, configured => !configured, within('displaced token removed', ctx));
      await edit.setToken({ token: 'current-policy-test-credential', expectedOrigin: after }, ctx);
      await edit.configure({ url: `${after}/custom` }, ctx);
      await until(edit.url, url => url === `${after}/custom`, within('unlocked Gr8r URL changed', ctx));
    },
    context,
    { principal },
  );
  await harness.host.root(async ctx => {
    const proxy = await ctx.get(Gr8rProxy, { session: harness.session, thing: seed.thing });
    const { apiBase } = await proxy.endpoint({}, ctx);
    assert.equal(apiBase, `${after}/custom/api`);
    await proxy.request({ apiBase, method: 'GET', path: '/projects' }, ctx);
  }, context);
  assert.deepEqual(calls, [{ url: `${after}/custom/api/projects`, token: 'Bearer current-policy-test-credential' }]);
});

await test('policy leaves invalid Gr8r fields out, pushes valid siblings, and trims agent names', async t => {
  const { directory: plugin, close } = await stageRoamPlugin();
  t.after(close);
  const server = await testServer({ plugins: [plugin] }, context);
  t.after(() => server.close(context));
  const seed = await settingsSeed(server);
  const url = 'https://stored-gr8r.gr8r.test';
  await server.host.root(
    async ctx => {
      const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
      assert.ok(edit);
      const policy = await ctx.get(PolicyValuesView, {});
      await edit.configure({ url, agent: 'saved agent' }, ctx);
      await writeFile(
        join(server.dataDir, 'pi.json'),
        JSON.stringify({ kinds: { [Gr8rSettingsKind.name]: { value: { url: `${url}?typo`, agent: '   ', timeoutMs: 2345 } } } }),
        { mode: 0o600 },
      );
      const report = await until(
        policy.values,
        value =>
          value?.entries.some(
            entry =>
              entry.key === Gr8rSettingsKind.name &&
              entry.fields.length === 3 &&
              entry.fields.every(field => field.state.kind === 'leftOut' || field.state.kind === 'pushed' || field.state.kind === 'failed'),
          ) === true,
        within('invalid Gr8r policy fields reported', ctx),
      );
      const fields = report?.entries.find(entry => entry.key === Gr8rSettingsKind.name)?.fields ?? [];
      assert.deepEqual(Object.fromEntries(fields.map(field => [field.field, field.state.kind])), {
        url: 'leftOut',
        agent: 'leftOut',
        timeoutMs: 'pushed',
      });
      assert.equal(edit.url.value, url);
      assert.equal(edit.agent.value, 'saved agent');
      assert.equal(edit.timeoutMs.value, 2345);

      await writeFile(join(server.dataDir, 'pi.json'), JSON.stringify({ kinds: { [Gr8rSettingsKind.name]: { value: { agent: '  policy agent  ' } } } }), {
        mode: 0o600,
      });
      await until(
        policy.values,
        value =>
          value?.entries.some(
            entry =>
              entry.key === Gr8rSettingsKind.name &&
              entry.fields.some(field => field.field === 'agent' && field.state.kind === 'pushed' && field.effective === 'policy agent'),
          ) === true,
        within('trimmed Gr8r agent pushed', ctx),
      );
      assert.equal(edit.agent.value, 'policy agent');
    },
    context,
    { principal: await owner(server, context) },
  );
});

await test('vaulted Gr8r settings enforce HTTPS, bind credentials to the origin, and never return them to a worker', async t => {
  const { directory: plugin, close } = await stageRoamPlugin();
  t.after(close);
  const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
  t.after(() => server.close(context));
  const harness = await testHarness(server, { plugins: [plugin] }, context);
  t.after(() => harness.close(context));
  const session = harness.session;
  const seed = await settingsSeed(server);
  const principal = await owner(server, context);
  const token = 'roam-vault-test-credential';
  const originalFetch = globalThis.fetch;
  let failAfterDispatch = false;
  /** @type {Array<{ url: string; token: string | null; agent: string | null; viaProxy: boolean }>} */
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (/** @type {string | URL | Request} */ input, /** @type {RequestInit} */ init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!url.hostname.endsWith('.gr8r.test')) {
      return originalFetch(input, init);
    }
    const headers = new Headers(init.headers);
    const authorization = headers.get('authorization');
    assert.equal(init.redirect, 'error');
    calls.push({ url: url.href, token: authorization, agent: headers.get('x-gr8r-agent'), viaProxy: input instanceof URL });
    if (failAfterDispatch) {
      throw new Error('Gr8r connection lost during the request');
    }
    if (decodeURIComponent(url.pathname).endsWith('/config')) {
      return Response.json({ token: 'bootstrap-secret', idempotencyKeys: true, idempotencyReplayOnly: true });
    }
    if (url.pathname.endsWith('/echo')) {
      return Response.json({ error: `bad auth: ${authorization ?? ''}` }, { status: 403 });
    }
    if (url.pathname.endsWith('/oversized')) {
      return new Response('x', { status: 200, headers: { 'content-length': String(17 * 1024 * 1024), 'content-type': 'application/json' } });
    }
    return Response.json({ rev: 1, projects: [], tasks: [], docs: [] });
  });

  await server.host.root(
    async ctx => {
      const ref = await ctx.get(Gr8rSettingsKind.contract, seed);
      const edit = withTicks(ref, 'edit');
      assert.ok(edit);
      assert.equal(ref.name.value, 'Gr8r Studio');
      assert.equal(edit.enabled.value, true);
      assert.equal(edit.tokenConfigured.value, false);
      assert.equal(edit.url.value, null);
      assert.match(checkValue(tokenChange, { token }) ?? '', /expectedOrigin/u);
      await edit.configure({ url: 'http://first.gr8r.test' }, ctx);
      await assert.rejects(edit.setToken({ token, expectedOrigin: 'http://first.gr8r.test' }, ctx), /requires an HTTPS Gr8r server URL/u);
      assert.equal(edit.tokenConfigured.value, false);
      await assert.rejects(
        edit.setToken({ token, url: 'http://first.gr8r.test/another-path', expectedOrigin: 'http://first.gr8r.test' }, ctx),
        /requires an HTTPS Gr8r server URL/u,
      );
      assert.equal(edit.url.value, 'http://first.gr8r.test', 'a failed token save leaves the URL unchanged');
      await edit.setToken({ token, url: 'https://first.gr8r.test', expectedOrigin: 'https://first.gr8r.test', agent: 'roam admin', timeoutMs: 1_500 }, ctx);
      await until(edit.tokenConfigured, Boolean, within('vault token configured', ctx));
      assert.equal(edit.url.value, 'https://first.gr8r.test', 'URL and token become visible together');
      await assert.rejects(edit.setToken({ token: 'stale-tab-token', expectedOrigin: 'https://other.gr8r.test' }, ctx), /Gr8r server changed/u);
      await assert.rejects(
        edit.setToken({ token: 'http-token-must-not-save', url: 'http://localhost:3000', expectedOrigin: 'http://localhost:3000' }, ctx),
        /requires an HTTPS Gr8r server URL/u,
      );
      assert.equal(edit.url.value, 'https://first.gr8r.test');
      await edit.configure({ url: 'https://first.gr8r.test/workspace' }, ctx);
      assert.equal(edit.tokenConfigured.value, true, 'the same origin retains its token');
      await assert.rejects(ctx.get(Gr8rProxy, { session, thing: seed.thing }), /Only the session worker/u);
    },
    context,
    { principal },
  );

  await harness.held(seed.thing, held => held.granted.has('read'), within('Gr8r settings are held by the worker', context));
  await harness.host.root(async ctx => {
    const held = await ctx.get(Gr8rSettingsKind.contract, { workspace: session, thing: seed.thing });
    assert.equal(withTicks(held, 'edit'), undefined);
    assert.equal(withTicks(held, 'readTokenDestination'), undefined);
    assert.equal(withTicks(held, 'read')?.tokenConfigured.value, true);
    assert.deepEqual(
      [...held.granted].filter(name => /token|secret/i.test(name)),
      ['tokenConfigured'],
    );
    const proxy = await ctx.get(Gr8rProxy, { session, thing: seed.thing });
    const { apiBase } = await proxy.endpoint({}, ctx);
    assert.equal(apiBase, 'https://first.gr8r.test/workspace/api');
    for (const path of ['/config', '//config', '/%63onfig']) {
      const config = await proxy.request({ apiBase, method: 'GET', path }, ctx);
      assert.deepEqual(JSON.parse(config.text), { idempotencyKeys: true, idempotencyReplayOnly: true });
    }
    for (const badPath of ['/%2fconfig', '/tasks/a%2Fb', '/tasks/a%5Cb', '/tasks/a\\b', '/%2e%2e/secret']) {
      await assert.rejects(proxy.request({ apiBase, method: 'GET', path: badPath }, ctx), /Invalid Gr8r API path/u);
    }
    await assert.rejects(proxy.request({ apiBase, method: 'GET', path: '/oversized' }, ctx), /exceeded the maximum allowed size/u);
    const unauthorized = await proxy.request({ apiBase, method: 'GET', path: '/echo' }, ctx);
    assert.equal(unauthorized.status, 403);
    assert.doesNotMatch(unauthorized.text, /roam-vault-test-credential/u);
    await assert.rejects(proxy.request({ apiBase: 'https://other.gr8r.test/api', method: 'GET', path: '/projects' }, ctx), /server URL changed/u);
  }, context);
  harness.respond([fauxAssistantMessage([fauxToolCall('gr8r', { action: 'projects' })], { stopReason: 'toolUse' }), fauxAssistantMessage([fauxText('Done')])]);
  assert.equal((await harness.ask('List projects', within('Gr8r tool request', context))).status, 'done');
  assert.equal(harness.results()[0]?.isError, false);
  assert.deepEqual(calls.at(-1), {
    url: 'https://first.gr8r.test/workspace/api/projects',
    token: `Bearer ${token}`,
    agent: 'roam%20admin',
    viaProxy: true,
  });
  const client = await vaultedClient(session, seed.thing)({ env: {} }, undefined, withChordHost(harness.host, context));
  const beforeWrite = calls.length;
  for (const [code, message] of /** @type {const} */ ([
    ['ENOENT', /Gr8r API token is unavailable/u],
    ['EIO', /Could not read the Gr8r API token/u],
  ])) {
    const restore = beforeVaultKeyRead(t, server, () => {
      throw Object.assign(new Error('test private vault diagnostic'), { code });
    });
    try {
      await assert.rejects(client.request('POST', '/tasks', {}), error => {
        assert.equal(errorCode(error), 'invalid');
        assert.match(String(error), message);
        assert.doesNotMatch(String(error), /private vault diagnostic/u);
        return !isOutcomeUnknown(error);
      });
    } finally {
      restore();
    }
    assert.equal(calls.length, beforeWrite);
  }
  failAfterDispatch = true;
  await assert.rejects(client.request('POST', '/tasks', {}), isOutcomeUnknown);
  failAfterDispatch = false;
  assert.equal(calls.length, beforeWrite + 1);

  const readingVault = Promise.withResolvers();
  const resumeRead = Promise.withResolvers();
  const restoreRead = beforeVaultKeyRead(t, server, () => {
    readingVault.resolve(undefined);
    return resumeRead.promise;
  });
  const dispatched = calls.length;
  const write = client.request('POST', '/tasks', {}).then(
    () => ({ kind: /** @type {const} */ ('sent') }),
    (/** @type {unknown} */ error) => ({ kind: /** @type {const} */ ('refused'), error }),
  );
  try {
    await Promise.race([readingVault.promise, write.then(() => assert.fail('the request settled before reading the vault'))]);
    await server.host.root(
      async ctx => {
        const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
        assert.ok(edit);
        await edit.configure({ enabled: false }, ctx);
      },
      context,
      { principal },
    );
  } finally {
    resumeRead.resolve(undefined);
    restoreRead();
  }
  const refusal = await write;
  assert.equal(refusal.kind, 'refused');
  assert.match(String(refusal.error), /Gr8r tool is no longer enabled/u);
  assert.equal(isOutcomeUnknown(refusal.error), false);
  assert.equal(calls.length, dispatched);

  const previous = { GR8R_TOKEN: process.env['GR8R_TOKEN'], GR8R_URL: process.env['GR8R_URL'] };
  process.env['GR8R_TOKEN'] = 'worker-fallback-token';
  process.env['GR8R_URL'] = 'http://third.gr8r.test';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
  await server.host.root(
    async ctx => {
      const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
      assert.ok(edit);
      await edit.configure({ enabled: true }, ctx);
      await edit.setToken({ token: 'second-vault-test-credential', url: 'https://other.gr8r.test', expectedOrigin: 'https://other.gr8r.test' }, ctx);
      await until(edit.url, url => url === 'https://other.gr8r.test', within('combined URL and token save', ctx));
      assert.equal(edit.tokenConfigured.value, true, 'the new server is never activated without its replacement token');
      await assert.rejects(edit.setToken({ token, expectedOrigin: 'https://first.gr8r.test' }, ctx), /Gr8r server changed/u);
    },
    context,
    { principal },
  );
  await harness.host.root(async ctx => {
    const proxy = await ctx.get(Gr8rProxy, { session, thing: seed.thing });
    const { apiBase } = await proxy.endpoint({}, ctx);
    assert.ok(apiBase !== null);
    await proxy.request({ apiBase, method: 'GET', path: '/projects' }, ctx);
    assert.equal(calls.at(-1)?.token, 'Bearer second-vault-test-credential');
  }, context);
  await server.host.root(
    async ctx => {
      const edit = withTicks(await ctx.get(Gr8rSettingsKind.contract, seed), 'edit');
      assert.ok(edit);
      await edit.configure({ url: 'http://third.gr8r.test' }, ctx);
      await until(edit.tokenConfigured, configured => !configured, within('token cleared after host change', ctx));
      assert.equal(edit.url.value, 'http://third.gr8r.test', 'HTTP and cleared vault state are committed together');
    },
    context,
    { principal },
  );
  harness.respond([fauxAssistantMessage([fauxToolCall('gr8r', { action: 'projects' })], { stopReason: 'toolUse' }), fauxAssistantMessage([fauxText('Done')])]);
  assert.equal((await harness.ask('List projects on the new server', within('Gr8r fallback', context))).status, 'done');
  assert.equal(harness.results()[0]?.isError, false);
  assert.deepEqual(calls.at(-1), {
    url: 'http://third.gr8r.test/api/projects',
    token: 'Bearer worker-fallback-token',
    agent: 'roam%20admin',
    viaProxy: false,
  });
  const name = 'fitchmultz.gr8r';
  const plugins = await harness.host.registry(HarnessPlugins, context);
  assert.equal(
    plugins.value.get(name)?.value.tools?.some(tool => tool.name === 'gr8r'),
    true,
  );
  await writeFile(join(server.dataDir, 'pi.json'), JSON.stringify({ kinds: { [Gr8rSettingsKind.name]: { value: { enabled: false }, lock: true } } }), {
    mode: 0o600,
  });
  await until(
    await server.host.registry(PolicySnapshots, context),
    value => value?.locked.has(Gr8rSettingsKind.name) === true,
    within('Gr8r settings policy locked', context),
  );
  await until(plugins, value => !value.has(name), within('Gr8r tool removed from the harness', context));
  await server.host.root(
    async ctx => {
      const ref = await ctx.get(Gr8rSettingsKind.contract, seed);
      assert.equal(withTicks(ref, 'edit'), undefined);
      assert.equal(withTicks(ref, 'read')?.enabled.value, false);
    },
    context,
    { principal },
  );
});
