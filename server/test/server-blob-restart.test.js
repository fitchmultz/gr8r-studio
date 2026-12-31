import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { numeric, record, required, string } from './json-helpers.js';
import { apiJson, auth, jsonBody, openServer, storedState, tempDir } from './server-harness.js';

await test('pending blob leases survive restart, missing-blob patches preserve edits, and settled blobs survive SQLite state loss', async t => {
  await using stack = new AsyncDisposableStack();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const restartDir = tempDir(stack, 'gr8r-restart-');
  const dataFile = path.join(restartDir, 'state.sqlite');
  const distDir = path.join(restartDir, 'dist');
  fs.mkdirSync(distDir);
  const serverOpts = { dataFile, distDir, trustBootstrap: 'none', blobLeaseMs: 1000 };

  const srv1 = await openServer(stack, serverOpts);
  const pRes = (await apiJson(srv1.base, 'POST', 'projects', { name: 'Restart Safe', key: 'RST' })).json;
  const projectId = string(record(pRes['project'])['id']);
  const tRes = (await apiJson(srv1.base, 'POST', 'tasks', { project: 'RST', title: 'Initial title' })).json;
  const taskId = string(record(tRes['task'])['id']);
  const preRestartUp = await jsonBody(
    await fetch(`${srv1.base}/api/blobs`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'survive.png' },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xee, 0xff]),
    }),
  );
  const surviveId = string(preRestartUp['blobId']);
  await srv1.close();

  const srv2 = await openServer(stack, serverOpts);
  // Uppercase/padded blobId in PATCH /api/workspace is normalized and protected from lease GC.
  const patchOk = await apiJson(srv2.base, 'PATCH', 'workspace', {
    baseRev: tRes['rev'],
    patch: {
      files: {
        created: [{ id: 'f_survive', name: 'survive.png', project: projectId, blobId: `  ${surviveId.toUpperCase()}  `, mime: 'image/png', sizeBytes: 6 }],
      },
    },
  });
  assert.equal(patchOk.status, 200);
  t.mock.timers.tick(1100);
  assert.equal((await fetch(`${srv2.base}/api/blobs/${surviveId}`, { headers: auth })).status, 200);

  // PATCH /api/workspace with a missing blob + an unrelated task edit preserves the task edit and strips only the dead attachment.
  const patchMissing = await apiJson(srv2.base, 'PATCH', 'workspace', {
    baseRev: numeric(tRes['rev']) + 1,
    patch: {
      tasks: { updated: { [taskId]: { fields: { set: { title: 'LOCAL UNSYNCED EDIT' } } } } },
      files: { created: [{ id: 'f_missing', name: 'missing.png', project: projectId, blobId: 'A'.repeat(64), mime: 'image/png', sizeBytes: 6 }] },
    },
  });
  assert.equal(patchMissing.status, 200);
  assert.deepEqual(patchMissing.json['state'], storedState(dataFile));
  assert.equal(patchMissing.json['merged'], true);
  assert.deepEqual(patchMissing.json['droppedFiles'], ['missing.png']);
  const savedAfterPatch = storedState(dataFile);
  assert.equal(required(savedAfterPatch.data.tasks.find(x => x.id === taskId)).title, 'LOCAL UNSYNCED EDIT');
  assert.equal(
    savedAfterPatch.data.files.some(f => f.id === 'f_missing'),
    false,
  );

  // SQLite state loss + restart preserves settled blobs for browser POST /api/sync re-seed, while stripping missing blob refs.
  const savedClientState = structuredClone(savedAfterPatch);
  savedClientState.data.files.push({ id: 'f_dead_sync', name: 'dead-sync.png', project: projectId, blobId: 'b'.repeat(64) });
  await srv2.close();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(dataFile + suffix, { force: true });
  }
  t.mock.timers.tick(100);

  const srv3 = await openServer(stack, serverOpts);
  t.mock.timers.tick(1100);
  const interveningProj = (await apiJson(srv3.base, 'POST', 'projects', { name: 'Intervening CLI Write', key: 'INT' })).json;
  assert.equal((await fetch(`${srv3.base}/api/blobs/${surviveId}`, { headers: auth })).status, 200);
  await srv3.close();
  t.mock.timers.tick(100);

  const srv4 = await openServer(stack, serverOpts);
  stack.defer(() => t.mock.timers.reset());
  assert.equal((await fetch(`${srv4.base}/api/blobs/${surviveId}`, { headers: auth })).status, 200);
  const reseed = await apiJson(srv4.base, 'POST', 'sync', { baseRev: interveningProj['rev'], state: savedClientState });
  assert.equal(reseed.status, 200);
  const reseeded = storedState(dataFile);
  assert.deepEqual(reseed.json['state'], reseeded);
  assert.deepEqual(reseed.json['droppedFiles'], ['dead-sync.png']);
  assert.equal(
    reseeded.data.files.some(f => f.id === 'f_survive'),
    true,
  );
  assert.equal(
    reseeded.data.files.some(f => f.id === 'f_dead_sync'),
    false,
  );
  assert.equal((await fetch(`${srv4.base}/api/blobs/${surviveId}`, { headers: auth })).status, 200);
});
