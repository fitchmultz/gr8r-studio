import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDefaultState } from '../../src/core/domain/base.js';
import { resolveUploadNameAndMime } from '../blobs.js';
import { startServer } from '../server.js';
import { SqliteWorkspaceStore } from '../store-sqlite.js';
import { numeric, parse, record, required, rows, string } from './json-helpers.js';
import { auth, jsonBody, sqliteDir, storedState, withServer, workspaceData } from './server-harness.js';

await test('blob GET and HEAD share size and ETag; conditional GET skips the body', async t => {
  const { base } = await withServer(t);
  const bytes = Buffer.alloc(100_000, 21);
  const { blobId } = await jsonBody(await fetch(base + '/api/blobs', { method: 'POST', headers: { ...auth, 'content-type': 'image/png' }, body: bytes }));
  assert.ok(typeof blobId === 'string');
  const url = base + '/api/blobs/' + blobId;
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
});

await test('only changed blob reference counts touch metadata, consuming leases and releasing the last reference', async t => {
  const { base, tmp } = await withServer(t, { blobDeleteGraceMs: 0 });
  const upload = () => fetch(base + '/api/blobs', { method: 'POST', headers: auth, body: 'hello' }).then(jsonBody);
  const { blobId } = await upload();
  assert.ok(typeof blobId === 'string');
  await upload();
  const file = path.join(tmp, 'blobs', blobId);
  const meta = () => parse(fs.readFileSync(file + '.json', 'utf8'));
  /** @param {unknown} files */
  const patch = async files => {
    const r = await fetch(base + '/api/workspace', { method: 'PATCH', headers: auth, body: JSON.stringify({ patch: { files } }) });
    assert.equal(r.status, 200);
  };
  const initial = createDefaultState();
  initial.data.files = [{ id: 'one', blobId }];
  assert.equal((await fetch(base + '/api/sync', { method: 'POST', headers: auth, body: JSON.stringify({ baseRev: 0, state: initial }) })).status, 200);
  assert.equal(meta()['pending'], false);
  const leases = meta()['leases'];
  assert.ok(Array.isArray(leases));
  assert.equal(leases.length, 1);
  const read = t.mock.method(fs, 'readFileSync');
  assert.equal((await fetch(base + '/api/tasks/t1', { method: 'PATCH', headers: auth, body: JSON.stringify({ title: 'Edited' }) })).status, 200);
  assert.equal(read.mock.calls.filter(call => call.arguments[0] === file + '.json').length, 0);
  await patch({ created: [{ id: 'two', blobId }] });
  assert.deepEqual(meta()['leases'], []);
  await patch({ deleted: ['one'] });
  assert.ok(fs.existsSync(file));
  await patch({ deleted: ['two'] });
  assert.ok(!fs.existsSync(file));
});

await test('blob MIME validation covers uploads, stored metadata and duplicate uploads', async t => {
  const { base, tmp } = await withServer(t);
  /** @param {string} type */
  const upload = type => fetch(`${base}/api/blobs`, { method: 'POST', headers: { ...auth, 'content-type': type }, body: 'hello' }).then(jsonBody);
  const { blobId, mime } = await upload('invalid type');
  assert.ok(typeof blobId === 'string');
  const metadata = path.join(tmp, 'blobs', `${blobId}.json`);
  const read = () => parse(fs.readFileSync(metadata, 'utf8'));
  assert.equal(mime, 'application/octet-stream');
  assert.equal(read()['mime'], mime);
  fs.writeFileSync(metadata, JSON.stringify({ ...read(), mime: 'text/plain;\r\ncharset=utf-8' }));
  const get = await fetch(`${base}/api/blobs/${blobId}`, { headers: auth });
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('content-type'), mime);
  await upload('text/plain; charset=utf-8');
  assert.equal(read()['mime'], 'text/plain; charset=utf-8');
});

