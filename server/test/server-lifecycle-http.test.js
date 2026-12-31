import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../server.js';
import { bareHost, isTrustedPrivateRequest } from '../trust-auth.js';
import { parse, required, rows, string } from './json-helpers.js';
import { apiJson, auth, jsonBody, keyedWrite, markedState, openServer, rawGet, tempDir, withServer, workspaceData } from './server-harness.js';

await test('sync pushes advance revisions, reject stale pushes with current state, and persist across restart', async () => {
  await using stack = new AsyncDisposableStack();
  const dir = tempDir(stack, 'gr8r-restart-');
  const dataFile = path.join(dir, 'state.sqlite');
  const first = await openServer(stack, { dataFile, distDir: dir });

  assert.deepEqual((await apiJson(first.base, 'GET', 'state')).json, { rev: 0, state: null });
  const push = await apiJson(first.base, 'POST', 'sync', { baseRev: 0, state: markedState('first') });
  assert.equal(push.status, 200);
  assert.equal(push.json['rev'], 1);

  const stale = await apiJson(first.base, 'POST', 'sync', { baseRev: 0, state: markedState('stale') });
  assert.equal(stale.status, 409);
  assert.equal(stale.json['rev'], 1);
  assert.equal(required(rows(workspaceData(stale.json['state'])['tasks'])[0])['title'], 'first');

  const second = await apiJson(first.base, 'POST', 'sync', { baseRev: 1, state: markedState('kept') });
  assert.equal(second.status, 200);
  assert.equal(second.json['rev'], 2);
  await first.close();

  const restarted = await openServer(stack, { dataFile, distDir: dir });
  const snap = (await apiJson(restarted.base, 'GET', 'state')).json;
  assert.equal(snap['rev'], 2);
  assert.equal(required(rows(workspaceData(snap['state'])['tasks'])[0])['title'], 'kept');
});

await test('an unreadable workspace prevents startup instead of starting empty', async () => {
  await using stack = new AsyncDisposableStack();
  const dir = tempDir(stack, 'gr8r-unreadable-');
  const dataFile = path.join(dir, 'state.sqlite');
  const first = await openServer(stack, { dataFile, distDir: dir });
  assert.equal((await apiJson(first.base, 'POST', 'sync', { baseRev: 0, state: markedState('kept') })).status, 200);
  await first.close();
  stack.defer(() => fs.chmodSync(dataFile, 0o600));
  fs.chmodSync(dataFile, 0o000);
  await assert.rejects(
    async () => {
      const unexpected = await startServer({ token: 'secret', dataFile, distDir: dir });
      await unexpected.close();
    },
    { code: 'ERR_SQLITE_ERROR' },
  );
});

await test('listen failures reject and close SQLite, and concurrent/repeated close calls share one shutdown', { timeout: 3000 }, async () => {
  await using stack = new AsyncDisposableStack();
  const active = await openServer(stack);
  for (const [code, port] of /** @type {const} */ ([
    ['ERR_SOCKET_BAD_PORT', -1],
    ['EADDRINUSE', active.port],
  ])) {
    const dataFile = path.join(tempDir(stack), 'state.sqlite');
    await assert.rejects(startServer({ token: 'secret', port, dataFile }), { code });
    assert.ok(fs.existsSync(dataFile));
    assert.ok(!fs.existsSync(`${dataFile}-wal`));
  }

  const closing = active.close();
  assert.equal(active.close(), closing);
  await closing;
  assert.equal(active.close(), closing);
  assert.ok(!fs.existsSync(`${active.dataFile}-wal`));
});

