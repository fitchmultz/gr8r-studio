import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Gr8rSettingsKind } from '../../roam/settings.ts';
import { context, startRoamServer } from './roam-server-harness.js';

const { until, withTicks } = await import('@earendil-works/pi-roam/v1');
const { Secrets, withSecret } = await import('@earendil-works/pi-roam/v1/server/secrets');
const { within } = await import('@earendil-works/pi-roam/v1/testing');

/** @param {string} dataDir */
function failVaultPruning(dataDir) {
  // Fail pruning in the real vault without preventing settings from being written.
  const database = new DatabaseSync(join(dataDir, 'server', 'store.sqlite'));
  try {
    database.exec(`CREATE TRIGGER fail_vault_cleanup BEFORE DELETE ON "pi.secrets.encrypted-value-store:pi.secrets.encrypted-values"
      BEGIN SELECT RAISE(ABORT, 'private vault failure details'); END`);
  } finally {
    database.close();
  }
}

/** @param {ReturnType<import('node:test').TestContext['mock']['method']>} warnings @param {number} expectedCount */
function assertCleanupWarnings(warnings, expectedCount) {
  const warning = warnings.mock.calls.map(call => call.arguments.join(' ')).join('\n');
  assert.equal(warning.match(/could not remove superseded vault tokens/gu)?.length, expectedCount);
  assert.doesNotMatch(warning, /private vault failure details/u);
}

await test('committed Gr8r settings saves stay successful when vault cleanup fails without leaking details', async t => {
  const roam = await startRoamServer(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  await roam.edit(async (edit, ctx) => {
    await edit.setToken({ token: 'first-cleanup-test-token', url: 'https://before.gr8r.test', expectedOrigin: 'https://before.gr8r.test' }, ctx);

    failVaultPruning(roam.server.dataDir);
    await edit.setToken({ token: 'new-cleanup-test-token', url: 'https://after.gr8r.test', expectedOrigin: 'https://after.gr8r.test' }, ctx);
    await until(edit.url, url => url === 'https://after.gr8r.test', within('rotated Gr8r URL saved', ctx));
    assert.equal(edit.tokenConfigured.value, true);

    await edit.configure({ url: 'http://worker.gr8r.test' }, ctx);
    await until(edit.url, url => url === 'http://worker.gr8r.test', within('Gr8r URL-only change saved', ctx));
    assert.equal(edit.tokenConfigured.value, false);
  });
  assertCleanupWarnings(warnings, 2);
});

await test('clearing a Gr8r token detaches its binding when vault cleanup fails without leaking details', async t => {
  const roam = await startRoamServer(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  const clearUrl = 'https://clear.gr8r.test';
  await roam.edit(async (edit, ctx) => {
    await edit.setToken({ token: 'clear-cleanup-test-token', url: clearUrl, expectedOrigin: clearUrl }, ctx);
    await until(edit.tokenSaved, Boolean, within('Gr8r token saved before removal', ctx));

    failVaultPruning(roam.server.dataDir);
    await edit.clearToken(ctx);
    await until(edit.tokenSaved, saved => !saved, within('Gr8r token unbound despite vault cleanup failure', ctx));
    assert.equal(edit.tokenConfigured.value, false);
  });
  assertCleanupWarnings(warnings, 1);
});

await test('Roam startup prunes superseded vault entries and keeps the selected Gr8r token', async t => {
  const roam = await startRoamServer(t);
  const url = 'https://startup.gr8r.test';
  const token = 'selected-startup-test-token';
  await roam.edit((edit, ctx) => edit.setToken({ token, url, expectedOrigin: url }, ctx));

  function vaultTokens() {
    const database = new DatabaseSync(join(roam.server.dataDir, 'server', 'store.sqlite'), { readOnly: true });
    try {
      return database.prepare('SELECT token FROM "pi.secrets.encrypted-value-store:pi.secrets.encrypted-values" WHERE thing = ?').all(roam.seed.thing);
    } finally {
      database.close();
    }
  }

  const selected = vaultTokens()[0]?.['token'];
  assert.ok(typeof selected === 'string');
  await roam.server.host.root(async ctx => {
    const secrets = await ctx.get(Secrets, {});
    await secrets.put({ thing: roam.seed.thing, value: new TextEncoder().encode('superseded-startup-test-token') }, ctx);
  }, context);
  assert.equal(vaultTokens().length, 2);

  const restarted = await roam.restart();
  await restarted.host.root(async ctx => {
    const read = withTicks(await ctx.get(Gr8rSettingsKind.contract, roam.seed), 'read');
    assert.ok(read);
    await until(read.tokenConfigured, Boolean, within('selected Gr8r token ready on startup', ctx));
    const secrets = await ctx.get(Secrets, {});
    const usable = await withSecret(secrets, { thing: roam.seed.thing, token: selected }, value => new TextDecoder().decode(value) === token, ctx);
    assert.ok(usable);
  }, context);
  assert.deepEqual(
    vaultTokens().map(row => row['token']),
    [selected],
  );
});