for (const file of ['blob', 'metadata']) {
  await test(`a failed ${file} rename leaves no temporary files`, async t => {
    const { base, tmp } = await withServer(t);
    const dir = path.join(tmp, 'blobs');
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (/** @type {string} */ src, /** @type {string} */ dest) => {
      if (dest.endsWith('.json') === (file === 'metadata')) {
        throw new Error('rename failed');
      }
      rename(src, dest);
    });
    const response = await fetch(`${base}/api/blobs`, { method: 'POST', headers: auth, body: 'hello' });
    assert.equal(response.status, 500);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

await test('startup sweeps abandoned blob and metadata temporary files', async t => {
  const root = sqliteDir(t);
  const dir = path.join(root, 'blobs');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(dir, 'keep.tmp'));
  for (const name of ['blob.tmp', 'blob.json.123.456.tmp', 'keep.json']) {
    fs.writeFileSync(path.join(dir, name), '');
  }
  const srv = await startServer({ token: 'secret', dataFile: path.join(root, 'state.sqlite') });
  await srv.close();
  assert.deepEqual(fs.readdirSync(dir).sort(), ['keep.json', 'keep.tmp']);
});

await test('legacy SQLite tasks with malformed attachment containers do not block subsequent writes', async t => {
  const dataFile = path.join(sqliteDir(t), 'state.sqlite');
  const store = new SqliteWorkspaceStore(dataFile);
  try {
    const seed = createDefaultState();
    store.commit(seed, { rev: 0, state: null });
    const corrupt = store.db.prepare("UPDATE tasks SET json = json_set(json, '$.attachments', json('{}')) WHERE id = ?");
    assert.equal(corrupt.run(required(seed.data.tasks[0]).id).changes, 1);
  } finally {
    store.close();
  }

  const srv = await startServer({ token: 'secret', dataFile });
  try {
    const base = `http://127.0.0.1:${String(srv.port)}`;
    const snapshot = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
    assert.deepEqual(required(rows(workspaceData(snapshot['state'])['tasks'])[0])['attachments'], {});
    const write = await fetch(base + '/api/projects', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Still Writable', key: 'SWR' }),
    });
    assert.equal(write.status, 201);
  } finally {
    await srv.close();
  }
});

