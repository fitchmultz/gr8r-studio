import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { Gr8rSettingsKind } from '../../roam/settings.ts';
import { vaultedClient } from '../../roam/worker.ts';
import { askListProjects, context, mockGr8rFetch, startRoamServer, writePolicyFile } from './roam-server-harness.js';

const { PolicyValuesView, until, withTicks } = await import('@earendil-works/pi-roam/v1');
const { ThingKinds, Things } = await import('@earendil-works/pi-roam/v1/server');
const { PolicySnapshots, within } = await import('@earendil-works/pi-roam/v1/testing');
const { withChordHost } = await import('@earendil-works/pi-roam/v1/worker');
const { HarnessPlugins } = await import('@earendil-works/pi-roam/v1/worker/harness');

/** @param {Array<{ url: string; token: string | null }>} calls */
const drainAuth = calls => calls.splice(0).map(({ url, token }) => ({ url, token }));

await test('vault follows a pi.json URL change before native push, and a policy lock disables the tool', async t => {
  const roam = await startRoamServer(t, { withModelProvider: true });
  const harness = await roam.openHarness();
  const before = 'https://stored.gr8r.test';
  const after = 'https://policy.gr8r.test';
  process.env['GR8R_URL'] = before;
  process.env['GR8R_TOKEN'] = 'old-origin-worker-test-credential';
  process.env['GR8R_CONFIG'] = join(roam.server.home, 'missing-worker-gr8r-config.json');

  const calls = mockGr8rFetch(t, url =>
    url.pathname === '/api/config' ? Response.json({ token: 'new-origin-worker-test-credential' }) : Response.json({ projects: [] }),
  );
  await roam.edit((edit, ctx) => edit.setToken({ token: 'displaced-policy-test-credential', url: before, expectedOrigin: before }, ctx));
  await harness.held(roam.seed.thing, held => held.granted.has('read'), within('Gr8r policy test settings', context));

  // The real restore gate pauses native policy pushes while the new file is installed.
  const { restore } = await roam.server.host.root(async ctx => (await ctx.get(Things, {})).beginRestore({ kind: Gr8rSettingsKind.name }, ctx), context);
  try {
    const kind = (await roam.server.host.registry(ThingKinds, context)).value.get(Gr8rSettingsKind.name)?.value.policy;
    assert.ok(kind);
    const snapshots = await roam.server.host.registry(PolicySnapshots, context);
    /** @param {string} url */
    const installPolicyUrl = async url => {
      await writePolicyFile(roam.server, { url });
      await until(snapshots, snapshot => snapshot?.compiled.of(kind)?.values.get('url')?.value === url, within('Gr8r URL policy installed', context));
    };

    // Malformed policy URL must not displace a working vaulted connection.
    await installPolicyUrl(`${before}?workspace=typo`);
    await roam.edit(async edit => {
      assert.equal(edit.url.value, before);
      assert.equal(edit.tokenConfigured.value, true);
    });
    await roam.withProxy(harness, async (proxy, ctx) => {
      const { apiBase } = await proxy.endpoint({}, ctx);
      assert.equal(apiBase, `${before}/api`);
      await proxy.request({ apiBase, method: 'GET', path: '/projects' }, ctx);
    });
    assert.deepEqual(drainAuth(calls), [{ url: `${before}/api/projects`, token: 'Bearer displaced-policy-test-credential' }]);

    await installPolicyUrl(after);
    await roam.withProxy(harness, async (proxy, ctx) => {
      assert.deepEqual(await proxy.endpoint({}, ctx), { apiBase: null, url: after });
      await assert.rejects(proxy.request({ apiBase: `${before}/api`, method: 'GET', path: '/projects' }, ctx), /Gr8r server changed/u);
    });
    assert.deepEqual(calls, [], 'do not dispatch with the displaced token');

    await roam.edit(async (edit, ctx) => {
      await until(edit.url, url => url === after, within('effective policy URL', ctx));
      assert.equal(edit.tokenConfigured.value, false, 'displaced token is inactive while the native push waits');
      await assert.rejects(edit.setToken({ token: 'stale-policy-test-credential', expectedOrigin: before }, ctx), /Gr8r server changed/u);
      await assert.rejects(edit.setToken({ token: 'wrong-target-test-token', url: before, expectedOrigin: after }, ctx), {
        code: 'invalid',
        message: /Gr8r server changed/u,
      });
      await assert.rejects(edit.setToken({ token: 'restore-test-token', url: before, expectedOrigin: before }, ctx), {
        code: 'unavailable',
        message: /restore is under way/u,
      });
    });

    const staleClient = await vaultedClient(harness.session, roam.seed.thing)(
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
    assert.deepEqual(drainAuth(calls), workerCalls);
    await askListProjects(harness);
    assert.deepEqual(drainAuth(calls), workerCalls);
  } finally {
    await roam.server.host.root(async ctx => (await ctx.get(Things, {})).endRestore({ restore }, ctx), context);
  }

  await roam.edit(async (edit, ctx) => {
    const policy = await ctx.get(PolicyValuesView, {});
    await until(
      policy.values,
      value => value?.entries.some(e => e.key === Gr8rSettingsKind.name && e.fields.some(f => f.field === 'url' && f.state.kind === 'pushed')) === true,
      within('Gr8r URL policy pushed', ctx),
    );
    await until(edit.tokenConfigured, configured => !configured, within('displaced token removed', ctx));
    await edit.setToken({ token: 'current-policy-test-credential', expectedOrigin: after }, ctx);
    await edit.configure({ url: `${after}/custom` }, ctx);
    await until(edit.url, url => url === `${after}/custom`, within('unlocked Gr8r URL changed', ctx));
  });
  await roam.withProxy(harness, async (proxy, ctx) => {
    const { apiBase } = await proxy.endpoint({}, ctx);
    assert.equal(apiBase, `${after}/custom/api`);
    await proxy.request({ apiBase, method: 'GET', path: '/projects' }, ctx);
  });
  assert.deepEqual(drainAuth(calls), [{ url: `${after}/custom/api/projects`, token: 'Bearer current-policy-test-credential' }]);

  // Locking enabled=false removes the tool from the harness and withholds the edit tick.
  const plugins = await harness.host.registry(HarnessPlugins, context);
  assert.equal(
    plugins.value.get('fitchmultz.gr8r')?.value.tools?.some(tool => tool.name === 'gr8r'),
    true,
  );
  await writePolicyFile(roam.server, { enabled: false }, { lock: true });
  await until(
    await roam.server.host.registry(PolicySnapshots, context),
    value => value?.locked.has(Gr8rSettingsKind.name) === true,
    within('policy locked', context),
  );
  await until(plugins, value => !value.has('fitchmultz.gr8r'), within('Gr8r tool removed from the harness', context));
  await roam.server.host.root(
    async ctx => {
      const ref = await ctx.get(Gr8rSettingsKind.contract, roam.seed);
      assert.equal(withTicks(ref, 'edit'), undefined);
      assert.equal(withTicks(ref, 'read')?.enabled.value, false);
    },
    context,
    { principal: roam.principal },
  );
});

await test('policy leaves invalid Gr8r fields out, pushes valid siblings, and trims agent names', async t => {
  const roam = await startRoamServer(t);
  const url = 'https://stored-gr8r.gr8r.test';
  await roam.edit(async (edit, ctx) => {
    const policy = await ctx.get(PolicyValuesView, {});
    await edit.configure({ url, agent: 'saved agent' }, ctx);
    await writePolicyFile(roam.server, { url: `${url}?typo`, agent: '   ', timeoutMs: 2345 });
    const report = await until(
      policy.values,
      value =>
        value?.entries.some(
          e =>
            e.key === Gr8rSettingsKind.name &&
            e.fields.length === 3 &&
            e.fields.every(f => f.state.kind === 'leftOut' || f.state.kind === 'pushed' || f.state.kind === 'failed'),
        ) === true,
      within('invalid Gr8r policy fields reported', ctx),
    );
    const fields = report?.entries.find(e => e.key === Gr8rSettingsKind.name)?.fields ?? [];
    assert.deepEqual(Object.fromEntries(fields.map(f => [f.field, f.state.kind])), { url: 'leftOut', agent: 'leftOut', timeoutMs: 'pushed' });
    assert.equal(edit.url.value, url);
    assert.equal(edit.agent.value, 'saved agent');
    assert.equal(edit.timeoutMs.value, 2345);

    await writePolicyFile(roam.server, { agent: '  policy agent  ' });
    await until(
      policy.values,
      value =>
        value?.entries.some(
          e => e.key === Gr8rSettingsKind.name && e.fields.some(f => f.field === 'agent' && f.state.kind === 'pushed' && f.effective === 'policy agent'),
        ) === true,
      within('trimmed Gr8r agent pushed', ctx),
    );
    assert.equal(edit.agent.value, 'policy agent');
  });
});
