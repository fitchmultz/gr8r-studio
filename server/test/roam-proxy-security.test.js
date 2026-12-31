import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Gr8rProxy, Gr8rSettingsKind, tokenChange } from '../../roam/settings.ts';
import { askListProjects, context, mockGr8rFetch, startRoamServer } from './roam-server-harness.js';

const { checkValue, until, withTicks } = await import('@earendil-works/pi-roam/v1');
const { within } = await import('@earendil-works/pi-roam/v1/testing');

await test('vaulted settings enforce HTTPS, bind origin, isolate worker ticks, redact proxy responses, and rotate cleanly', async t => {
  const roam = await startRoamServer(t, { withModelProvider: true });
  const harness = await roam.openHarness();
  const { session } = harness;
  const token = 'roam-vault-test-credential';
  const calls = mockGr8rFetch(t, (url, headers) => {
    if (decodeURIComponent(url.pathname).endsWith('/config')) {
      return Response.json({ token: 'bootstrap-secret', idempotencyKeys: true, idempotencyReplayOnly: true });
    }
    if (url.pathname.endsWith('/echo')) {
      return Response.json({ error: `bad auth: ${headers.get('authorization') ?? ''}` }, { status: 403 });
    }
    if (url.pathname.endsWith('/oversized')) {
      return new Response('x', { status: 200, headers: { 'content-length': String(17 * 1024 * 1024), 'content-type': 'application/json' } });
    }
    return Response.json({ rev: 1, projects: [], tasks: [], docs: [] });
  });

  await roam.edit(async (edit, ctx) => {
    assert.match(checkValue(tokenChange, { token }) ?? '', /expectedOrigin/u);
    await edit.configure({ url: 'http://first.gr8r.test' }, ctx);
    await assert.rejects(edit.setToken({ token, expectedOrigin: 'http://first.gr8r.test' }, ctx), /requires an HTTPS Gr8r server URL/u);
    await assert.rejects(
      edit.setToken({ token, url: 'http://first.gr8r.test/another-path', expectedOrigin: 'http://first.gr8r.test' }, ctx),
      /requires an HTTPS Gr8r server URL/u,
    );
    assert.equal(edit.url.value, 'http://first.gr8r.test', 'a failed token save leaves the URL unchanged');
    assert.equal(edit.tokenConfigured.value, false);

    await edit.setToken({ token, url: 'https://first.gr8r.test', expectedOrigin: 'https://first.gr8r.test', agent: 'roam admin', timeoutMs: 1_500 }, ctx);
    await until(edit.tokenConfigured, Boolean, within('vault token configured', ctx));
    await assert.rejects(edit.setToken({ token: 'stale-tab-token', expectedOrigin: 'https://other.gr8r.test' }, ctx), /Gr8r server changed/u);
    await assert.rejects(
      edit.setToken({ token: 'http-token-must-not-save', url: 'http://localhost:3000', expectedOrigin: 'http://localhost:3000' }, ctx),
      /requires an HTTPS Gr8r server URL/u,
    );
    assert.equal(edit.url.value, 'https://first.gr8r.test');

    await edit.configure({ url: 'https://first.gr8r.test/workspace' }, ctx);
    assert.equal(edit.tokenConfigured.value, true, 'the same origin retains its token');
    await assert.rejects(ctx.get(Gr8rProxy, { session, thing: roam.seed.thing }), /Only the session worker/u);
  });

  await harness.held(roam.seed.thing, held => held.granted.has('read'), within('Gr8r settings are held by the worker', context));
  await harness.host.root(async ctx => {
    const held = await ctx.get(Gr8rSettingsKind.contract, { workspace: session, thing: roam.seed.thing });
    assert.equal(withTicks(held, 'edit'), undefined);
    assert.equal(withTicks(held, 'readTokenDestination'), undefined);
    assert.equal(withTicks(held, 'read')?.tokenConfigured.value, true);
    assert.deepEqual(
      [...held.granted].filter(name => /token|secret/i.test(name)),
      ['tokenConfigured'],
    );
  }, context);

  await roam.withProxy(harness, async (proxy, ctx) => {
    const { apiBase } = await proxy.endpoint({}, ctx);
    assert.equal(apiBase, 'https://first.gr8r.test/workspace/api');
    for (const path of ['/config', '//config', '/%63onfig']) {
      const config = await proxy.request({ apiBase, method: 'GET', path }, ctx);
      assert.deepEqual(JSON.parse(config.text), { idempotencyKeys: true, idempotencyReplayOnly: true });
    }
    for (const badPath of ['/%2fconfig', '/tasks/a%5Cb', '/tasks/a\\b', '/%2e%2e/secret']) {
      await assert.rejects(proxy.request({ apiBase, method: 'GET', path: badPath }, ctx), /Invalid Gr8r API path/u);
    }
    await assert.rejects(proxy.request({ apiBase, method: 'GET', path: '/oversized' }, ctx), /exceeded the maximum allowed size/u);
    const unauthorized = await proxy.request({ apiBase, method: 'GET', path: '/echo' }, ctx);
    assert.equal(unauthorized.status, 403);
    assert.doesNotMatch(unauthorized.text, /roam-vault-test-credential/u);
    await assert.rejects(proxy.request({ apiBase: 'https://other.gr8r.test/api', method: 'GET', path: '/projects' }, ctx), /server URL changed/u);
  });

  await askListProjects(harness);
  assert.deepEqual(calls.at(-1), {
    url: 'https://first.gr8r.test/workspace/api/projects',
    token: `Bearer ${token}`,
    agent: 'roam%20admin',
    viaProxy: true,
  });

  // Rotate to a new HTTPS origin, then switch to an HTTP host so worker env auth takes over.
  await roam.edit(async (edit, ctx) => {
    await edit.setToken({ token: 'second-vault-test-credential', url: 'https://other.gr8r.test', expectedOrigin: 'https://other.gr8r.test' }, ctx);
    await until(edit.url, url => url === 'https://other.gr8r.test', within('combined URL and token save', ctx));
    assert.equal(edit.tokenConfigured.value, true);
    await assert.rejects(edit.setToken({ token, expectedOrigin: 'https://first.gr8r.test' }, ctx), /Gr8r server changed/u);
  });
  await roam.withProxy(harness, async (proxy, ctx) => {
    const { apiBase } = await proxy.endpoint({}, ctx);
    assert.ok(apiBase !== null);
    await proxy.request({ apiBase, method: 'GET', path: '/projects' }, ctx);
    assert.equal(calls.at(-1)?.token, 'Bearer second-vault-test-credential');
  });

  process.env['GR8R_TOKEN'] = 'worker-fallback-token';
  process.env['GR8R_URL'] = 'http://third.gr8r.test';
  await roam.edit(async (edit, ctx) => {
    await edit.configure({ url: 'http://third.gr8r.test' }, ctx);
    await until(edit.tokenConfigured, configured => !configured, within('token cleared after host change', ctx));
  });
  await askListProjects(harness);
  assert.deepEqual(calls.at(-1), {
    url: 'http://third.gr8r.test/api/projects',
    token: 'Bearer worker-fallback-token',
    agent: 'roam%20admin',
    viaProxy: false,
  });
});
