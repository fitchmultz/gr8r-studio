import assert from 'node:assert/strict';
import { unwatchFile } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Gr8rSettingsKind } from '../../roam/settings.ts';
import { askListProjects, beforeVaultKeyRead, context, mockGr8rFetch, startRoamServer, writeFallbackConfig } from './roam-server-harness.js';

const { until, withTicks } = await import('@earendil-works/pi-roam/v1');
const { Machine, ThisDevice } = await import('@earendil-works/pi-roam/v1/environments');
const { OneThing } = await import('@earendil-works/pi-roam/v1/server');
const { builtInPlugin, ids, within } = await import('@earendil-works/pi-roam/v1/testing');

await test('an invalid fallback file does not block clearing a Gr8r URL and detaching its token', async t => {
  const roam = await startRoamServer(t);
  const url = 'https://explicit.gr8r.test';
  await writeFallbackConfig(join(roam.server.home, '.config', 'gr8r', 'config.json'), '{');

  await roam.edit(async (edit, ctx) => {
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
  });
});

await test('a worker uses its own auth after the fallback origin changes and commit-time races are rejected', async t => {
  const roam = await startRoamServer(t, { withModelProvider: true });
  const configFile = join(roam.server.home, '.config', 'gr8r', 'config.json');
  process.env['GR8R_CONFIG'] = configFile;
  const before = 'https://old-fallback.gr8r.test';
  const after = 'https://new-fallback.gr8r.test';
  await writeFallbackConfig(configFile, { url: before });

  const device = await roam.server.host.get(OneThing, { kind: ThisDevice.name }, context);
  const machine = await until(device.thing, id => id !== '', within('test device ready', context));
  device.release();
  const harness = await roam.openHarness({
    plugins: [builtInPlugin('environments')],
    location: { machine: ids.thing(machine, Machine), folder: ids.folder(roam.server.home) },
  });

  await roam.edit((edit, ctx) => edit.setToken({ token: 'displaced-fallback-test-token', expectedOrigin: before }, ctx));
  await harness.held(roam.seed.thing, held => held.granted.has('read'), within('fallback Gr8r settings held', context));
  await harness.host.root(async ctx => {
    const read = withTicks(await ctx.get(Gr8rSettingsKind.contract, { workspace: harness.session, thing: roam.seed.thing }), 'read');
    assert.ok(read);
    await until(read.tokenConfigured, Boolean, within('fallback token active in the worker', ctx));
    // Keep the old indicator until after the call to test a delayed file notification.
    unwatchFile(configFile);
    await writeFallbackConfig(configFile, { url: after, token: 'worker-fallback-file-test-token' });
    assert.equal(read.tokenConfigured.value, true);
  }, context);

  const calls = mockGr8rFetch(t);
  await askListProjects(harness);
  assert.deepEqual(
    calls.map(({ url, token, viaProxy }) => ({ url, token, viaProxy })),
    [{ url: `${after}/api/projects`, token: 'Bearer worker-fallback-file-test-token', viaProxy: false }],
  );

  await roam.edit(async (edit, ctx) => {
    await assert.rejects(edit.setToken({ token: 'stale-fallback-test-token', expectedOrigin: before }, ctx), /Gr8r server changed/u);
    await until(edit.fallbackTokenOrigin, origin => origin === after, within('updated fallback origin', ctx));
    assert.equal(edit.tokenConfigured.value, false);
    assert.equal(edit.tokenSaved.value, true);

    const newOrigin = 'https://changed-during-save.gr8r.test';
    const restore = beforeVaultKeyRead(t, roam.server, () => writeFallbackConfig(configFile, { url: newOrigin }));
    try {
      await assert.rejects(edit.setToken({ token: 'racing-token', expectedOrigin: after }, ctx), /Gr8r server changed/u);
    } finally {
      restore();
    }
    await until(edit.fallbackTokenOrigin, origin => origin === newOrigin, within('fallback origin refreshed after a refused commit', ctx));

    await writeFallbackConfig(configFile, '["not-an-object"]');
    await assert.rejects(edit.setToken({ token: 'array-fallback-token', expectedOrigin: newOrigin }, ctx), /Could not read the Gr8r server URL/u);
    await until(edit.fallbackTokenOrigin, origin => origin === null, within('non-object fallback no longer shown', ctx));
    assert.equal(edit.tokenSaved.value, true);

    await edit.clearToken(ctx);
    await until(edit.tokenSaved, saved => !saved, within('inactive token removed', ctx));
  });
});
