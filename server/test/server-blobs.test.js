import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createDefaultState } from '../../src/core/domain/base.js';
import { resolveUploadNameAndMime } from '../blobs.js';
import { SqliteWorkspaceStore } from '../store-sqlite.js';
import { parse, record, required, rows, string } from './json-helpers.js';
import { apiJson, auth, jsonBody, openServer, tempDir, withServer, workspaceData } from './server-harness.js';

await test('blob GET/HEAD/304 share size and ETag, and MIME validation covers uploads, stored metadata, and duplicate uploads', async t => {
  const { base, tmp } = await withServer(t);
  const bytes = Buffer.alloc(100_000, 21);
  const { blobId } = await jsonBody(await fetch(`${base}/api/blobs`, { method: 'POST', headers: { ...auth, 'content-type': 'image/png' }, body: bytes }));
  assert.ok(typeof blobId === 'string');
  const url = `${base}/api/blobs/${blobId}`;
  const head = await fetch(url, { method: 'HEAD', headers: auth });
  assert.equal(head.headers.get('etag'), `"${blobId}"`);
  assert.equal(Number(required(head.headers.get('content-length'))), bytes.length);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const get = await fetch(url, { headers: auth });
  assert.equal(get.headers.get('content-encoding'), null);
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes);
  const cached = await fetch(url, { headers: { ...auth, 'if-none-match': required(head.headers.get('etag')) } });
  assert.equal(cached.status, 304);
  assert.equal((await cached.arrayBuffer()).byteLength, 0);

  /** @param {string} type */
  const upload = type => fetch(`${base}/api/blobs`, { method: 'POST', headers: { ...auth, 'content-type': type }, body: 'hello' }).then(jsonBody);
  const bad = await upload('invalid type');
  const badId = string(bad['blobId']);
  const metadata = path.join(tmp, 'blobs', `${badId}.json`);
  const readMeta = () => parse(fs.readFileSync(metadata, 'utf8'));
  assert.equal(bad['mime'], 'application/octet-stream');
  assert.equal(readMeta()['mime'], 'application/octet-stream');
  fs.writeFileSync(metadata, JSON.stringify({ ...readMeta(), mime: 'text/plain;\r\ncharset=utf-8' }));
  const sanitized = await fetch(`${base}/api/blobs/${badId}`, { headers: auth });
  assert.equal(sanitized.status, 200);
  assert.equal(sanitized.headers.get('content-type'), 'application/octet-stream');
  await upload('text/plain; charset=utf-8');
  assert.equal(readMeta()['mime'], 'text/plain; charset=utf-8');
});

await test('only changed blob reference counts touch metadata, consuming leases and releasing the last reference', async t => {
  const { base, tmp } = await withServer(t, { blobDeleteGraceMs: 0 });
  const upload = () => fetch(`${base}/api/blobs`, { method: 'POST', headers: auth, body: 'hello' }).then(jsonBody);
  const blobId = string((await upload())['blobId']);
  await upload();
  const file = path.join(tmp, 'blobs', blobId);
  const meta = () => parse(fs.readFileSync(`${file}.json`, 'utf8'));

  const initial = createDefaultState();
  initial.data.files = [{ id: 'one', blobId }];
  assert.equal((await apiJson(base, 'POST', 'sync', { baseRev: 0, state: initial })).status, 200);
  assert.equal(meta()['pending'], false);
  const leases = meta()['leases'];
  assert.ok(Array.isArray(leases));
  assert.equal(leases.length, 1);

  const read = t.mock.method(fs, 'readFileSync');
  assert.equal((await apiJson(base, 'PATCH', 'tasks/t1', { title: 'Edited' })).status, 200);
  assert.equal(read.mock.calls.filter(call => call.arguments[0] === `${file}.json`).length, 0);

  assert.equal((await apiJson(base, 'PATCH', 'workspace', { patch: { files: { created: [{ id: 'two', blobId }] } } })).status, 200);
  assert.deepEqual(meta()['leases'], []);
  assert.equal((await apiJson(base, 'PATCH', 'workspace', { patch: { files: { deleted: ['one'] } } })).status, 200);
  assert.ok(fs.existsSync(file));
  assert.equal((await apiJson(base, 'PATCH', 'workspace', { patch: { files: { deleted: ['two'] } } })).status, 200);
  assert.ok(!fs.existsSync(file));
});

