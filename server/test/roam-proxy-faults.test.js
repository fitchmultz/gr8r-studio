import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorCode, isOutcomeUnknown } from '../../cli/json.js';
import { vaultedClient } from '../../roam/worker.ts';
import { beforeVaultKeyRead, context, mockGr8rFetch, startRoamServer } from './roam-server-harness.js';

const { until } = await import('@earendil-works/pi-roam/v1');
const { within } = await import('@earendil-works/pi-roam/v1/testing');
const { withChordHost } = await import('@earendil-works/pi-roam/v1/worker');

await test('vault proxy distinguishes pre-dispatch vault errors and mid-read disable races from post-dispatch uncertainty', async t => {
  const roam = await startRoamServer(t);
  const harness = await roam.openHarness();
  let failAfterDispatch = false;
  const calls = mockGr8rFetch(t, () => {
    if (failAfterDispatch) {
      throw new Error('Gr8r connection lost during the request');
    }
    return Response.json({ rev: 1, projects: [], tasks: [], docs: [] });
  });

  const url = 'https://faults.gr8r.test';
  await roam.edit(async (edit, ctx) => {
    await edit.setToken({ token: 'faults-vault-test-token', url, expectedOrigin: url }, ctx);
    await until(edit.tokenConfigured, Boolean, within('vault token configured', ctx));
  });
  await harness.held(roam.seed.thing, held => held.granted.has('read'), within('Gr8r settings held by worker', context));

  const client = await vaultedClient(harness.session, roam.seed.thing)({ env: {} }, undefined, withChordHost(harness.host, context));
  const beforeWrite = calls.length;

  for (const [code, message] of /** @type {const} */ ([
    ['ENOENT', /Gr8r API token is unavailable/u],
    ['EIO', /Could not read the Gr8r API token/u],
  ])) {
    const restore = beforeVaultKeyRead(t, roam.server, () => {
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

  // Disabling the tool while the vault key read is suspended must refuse before dispatching.
  const readingVault = Promise.withResolvers();
  const resumeRead = Promise.withResolvers();
  const restoreRead = beforeVaultKeyRead(t, roam.server, () => {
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
    await roam.edit((edit, ctx) => edit.configure({ enabled: false }, ctx));
  } finally {
    resumeRead.resolve(undefined);
    restoreRead();
  }
  const refusal = await write;
  assert.equal(refusal.kind, 'refused');
  assert.match(String(refusal.error), /Gr8r tool is no longer enabled/u);
  assert.equal(isOutcomeUnknown(refusal.error), false);
  assert.equal(calls.length, dispatched);
});
