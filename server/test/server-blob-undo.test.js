import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { record, required, rows, string } from './json-helpers.js';
import { apiJson, auth, jsonBody, openServer, workspaceData } from './server-harness.js';

await test('deleting a blob hides reads immediately, restores on Undo across PATCH and full sync, and unlinks after grace expiry', async t => {
  await using stack = new AsyncDisposableStack();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const undoSrv = await openServer(stack, { trustBootstrap: 'none', blobLeaseMs: 120, blobDeleteGraceMs: 80 });
  stack.defer(() => t.mock.timers.reset());

  const undoProj = (await apiJson(undoSrv.base, 'POST', 'projects', { name: 'Undo Project', key: 'UND' })).json;
  assert.ok(string(record(undoProj['project'])['id']).length > 0);
  const undoBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x77, 0x88]);
  const undoUp = await jsonBody(
    await fetch(`${undoSrv.base}/api/blobs`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'undo.png' },
      body: undoBytes,
    }),
  );
  const undoBlobId = string(undoUp['blobId']);
  const undoFile = (await apiJson(undoSrv.base, 'POST', 'files', { project: 'UND', name: 'undo.png', blobId: undoBlobId, sizeBytes: 6, mime: 'image/png' }))
    .json;
  const undoFileId = string(record(undoFile['file'])['id']);

  const beforeDelSnap = (await apiJson(undoSrv.base, 'GET', 'state')).json;
  assert.equal((await apiJson(undoSrv.base, 'PATCH', 'workspace', { baseRev: beforeDelSnap['rev'], patch: { files: { deleted: [undoFileId] } } })).status, 200);
  assert.equal((await fetch(`${undoSrv.base}/api/blobs/${undoBlobId}`, { headers: auth })).status, 404);

  // A full sync respects the same Undo window as an incremental patch.
  const deleted = (await apiJson(undoSrv.base, 'GET', 'state')).json;
  const sync = await apiJson(undoSrv.base, 'POST', 'sync', { baseRev: deleted['rev'], state: deleted['state'] });
  assert.equal(sync.status, 200);
  const restorePatch = await apiJson(undoSrv.base, 'PATCH', 'workspace', {
    baseRev: sync.json['rev'],
    patch: { files: { created: [required(rows(workspaceData(beforeDelSnap['state'])['files'])[0])] } },
  });
  assert.equal(restorePatch.status, 200);
  assert.equal(restorePatch.json['droppedFiles'], undefined);
  const restored = await fetch(`${undoSrv.base}/api/blobs/${undoBlobId}`, { headers: auth });
  assert.equal(restored.status, 200);
  assert.deepEqual(Buffer.from(await restored.arrayBuffer()), undoBytes);

  assert.equal((await apiJson(undoSrv.base, 'DELETE', `files/${undoFileId}`)).status, 200);
  const blobPath = path.join(undoSrv.tmp, 'blobs', undoBlobId);
  t.mock.timers.tick(79);
  assert.ok(fs.existsSync(blobPath));
  t.mock.timers.tick(51);
  assert.equal(fs.existsSync(blobPath), false);
});