await test('a failed blob or metadata rename leaves no temporary files', async t => {
  const { base, tmp } = await withServer(t);
  const dir = path.join(tmp, 'blobs');
  const rename = fs.renameSync;
  let failMetadata = false;
  t.mock.method(fs, 'renameSync', (/** @type {string} */ src, /** @type {string} */ dest) => {
    if (dest.endsWith('.json') === failMetadata) {
      throw new Error('rename failed');
    }
    rename(src, dest);
  });
  for (const mode of [false, true]) {
    failMetadata = mode;
    const response = await fetch(`${base}/api/blobs`, { method: 'POST', headers: auth, body: 'hello' });
    assert.equal(response.status, 500);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

await test('startup sweeps abandoned temp files and orphan 64-hex metadata, and upload names strip control characters', async () => {
  assert.deepEqual(resolveUploadNameAndMime('%00%0d%0a', null, 'application/octet-stream'), { name: 'attachment.bin', mime: 'application/octet-stream' });
  assert.deepEqual(resolveUploadNameAndMime('shot%0d%0a.png', null, 'application/octet-stream'), { name: 'shot.png', mime: 'image/png' });

  await using stack = new AsyncDisposableStack();
  const root = tempDir(stack);
  const dir = path.join(root, 'blobs');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(dir, 'keep.tmp'));
  for (const name of ['blob.tmp', 'blob.json.123.456.tmp', `${'f'.repeat(64)}.json`, 'keep.json']) {
    fs.writeFileSync(path.join(dir, name), name.endsWith('.json') ? '{"mime":"image/png"}' : '');
  }
  const srv = await openServer(stack, { dataFile: path.join(root, 'state.sqlite'), distDir: root });
  await srv.close();
  assert.deepEqual(fs.readdirSync(dir).sort(), ['keep.json', 'keep.tmp']);
});

await test('legacy SQLite tasks with malformed attachment containers do not block subsequent writes', async () => {
  await using stack = new AsyncDisposableStack();
  const root = tempDir(stack);
  const dataFile = path.join(root, 'state.sqlite');
  const store = new SqliteWorkspaceStore(dataFile);
  try {
    const seed = createDefaultState();
    store.commit(seed, { rev: 0, state: null });
    const corrupt = store.db.prepare("UPDATE tasks SET json = json_set(json, '$.attachments', json('{}')) WHERE id = ?");
    assert.equal(corrupt.run(required(seed.data.tasks[0]).id).changes, 1);
  } finally {
    store.close();
  }

  const { base } = await openServer(stack, { dataFile, distDir: root });
  const snapshot = (await apiJson(base, 'GET', 'state')).json;
  assert.deepEqual(required(rows(workspaceData(snapshot['state'])['tasks'])[0])['attachments'], {});
  assert.equal((await apiJson(base, 'POST', 'projects', { name: 'Still Writable', key: 'SWR' })).status, 201);
});

await test('/api/blobs enforces auth, cookie-backed <img> reads, CSP sandbox, disposition, Unicode names, deduped URLs, and size limits', async t => {
  const maxBlobBytes = 64 * 1024;
  const { base } = await withServer(t, { trustBootstrap: 'none', maxBlobBytes });

  assert.equal((await fetch(`${base}/api/blobs`, { method: 'POST', body: Buffer.from('abc') })).status, 401);
  assert.equal((await fetch(`${base}/api/blobs/${'a'.repeat(64)}`)).status, 401);

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const upPng = await fetch(`${base}/api/blobs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'shot.png' },
    body: pngBytes,
  });
  assert.equal(upPng.status, 201);
  const pngMeta = await jsonBody(upPng);

  const upSvg = await fetch(`${base}/api/blobs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'image/svg+xml', 'x-file-name': 'evil.svg' },
    body: Buffer.from('<svg onload="alert(1)"/>'),
  });
  assert.equal(upSvg.status, 201);
  const svgMeta = await jsonBody(upSvg);

  const authRes = await fetch(`${base}/api/auth`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'secret' }),
  });
  const cookiePair = required((authRes.headers.get('set-cookie') ?? '').split(';')[0]);
  assert.match(cookiePair, /^gr8r_blob=[0-9a-f]{64}$/);

  const getPng = await fetch(base + string(pngMeta['url']), { headers: { cookie: cookiePair } });
  assert.equal(getPng.status, 200);
  assert.match(getPng.headers.get('content-disposition') ?? '', /^inline; filename="shot\.png"$/);
  assert.match(getPng.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.deepEqual(Buffer.from(await getPng.arrayBuffer()), pngBytes);

  const getSvg = await fetch(base + string(svgMeta['url']), { headers: { cookie: cookiePair } });
  assert.equal(getSvg.status, 200);
  assert.match(getSvg.headers.get('content-disposition') ?? '', /^attachment; filename="evil\.svg"$/);

  const upUni = await fetch(`${base}/api/blobs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'image/png', 'x-file-name': encodeURIComponent('Übersicht 🙂.png') },
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]),
  });
  assert.equal(upUni.status, 201);
  const uniMeta = await jsonBody(upUni);
  const getUni = await fetch(`${base}/api/blobs/${string(uniMeta['blobId'])}`, { headers: { cookie: cookiePair } });
  assert.equal(getUni.status, 200);
  assert.match(getUni.headers.get('content-disposition') ?? '', /filename\*=UTF-8''%C3%9Cbersicht%20%F0%9F%99%82\.png/);

  const sharedBytes = Buffer.from('%PDF-1.4 shared payload');
  const upFirst = await jsonBody(
    await fetch(`${base}/api/blobs`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/pdf', 'x-file-name': 'spec.pdf' },
      body: sharedBytes,
    }),
  );
  const upSecond = await jsonBody(
    await fetch(`${base}/api/blobs`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'text/plain', 'x-file-name': 'notes.txt' },
      body: sharedBytes,
    }),
  );
  assert.equal(upFirst['blobId'], upSecond['blobId']);
  const bareFirst = await fetch(`${base}/api/blobs/${string(upFirst['blobId'])}`, { headers: auth });
  assert.equal(bareFirst.headers.get('content-type'), 'application/pdf');
  assert.match(bareFirst.headers.get('content-disposition') ?? '', /filename="spec\.pdf"/);
  const secondByUrl = await fetch(base + string(upSecond['url']), { headers: auth });
  assert.equal(secondByUrl.headers.get('content-type'), 'text/plain');
  assert.match(secondByUrl.headers.get('content-disposition') ?? '', /filename="notes\.txt"/);

  assert.equal((await fetch(`${base}/api/blobs/%E0%A4%A`, { headers: auth })).status, 400);

  const tooBig = await fetch(`${base}/api/blobs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/octet-stream', 'x-file-name': 'oversized.bin' },
    body: Buffer.alloc(maxBlobBytes + 1, 0x61),
  });
  assert.equal(tooBig.status, 413);
  assert.deepEqual(await jsonBody(tooBig), { error: `Blob exceeds ${String(maxBlobBytes)} bytes limit` });
});