await test('embedded shutdown cancels a stalled keyed POST and its queued duplicate without committing either', { timeout: 8000 }, async t => {
  await using stack = new AsyncDisposableStack();
  const srv = await openServer(stack);
  assert.equal((await keyedWrite(srv.base, 'projects', { name: 'Shutdown test', key: 'STOP' }, 'project')).status, 201);
  const logged = t.mock.method(console, 'error', () => {});
  const task = { project: 'STOP', title: 'Retry after shutdown' };
  const body = JSON.stringify(task);
  const key = 'shutdown';
  const url = `${srv.base}/api/tasks`;
  /** @type {http.RequestOptions} */
  const options = {
    method: 'POST',
    agent: false,
    headers: { ...auth, 'Idempotency-Key': key, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  };
  const stalled = http.request(url, options);
  stack.defer(() => {
    stalled.destroy();
  });
  const stalledReset = once(stalled, 'error');
  const accepted = once(srv.server, 'request');
  stalled.write(body.slice(0, 1));
  await accepted;
  const duplicate = http.request(url, options);
  const duplicateReset = once(duplicate, 'error');
  stack.defer(() => {
    duplicate.destroy();
  });
  /** @type {PromiseWithResolvers<void>} */
  const drained = Promise.withResolvers();
  srv.server.once('request', incoming => incoming.once('end', drained.resolve));
  duplicate.end(body);
  await drained.promise;
  await srv.close();
  for (const reset of [stalledReset, duplicateReset]) {
    /** @type {unknown} */
    const err = (await reset)[0];
    assert.ok(err instanceof Error && 'code' in err);
    assert.equal(err.code, 'ECONNRESET');
  }
  assert.ok(!fs.existsSync(`${srv.dataFile}-wal`));

  const reopened = await openServer(stack, { dataFile: srv.dataFile, distDir: srv.tmp });
  assert.equal((await apiJson(reopened.base, 'GET', 'status')).json['rev'], 1);
  const retry = await keyedWrite(reopened.base, 'tasks', task, key);
  assert.equal(retry.status, 201);
  assert.equal(retry.replay, null);
  assert.deepEqual(await keyedWrite(reopened.base, 'tasks', task, key), { ...retry, replay: 'true' });
  assert.equal((await apiJson(reopened.base, 'GET', 'status')).json['rev'], 2);
  assert.deepEqual(
    logged.mock.calls.map(call => call.arguments),
    [],
  );
});

await test('late GET /api/events during shutdown returns 503 and lets close() complete', { timeout: 5000 }, async () => {
  await using stack = new AsyncDisposableStack();
  const srv = await openServer(stack);
  const sseSock = net.connect(srv.port, '127.0.0.1');
  stack.defer(() => {
    sseSock.destroy();
  });
  await once(sseSock, 'connect');
  // Start GET /api/events headers before close() so the socket is non-idle, then finish headers after shutdown begins.
  sseSock.write('GET /api/events HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  await delay(20);
  const closingPromise = srv.close();
  /** @type {Promise<string>} */
  const sseHeaders = new Promise((resolve, reject) => {
    let raw = '';
    /** @param {Buffer} chunk */
    const onData = chunk => {
      raw += chunk.toString('utf8');
      const idx = raw.indexOf('\r\n\r\n');
      if (idx !== -1) {
        sseSock.off('data', onData);
        resolve(raw.slice(0, idx));
      }
    };
    sseSock.on('data', onData);
    sseSock.once('end', () => resolve(raw));
    sseSock.once('error', reject);
  });
  sseSock.write('Authorization: Bearer secret\r\n\r\n');
  const headers = await sseHeaders;
  assert.match(headers, /^HTTP\/1\.1 503 /);
  assert.match(headers, /connection: close/i);
  await closingPromise;
  assert.equal(srv.server.listening, false);
});

await test('serves built static assets with SPA fallback, HEAD, malformed path 400, and traversal/symlink 403', async () => {
  await using stack = new AsyncDisposableStack();
  const root = tempDir(stack);
  const dist = path.join(root, 'dist');
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(root, 'dist-evil'));
  const secretFile = path.join(root, 'dist-evil', 'x.txt');
  fs.writeFileSync(secretFile, 'outside');
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>gr8r</title>');
  fs.writeFileSync(path.join(dist, 'assets', 'app.js'), 'console.log(1)');
  if (process.platform !== 'win32') {
    fs.symlinkSync(secretFile, path.join(dist, 'leak.txt'));
  }

  const { base, port } = await openServer(stack, { distDir: dist });
  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  assert.equal(index.headers.get('cache-control'), 'no-store');
  assert.match(await index.text(), /gr8r/);

  const asset = await fetch(`${base}/assets/app.js`);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.match(await (await fetch(`${base}/anything/else`)).text(), /gr8r/);
  assert.equal((await fetch(`${base}/`, { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(`${base}/assets/app.js`, { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(`${base}/assets/missing.js`)).status, 404);
  assert.equal((await fetch(`${base}/missing.js`)).status, 404);
  assert.equal((await fetch(`${base}/%2e%2e%2fdist-evil/x.txt`)).status, 403);
  assert.equal((await fetch(`${base}/index%00.html`)).status, 400);
  assert.equal((await fetch(`${base}/%`)).status, 400);
  if (process.platform !== 'win32') {
    assert.equal((await fetch(`${base}/leak.txt`)).status, 403);
  }

  /** @type {string} */
  const raw = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    stack.defer(() => {
      sock.destroy();
    });
    let data = '';
    sock.on('data', (/** @type {Buffer} */ c) => {
      data += c.toString();
    });
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
  });
  assert.match(raw, /^HTTP\/1\.1 400/);
  assert.match(await (await fetch(`${base}/`)).text(), /gr8r/);
});

await test('streams revision events over GET /api/events, skips no-op claims, and clears ping intervals on close()', async t => {
  await using stack = new AsyncDisposableStack();
  /** @type {ReturnType<typeof setInterval>[]} */
  const cleared = [];
  /** @type {ReturnType<typeof setInterval>[]} */
  const created = [];
  const origSet = globalThis.setInterval;
  const origClear = globalThis.clearInterval;
  t.mock.method(globalThis, 'setInterval', (/** @type {() => void} */ fn, /** @type {number} */ ms) => {
    const handle = origSet(fn, ms);
    created.push(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearInterval', (/** @type {ReturnType<typeof setInterval>} */ handle) => {
    cleared.push(handle);
    origClear(handle);
  });

  const srv = await openServer(stack);
  assert.equal((await fetch(`${srv.base}/api/events`)).status, 401);

  const ctrl = new AbortController();
  stack.defer(() => ctrl.abort());
  const streamRes = await fetch(`${srv.base}/api/events`, { headers: auth, signal: ctrl.signal });
  assert.equal(streamRes.status, 200);
  assert.match(required(streamRes.headers.get('content-type')), /^text\/event-stream/);

  const reader = required(streamRes.body).getReader();
  const dec = new TextDecoder();
  let buf = '';
  const nextRev = async () => {
    for (;;) {
      const idx = buf.indexOf('\n\n');
      if (idx !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = frame.split('\n').find(l => l.startsWith('data:'));
        if (dataLine !== undefined) {
          return parse(dataLine.slice(5).trim())['rev'];
        }
      }
      const chunk = await reader.read();
      if (chunk.done) {
        throw new Error('SSE stream ended unexpectedly');
      }
      assert.ok(chunk.value instanceof Uint8Array);
      buf += dec.decode(chunk.value, { stream: true }).replace(/\r/g, '');
    }
  };

  assert.equal(await nextRev(), 0);
  assert.equal(created.length, 1);

  await apiJson(srv.base, 'POST', 'projects', { name: 'Live SSE', key: 'SSE' });
  assert.equal(await nextRev(), 1);
  await apiJson(srv.base, 'POST', 'tasks', { project: 'SSE', title: 'Instant tab update' });
  assert.equal(await nextRev(), 2);

  // Idempotent re-claim skips commitState and emits no SSE rev frame.
  await apiJson(srv.base, 'POST', 'tasks/SSE-201/claim', {}, { 'x-gr8r-agent': 'pi:sse-worker' });
  assert.equal(await nextRev(), 3);
  const noopClaim = await apiJson(srv.base, 'POST', 'tasks/SSE-201/claim', {}, { 'x-gr8r-agent': 'pi:sse-worker' });
  assert.equal(noopClaim.json['rev'], 3);
  await apiJson(srv.base, 'POST', 'tasks', { project: 'SSE', title: 'After noop claim' });
  assert.equal(await nextRev(), 4);

  await srv.close();
  assert.ok(cleared.includes(required(created[0])), 'expected SSE ping interval to be cleared during close()');
  await reader.cancel();
});

await test('gates /api/config token bootstrap to loopback and private Tailscale routes, enforces auth, and verifies tokens via /api/auth', async t => {
  const { port, base } = await withServer(t);

  assert.equal((await fetch(`${base}/api/state`)).status, 401);
  assert.equal((await fetch(`${base}/api/state`, { headers: { authorization: 'Bearer wrong' } })).status, 401);

  const loopbackCfg = await fetch(`${base}/api/config`);
  assert.equal(loopbackCfg.status, 200);
  assert.equal(loopbackCfg.headers.get('cache-control'), 'no-store');
  assert.equal((await jsonBody(loopbackCfg))['token'], 'secret');

  const expectedBootstrapped = { token: 'secret', authRequired: false, idempotencyKeys: true, idempotencyReplayOnly: true };
  const expectedDenied = { token: null, authRequired: true, idempotencyKeys: true, idempotencyReplayOnly: true };

  // Private Tailscale Serve IPv4 CGNAT and IPv6 ULA routes receive bootstrap token.
  for (const xff of ['100.101.102.103', 'fd7a:115c:a1e0::1234']) {
    const res = await rawGet(port, '/api/config', {
      host: 'm1-mbp.tail854973.ts.net:8443',
      'tailscale-user-login': 'mitchfultz@gmail.com',
      'x-forwarded-for': xff,
      'x-forwarded-host': 'm1-mbp.tail854973.ts.net:8443',
    });
    assert.deepEqual(res.json, expectedBootstrapped);
  }

  // Public exposure vectors withhold the token unless authenticated.
  /** @type {Record<string, string>[]} */
  const deniedVectors = [
    { host: 'm1-mbp.tail854973.ts.net:8443', 'x-forwarded-for': '100.101.102.103' },
    { host: 'm1-mbp.tail854973.ts.net', 'tailscale-funnel-request': '?1', 'x-forwarded-for': '203.0.113.9' },
    { host: 'gr8r.example.com', 'tailscale-user-login': 'spoof@example.com', 'x-forwarded-for': '203.0.113.9' },
    { host: 'gr8r.example.com', 'cf-connecting-ip': '100.96.1.2', 'x-forwarded-for': '100.96.1.2', 'tailscale-user-login': 'attacker@example.com' },
    { host: 'gr8r.example.com', 'x-forwarded-for': '100.96.1.2', 'tailscale-user-login': 'attacker@example.com' },
    { host: 'gr8r.example.com', 'cf-connecting-ip': '203.0.113.9' },
    { host: `127.0.0.1:${String(port)}`, 'x-forwarded-for': '203.0.113.9' },
    { host: `127.0.0.1:${String(port)}`, 'x-real-ip': '198.51.100.4' },
    { host: 'gr8r.example.com' },
    { host: `127.0.0.1:${String(port)}`, 'x-forwarded-host': 'gr8r.example.com' },
    { host: `127.0.0.1:${String(port)}`, forwarded: 'for=203.0.113.9;proto=https' },
    { host: `127.0.0.1:${String(port)}`, forwarded: 'proto=https;host=gr8r.example.com' },
  ];
  for (const headers of deniedVectors) {
    const denied = await rawGet(port, '/api/config', headers);
    assert.equal(denied.status, 200);
    assert.deepEqual(denied.json, expectedDenied);
  }
  assert.deepEqual((await rawGet(port, '/api/config', { host: 'gr8r.example.com', authorization: 'Bearer secret' })).json, expectedBootstrapped);

  assert.equal(
    (await fetch(`${base}/api/auth`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'wrong' }) })).status,
    401,
  );
  const okAuth = await fetch(`${base}/api/auth`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'secret' }),
  });
  assert.equal(okAuth.status, 200);
  assert.deepEqual(await jsonBody(okAuth), { ok: true });

  const strict = await withServer(t, { trustBootstrap: 'none' });
  assert.deepEqual(await jsonBody(await fetch(`${strict.base}/api/config`)), expectedDenied);
});