await test('/api/blobs enforces auth, cookie-backed <img> reads, CSP sandbox, and attachment disposition for unsafe types', async t => {
  const maxBlobBytes = 64 * 1024;
  const { base } = await withServer(t, { trustBootstrap: 'none', maxBlobBytes });

  // Unauthenticated upload and read are rejected when trustBootstrap=none.
  assert.equal((await fetch(base + '/api/blobs', { method: 'POST', body: Buffer.from('abc') })).status, 401);
  assert.equal((await fetch(base + '/api/blobs/' + 'a'.repeat(64))).status, 401);

  // Upload PNG and SVG with Bearer token.
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const upPng = await fetch(base + '/api/blobs', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'shot.png' },
    body: pngBytes,
  });
  assert.equal(upPng.status, 201);
  const pngMeta = await jsonBody(upPng);

  const upSvg = await fetch(base + '/api/blobs', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'image/svg+xml', 'x-file-name': 'evil.svg' },
    body: Buffer.from('<svg onload="alert(1)"/>'),
  });
  assert.equal(upSvg.status, 201);
  const svgMeta = await jsonBody(upSvg);

  // Sign in via POST /api/auth to receive HttpOnly gr8r_blob cookie for browser <img> tags.
  const authRes = await fetch(base + '/api/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'secret' }),
  });
  const setCookie = authRes.headers.get('set-cookie') ?? '';
  const cookiePair = required(setCookie.split(';')[0]);
  assert.match(cookiePair, /^gr8r_blob=[0-9a-f]{64}$/);

  // PNG serves inline with sandbox CSP via cookie alone (no Authorization header).
  const getPng = await fetch(base + string(pngMeta['url']), { headers: { cookie: cookiePair } });
  assert.equal(getPng.status, 200);
  assert.match(getPng.headers.get('content-disposition') ?? '', /^inline; filename="shot\.png"$/);
  assert.match(getPng.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.deepEqual(Buffer.from(await getPng.arrayBuffer()), pngBytes);

  // SVG is forced to Content-Disposition: attachment to prevent active content execution.
  const getSvg = await fetch(base + string(svgMeta['url']), { headers: { cookie: cookiePair } });
  assert.equal(getSvg.status, 200);
  assert.match(getSvg.headers.get('content-disposition') ?? '', /^attachment; filename="evil\.svg"$/);

  // Non-ASCII filenames serve 200 with RFC 5987 filename* without throwing ERR_INVALID_CHAR.
  const upUni = await fetch(base + '/api/blobs', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'image/png', 'x-file-name': encodeURIComponent('Übersicht 🙂.png') },
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]),
  });
  assert.equal(upUni.status, 201);
  const uniMeta = await jsonBody(upUni);
  const getUni = await fetch(base + `/api/blobs/${string(uniMeta['blobId'])}`, { headers: { cookie: cookiePair } });
  assert.equal(getUni.status, 200);
  assert.match(getUni.headers.get('content-disposition') ?? '', /filename\*=UTF-8''%C3%9Cbersicht%20%F0%9F%99%82\.png/);

  // Identical bytes uploaded under two different names/MIMEs preserve both sidecar fallback and per-attachment URLs.
  const sharedBytes = Buffer.from('%PDF-1.4 shared payload');
  const upFirst = await jsonBody(
    await fetch(base + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/pdf', 'x-file-name': 'spec.pdf' },
      body: sharedBytes,
    }),
  );
  const upSecond = await jsonBody(
    await fetch(base + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'text/plain', 'x-file-name': 'notes.txt' },
      body: sharedBytes,
    }),
  );
  assert.equal(upFirst['blobId'], upSecond['blobId']);
  const bareFirst = await fetch(base + `/api/blobs/${string(upFirst['blobId'])}`, { headers: auth });
  assert.equal(bareFirst.headers.get('content-type'), 'application/pdf');
  assert.match(bareFirst.headers.get('content-disposition') ?? '', /filename="spec\.pdf"/);
  const secondByUrl = await fetch(base + string(upSecond['url']), { headers: auth });
  assert.equal(secondByUrl.headers.get('content-type'), 'text/plain');
  assert.match(secondByUrl.headers.get('content-disposition') ?? '', /filename="notes\.txt"/);

  // Malformed percent-encoding returns 400 cleanly without throwing URIError.
  assert.equal((await fetch(base + '/api/blobs/%E0%A4%A', { headers: auth })).status, 400);

  // Oversized uploads return a clean 413 JSON error instead of ECONNRESET.
  const tooBig = await fetch(base + '/api/blobs', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/octet-stream', 'x-file-name': 'oversized.bin' },
    body: Buffer.alloc(maxBlobBytes + 1, 0x61),
  });
  assert.equal(tooBig.status, 413);
  assert.deepEqual(await jsonBody(tooBig), { error: `Blob exceeds ${String(maxBlobBytes)} bytes limit` });

  // Concurrent content-addressed re-upload + delete preserves the in-flight upload lease until attached, and rejects missing blobIds.
  await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Race Test', key: 'RCE' }),
  });
  const raceBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb, 0xcc]);
  const upA = await jsonBody(
    await fetch(base + '/api/blobs', { method: 'POST', headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'a.png' }, body: raceBytes }),
  );
  const fileA = await jsonBody(
    await fetch(base + '/api/files', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'RCE', name: 'a.png', blobId: upA['blobId'], sizeBytes: upA['sizeBytes'], mime: upA['mime'] }),
    }),
  );
  // Caller B re-uploads same bytes while A's attachment exists, then A deletes before B calls POST /api/files.
  const upB = await jsonBody(
    await fetch(base + '/api/blobs', { method: 'POST', headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'b.png' }, body: raceBytes }),
  );
  await fetch(base + `/api/files/${string(record(fileA['file'])['id'])}`, { method: 'DELETE', headers: auth });
  const attachB = await fetch(base + '/api/files', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'RCE', name: 'b.png', blobId: upB['blobId'], sizeBytes: upB['sizeBytes'], mime: upB['mime'] }),
  });
  assert.equal(attachB.status, 201);
  const fileB = await jsonBody(attachB);
  assert.equal((await fetch(base + `/api/blobs/${string(upB['blobId'])}`, { headers: auth })).status, 200);
  // Once B also deletes (no remaining upload lease), the blob is GC'd and re-attaching without upload returns 409.
  await fetch(base + `/api/files/${string(record(fileB['file'])['id'])}`, { method: 'DELETE', headers: auth });
  assert.equal((await fetch(base + `/api/blobs/${string(upB['blobId'])}`, { headers: auth })).status, 404);
  const missingBlobAttach = await fetch(base + '/api/files', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'RCE', name: 'ghost.png', blobId: upB['blobId'] }),
  });
  assert.equal(missingBlobAttach.status, 409);

  // Neither malformed container can replace the saved state or poison subsequent writes.
  const cur = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
  const badFilesState = structuredClone(cur['state']);
  workspaceData(badFilesState)['files'] = {};
  assert.equal(
    (
      await fetch(base + '/api/sync', {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ baseRev: cur['rev'], state: badFilesState }),
      })
    ).status,
    400,
  );
  const malformedAttachmentsState = structuredClone(cur['state']);
  workspaceData(malformedAttachmentsState)['tasks'] = [{ id: 't_bad', title: 'Bad container', attachments: {} }];
  const syncBad = await fetch(base + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: cur['rev'], state: malformedAttachmentsState }),
  });
  assert.equal(syncBad.status, 400);
  assert.deepEqual(await jsonBody(await fetch(base + '/api/state', { headers: auth })), cur);
  const afterBadProj = await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Still Writable', key: 'SWR' }),
  });
  assert.equal(afterBadProj.status, 201);

  // Orphaned POST /api/blobs uploads are automatically reclaimed once blobLeaseMs expires.
  const shortLease = await withServer(t, { trustBootstrap: 'none', blobLeaseMs: 250 });
  const orphanUp = await jsonBody(
    await fetch(shortLease.base + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'orphan.png' },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xdd]),
    }),
  );
  assert.equal((await fetch(shortLease.base + `/api/blobs/${string(orphanUp['blobId'])}`, { headers: auth })).status, 200);
  await delay(330);
  assert.equal((await fetch(shortLease.base + `/api/blobs/${string(orphanUp['blobId'])}`, { headers: auth })).status, 404);

  // Restarting the server before an in-flight upload is attached preserves its lease across restart, while missing-blob workspace patches return 409.
  const restartDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-restart-'));
  t.after(() => fs.rmSync(restartDir, { recursive: true, force: true }));
  const dataFile = path.join(restartDir, 'state.sqlite');
  const distDir = path.join(restartDir, 'dist');
  fs.mkdirSync(distDir);
  const srv1 = await startServer({ port: 0, token: 'secret', dataFile, distDir, trustBootstrap: 'none', blobLeaseMs: 250 });
  t.after(() => srv1.close());
  const base1 = `http://127.0.0.1:${String(srv1.port)}`;
  const pRes = await jsonBody(
    await fetch(base1 + '/api/projects', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Restart Safe', key: 'RST' }),
    }),
  );
  const tRes = await jsonBody(
    await fetch(base1 + '/api/tasks', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'RST', title: 'Initial title' }),
    }),
  );
  const preRestartUp = await jsonBody(
    await fetch(base1 + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'survive.png' },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xee, 0xff]),
    }),
  );
  await srv1.close();

  const srv2 = await startServer({ port: 0, token: 'secret', dataFile, distDir, trustBootstrap: 'none', blobLeaseMs: 250 });
  t.after(() => srv2.close());
  const base2 = `http://127.0.0.1:${String(srv2.port)}`;
  // Uppercase/padded blobId in PATCH /api/workspace is normalized and protected from lease GC.
  const patchOk = await fetch(base2 + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      baseRev: tRes['rev'],
      patch: {
        files: {
          created: [
            {
              id: 'f_survive',
              name: 'survive.png',
              project: string(record(pRes['project'])['id']),
              blobId: `  ${string(preRestartUp['blobId']).toUpperCase()}  `,
              mime: 'image/png',
              sizeBytes: 6,
            },
          ],
        },
      },
    }),
  });
  assert.equal(patchOk.status, 200);
  await delay(300);
  assert.equal((await fetch(base2 + `/api/blobs/${string(preRestartUp['blobId'])}`, { headers: auth })).status, 200);

  // PATCH /api/workspace with a missing blob + an unrelated task edit preserves the task edit and strips only the dead attachment.
  const patchMissingBlob = await fetch(base2 + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      baseRev: numeric(tRes['rev']) + 1,
      patch: {
        tasks: {
          updated: {
            [string(record(tRes['task'])['id'])]: { fields: { set: { title: 'LOCAL UNSYNCED EDIT' } } },
          },
        },
        files: {
          created: [
            { id: 'f_missing', name: 'missing.png', project: string(record(pRes['project'])['id']), blobId: 'A'.repeat(64), mime: 'image/png', sizeBytes: 6 },
          ],
        },
      },
    }),
  });
  assert.equal(patchMissingBlob.status, 200);
  const patchMissingJson = await jsonBody(patchMissingBlob);
  assert.deepEqual(patchMissingJson['state'], storedState(dataFile));
  assert.equal(patchMissingJson['merged'], true);
  assert.deepEqual(patchMissingJson['droppedFiles'], ['missing.png']);
  assert.equal(required(patchMissingJson['state'].data.tasks.find(x => x.id === string(record(tRes['task'])['id']))).title, 'LOCAL UNSYNCED EDIT');
  assert.equal(
    patchMissingJson['state'].data.files.some(f => f.id === 'f_missing'),
    false,
  );

  // SQLite state loss + restart preserves surviving blobs for browser POST /api/sync re-seed, while stripping missing rev-0 blob refs.
  const savedClientState = structuredClone(patchMissingJson['state']);
  savedClientState.data.files.push({ id: 'f_dead_sync', name: 'dead-sync.png', project: string(record(pRes['project'])['id']), blobId: 'b'.repeat(64) });
  await srv2.close();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(dataFile + suffix, { force: true });
  }
  await delay(80);

  const srv3 = await startServer({ port: 0, token: 'secret', dataFile, distDir, trustBootstrap: 'none', blobLeaseMs: 80 });
  t.after(() => srv3.close());
  const base3 = `http://127.0.0.1:${String(srv3.port)}`;
  await delay(110);
  // Even an intervening domain mutation + another server restart after SQLite state loss does not wipe settled blobs before /api/sync re-seeds.
  const interveningProj = await jsonBody(
    await fetch(base3 + '/api/projects', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Intervening CLI Write', key: 'INT' }),
    }),
  );
  assert.equal((await fetch(base3 + `/api/blobs/${string(preRestartUp['blobId'])}`, { headers: auth })).status, 200);
  await srv3.close();
  await delay(80);

  const srv4 = await startServer({ port: 0, token: 'secret', dataFile, distDir, trustBootstrap: 'none', blobLeaseMs: 80 });
  t.after(() => srv4.close());
  const base4 = `http://127.0.0.1:${String(srv4.port)}`;
  assert.equal((await fetch(base4 + `/api/blobs/${string(preRestartUp['blobId'])}`, { headers: auth })).status, 200);
  const reseed = await fetch(base4 + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: interveningProj['rev'], state: savedClientState }),
  });
  assert.equal(reseed.status, 200);
  const reseedJson = await jsonBody(reseed);
  assert.deepEqual(reseedJson['state'], storedState(dataFile));
  assert.deepEqual(reseedJson['droppedFiles'], ['dead-sync.png']);
  assert.equal(
    reseedJson['state'].data.files.some(f => f.id === 'f_survive'),
    true,
  );
  assert.equal(
    reseedJson['state'].data.files.some(f => f.id === 'f_dead_sync'),
    false,
  );
  assert.equal((await fetch(base4 + `/api/blobs/${string(preRestartUp['blobId'])}`, { headers: auth })).status, 200);

  // Deleting a file/task hides GET /api/blobs/:sha immediately (404), restores cleanly on Undo within blobDeleteGraceMs, and unlinks from disk after grace expiry.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const undoSrv = await withServer(t, { trustBootstrap: 'none', blobLeaseMs: 120, blobDeleteGraceMs: 80 });
  const undoProj = await jsonBody(
    await fetch(undoSrv.base + '/api/projects', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Undo Project', key: 'UND' }),
    }),
  );
  const undoBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x77, 0x88]);
  const undoUp = await jsonBody(
    await fetch(undoSrv.base + '/api/blobs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-file-name': 'undo.png' },
      body: undoBytes,
    }),
  );
  const undoFile = await jsonBody(
    await fetch(undoSrv.base + '/api/files', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'UND', name: 'undo.png', blobId: undoUp['blobId'], sizeBytes: 6, mime: 'image/png' }),
    }),
  );
  const beforeDelSnap = await jsonBody(await fetch(undoSrv.base + '/api/state', { headers: auth }));
  const delPatch = await fetch(undoSrv.base + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: beforeDelSnap['rev'], patch: { files: { deleted: [string(record(undoFile['file'])['id'])] } } }),
  });
  assert.equal(delPatch.status, 200);
  assert.equal((await fetch(undoSrv.base + `/api/blobs/${string(undoUp['blobId'])}`, { headers: auth })).status, 404);

  // A full sync must respect the same Undo window as an incremental patch.
  const deleted = await jsonBody(await fetch(undoSrv.base + '/api/state', { headers: auth }));
  const sync = await fetch(undoSrv.base + '/api/sync', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ baseRev: deleted['rev'], state: deleted['state'] }),
  });
  assert.equal(sync.status, 200);
  const restorePatch = await fetch(undoSrv.base + '/api/workspace', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      baseRev: (await jsonBody(sync))['rev'],
      patch: { files: { created: [required(rows(workspaceData(beforeDelSnap['state'])['files'])[0])] } },
    }),
  });
  assert.equal(restorePatch.status, 200);
  const restoreJson = await jsonBody(restorePatch);
  assert.equal(restoreJson['droppedFiles'], undefined);
  const restored = await fetch(undoSrv.base + `/api/blobs/${string(undoUp['blobId'])}`, { headers: auth });
  assert.equal(restored.status, 200);
  assert.deepEqual(Buffer.from(await restored.arrayBuffer()), undoBytes);

  await fetch(undoSrv.base + `/api/files/${string(record(undoFile['file'])['id'])}`, { method: 'DELETE', headers: auth });
  t.mock.timers.tick(130);
  assert.equal(fs.existsSync(path.join(path.dirname(undoSrv.dataFile), 'blobs', string(undoUp['blobId']))), false);
  assert.ok(string(record(undoProj['project'])['id']).length > 0);
});

await test('startup sweeps orphan 64-hex blob metadata files and upload names strip control characters', async t => {
  assert.deepEqual(resolveUploadNameAndMime('%00%0d%0a', null, 'application/octet-stream'), { name: 'attachment.bin', mime: 'application/octet-stream' });
  assert.deepEqual(resolveUploadNameAndMime('shot%0d%0a.png', null, 'application/octet-stream'), { name: 'shot.png', mime: 'image/png' });
  const root = sqliteDir(t);
  const dir = path.join(root, 'blobs');
  fs.mkdirSync(dir);
  const orphanMeta = `${'f'.repeat(64)}.json`;
  fs.writeFileSync(path.join(dir, orphanMeta), '{"mime":"image/png"}');
  const srv = await startServer({ token: 'secret', dataFile: path.join(root, 'state.sqlite') });
  await srv.close();
  assert.equal(fs.existsSync(path.join(dir, orphanMeta)), false);
});