await test('content-addressed upload leases survive attach/delete races, reject missing blobs with 409, and reclaim expired orphans', async t => {
  await using stack = new AsyncDisposableStack();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { base } = await openServer(stack, { trustBootstrap: 'none', blobLeaseMs: 1000, blobDeleteGraceMs: 0 });
  stack.defer(() => t.mock.timers.reset());

  assert.equal((await apiJson(base, 'POST', 'projects', { name: 'Race Test', key: 'RCE' })).status, 201);
  const raceBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb, 0xcc]);
  /** @param {string} name @param {Buffer} body */
  const uploadPng = (name, body) =>
    fetch(`${base}/api/blobs`, { method: 'POST', headers: { ...auth, 'content-type': 'image/png', 'x-file-name': name }, body }).then(jsonBody);

  const upA = await uploadPng('a.png', raceBytes);
  const fileA = (await apiJson(base, 'POST', 'files', { project: 'RCE', name: 'a.png', blobId: upA['blobId'], sizeBytes: upA['sizeBytes'], mime: upA['mime'] }))
    .json;
  // Caller B re-uploads same bytes while A's attachment exists, then A deletes before B calls POST /api/files.
  const upB = await uploadPng('b.png', raceBytes);
  assert.equal((await apiJson(base, 'DELETE', `files/${string(record(fileA['file'])['id'])}`)).status, 200);
  const attachB = await apiJson(base, 'POST', 'files', {
    project: 'RCE',
    name: 'b.png',
    blobId: upB['blobId'],
    sizeBytes: upB['sizeBytes'],
    mime: upB['mime'],
  });
  assert.equal(attachB.status, 201);
  assert.equal((await fetch(`${base}/api/blobs/${string(upB['blobId'])}`, { headers: auth })).status, 200);

  // Once B also deletes (no remaining upload lease), the blob is GC'd and re-attaching without upload returns 409.
  assert.equal((await apiJson(base, 'DELETE', `files/${string(record(attachB.json['file'])['id'])}`)).status, 200);
  assert.equal((await fetch(`${base}/api/blobs/${string(upB['blobId'])}`, { headers: auth })).status, 404);
  assert.equal((await apiJson(base, 'POST', 'files', { project: 'RCE', name: 'ghost.png', blobId: upB['blobId'] })).status, 409);

  // Orphaned uploads are automatically reclaimed once blobLeaseMs expires.
  const orphanUp = await uploadPng('orphan.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xdd]));
  assert.equal((await fetch(`${base}/api/blobs/${string(orphanUp['blobId'])}`, { headers: auth })).status, 200);
  t.mock.timers.tick(1100);
  assert.equal((await fetch(`${base}/api/blobs/${string(orphanUp['blobId'])}`, { headers: auth })).status, 404);
});