await test('isTrustedPrivateRequest rejects array or empty PUBLIC_EDGE_HEADERS and validates IPv6 hosts strictly', () => {
  const baseReq = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:4180' } };
  assert.equal(isTrustedPrivateRequest(baseReq), true);
  assert.equal(isTrustedPrivateRequest({ ...baseReq, headers: { host: '127.0.0.1:4180', 'cf-ray': '' } }), false);
  assert.equal(isTrustedPrivateRequest({ ...baseReq, headers: { host: '127.0.0.1:4180', 'cf-connecting-ip': ['', '203.0.113.9'] } }), false);
  assert.equal(isTrustedPrivateRequest({ ...baseReq, headers: { host: '127.0.0.1:4180', 'tailscale-funnel-request': '' } }), false);
  assert.equal(
    isTrustedPrivateRequest({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: 'node.tail123.ts.net', 'tailscale-user-login': 'user@example.com', 'x-forwarded-for': ['100.64.0.1', '203.0.113.5'] },
    }),
    false,
  );
  assert.equal(bareHost('[::1]:4180'), '::1');
  assert.equal(bareHost('::1'), '::1');
  assert.equal(bareHost('fd7a:115c:a1e0::1'), 'fd7a:115c:a1e0::1');
  assert.equal(bareHost('[::1'), '');
  assert.equal(bareHost(['127.0.0.1:4180', 'evil.example.com']), '');
  assert.equal(isTrustedPrivateRequest({ socket: { remoteAddress: '::1' }, headers: { host: '::1' } }), true);
  assert.equal(isTrustedPrivateRequest({ socket: { remoteAddress: '::1' }, headers: { host: '[::1' } }), false);
});

await test('oversized JSON requests return 413 cleanly on /api/sync, /api/webhooks/github, and /api/auth', async t => {
  const { base } = await withServer(t, { webhookSecret: 'whsec_test' });
  const big = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61);
  for (const endpoint of ['/api/sync', '/api/webhooks/github', '/api/auth']) {
    const res = await fetch(base + endpoint, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: big,
    });
    assert.equal(res.status, 413, endpoint);
    assert.match(string((await jsonBody(res))['error']), /10 MB/);
  }
});
