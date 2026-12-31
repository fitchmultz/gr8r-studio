import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createDefaultState } from '../../src/core/domain/base.js';
import { startServer } from '../server.js';
import { WORKSPACE_TABLES } from '../sqlite-deltas.js';
import { bareHost, isTrustedPrivateRequest } from '../trust-auth.js';
import { parse, required, rows, string } from './json-helpers.js';
import { auth, boundPort, jsonBody, keyedWrite, markedState, rawGet, sqliteDir, startStandaloneServer, withServer, workspaceData } from './server-harness.js';

await test('rejects requests without a valid token', async t => {
  const { base } = await withServer(t);
  assert.equal((await fetch(base + '/api/state')).status, 401);
  assert.equal((await fetch(base + '/api/state', { headers: { authorization: 'Bearer wrong' } })).status, 401);
});

await test('serves the runtime token to unauthenticated clients', async t => {
  const { base } = await withServer(t);
  const r = await fetch(base + '/api/config');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal((await jsonBody(r))['token'], 'secret');
});

await test('a fresh server starts empty', async t => {
  const { base } = await withServer(t);
  const j = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
  assert.deepEqual(j, { rev: 0, state: null });
});

await test('accepts a push at the current revision and returns the next one', async t => {
  const { base } = await withServer(t);
  const push = await fetch(base + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 0, state: markedState('first') }),
  });
  assert.equal(push.status, 200);
  assert.equal((await jsonBody(push))['rev'], 1);
  const j = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
  assert.equal(j['rev'], 1);
  assert.equal(required(rows(workspaceData(j['state'])['tasks'])[0])['title'], 'first');
});

await test('a failed disk write keeps the last saved state and revision', async t => {
  const { base, dataFile } = await withServer(t);
  /** @param {number} baseRev @param {string} title */
  const send = (baseRev, title) =>
    fetch(base + '/api/sync', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ baseRev, state: markedState(title) }),
    });
  assert.equal((await send(0, 'saved')).status, 200);
  const db = new DatabaseSync(dataFile);
  try {
    db.exec("CREATE TRIGGER fail_sync BEFORE INSERT ON rev_log BEGIN SELECT RAISE(ABORT,'disk write failed'); END");
    assert.equal((await send(1, 'not saved')).status, 500);
    const current = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
    assert.deepEqual(current, { rev: 1, state: markedState('saved') });
    db.exec('DROP TRIGGER fail_sync');
  } finally {
    db.close();
  }
  assert.equal((await send(1, 'retried')).status, 200);
  assert.equal((await jsonBody(await fetch(base + '/api/state', { headers: auth })))['rev'], 2);
});

await test('an unreadable workspace prevents startup instead of starting empty', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-unreadable-'));
  const dataFile = path.join(tmp, 'state.sqlite');
  const first = await startServer({ token: 'secret', dataFile, distDir: tmp });
  try {
    assert.equal(
      (
        await fetch(`http://127.0.0.1:${String(first.port)}/api/sync`, {
          method: 'POST',
          headers: { ...auth, 'content-type': 'application/json' },
          body: JSON.stringify({ baseRev: 0, state: markedState('kept') }),
        })
      ).status,
      200,
    );
    await first.close();
    fs.chmodSync(dataFile, 0o000);
    await assert.rejects(
      async () => {
        const unexpected = await startServer({ token: 'secret', dataFile, distDir: tmp });
        await unexpected.close();
      },
      { code: 'ERR_SQLITE_ERROR' },
    );
  } finally {
    fs.chmodSync(dataFile, 0o600);
    if (first.server.listening) {
      await first.close();
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('rejects a stale push with the current state', async t => {
  const { base } = await withServer(t);
  /** @param {unknown} body */
  const send = body => fetch(base + '/api/sync', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await send({ baseRev: 0, state: markedState('first') });
  const stale = await send({ baseRev: 0, state: markedState('stale') });
  assert.equal(stale.status, 409);
  const j = await jsonBody(stale);
  assert.equal(j['rev'], 1);
  assert.equal(required(rows(workspaceData(j['state'])['tasks'])[0])['title'], 'first');
  const ok = await send({ baseRev: 1, state: markedState('second') });
  assert.equal((await jsonBody(ok))['rev'], 2);
});

await test('rejects a malformed state and preserves existing rows and revision across restart', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-malformed-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dataFile = path.join(tmp, 'state.sqlite');
  let srv = await startServer({ token: 'secret', dataFile, distDir: tmp });
  try {
    const base = `http://127.0.0.1:${String(srv.port)}`;
    /** @param {unknown} body */
    const postSync = body =>
      fetch(base + '/api/sync', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await postSync({ baseRev: 0, state: { data: {} } })).status, 400);
    const seed = createDefaultState();
    assert.equal((await postSync({ baseRev: 0, state: seed })).status, 200);
    const before = await jsonBody(await fetch(base + '/api/state', { headers: auth }));
    const badProjects = structuredClone(before['state']);
    workspaceData(badProjects)['projects'] = {};
    assert.equal((await postSync({ baseRev: before['rev'], state: badProjects })).status, 400);
    const badFiles = structuredClone(before['state']);
    workspaceData(badFiles)['files'] = 'not-an-array';
    assert.equal((await postSync({ baseRev: before['rev'], state: badFiles })).status, 400);
    for (const table of WORKSPACE_TABLES) {
      for (const row of [null, {}, [], { id: 1 }, { id: '' }, { id: '  ' }]) {
        const data = { tasks: [], [table]: [row] };
        assert.equal((await postSync({ baseRev: before['rev'], state: { data } })).status, 400, JSON.stringify(data));
      }
    }
    assert.deepEqual(await jsonBody(await fetch(base + '/api/state', { headers: auth })), before);
    await srv.close();
    srv = await startServer({ token: 'secret', dataFile, distDir: tmp });
    assert.deepEqual(await jsonBody(await fetch(`http://127.0.0.1:${String(srv.port)}/api/state`, { headers: auth })), before);
  } finally {
    await srv.close();
  }
});

for (const code of ['ERR_SOCKET_BAD_PORT', 'EADDRINUSE']) {
  await test(`listen failure rejects and closes SQLite on ${code}`, { timeout: 3000 }, async t => {
    const port = code === 'EADDRINUSE' ? (await withServer(t)).port : -1;
    const dataFile = path.join(sqliteDir(t), 'state.sqlite');
    await assert.rejects(startServer({ token: 'secret', port, dataFile }), { code });
    assert.ok(fs.existsSync(dataFile));
    assert.ok(!fs.existsSync(`${dataFile}-wal`));
  });
}

await test('concurrent and repeated close calls share a single SQLite shutdown', async t => {
  const srv = await startServer({ token: 'secret', dataFile: path.join(sqliteDir(t), 'state.sqlite') });
  const closing = srv.close();
  assert.equal(srv.close(), closing);
  await closing;
  assert.equal(srv.close(), closing);
  assert.ok(!fs.existsSync(`${srv.dataFile}-wal`));
});

await test('embedded shutdown cancels a stalled keyed POST and its queued duplicate without committing either', { timeout: 8000 }, async t => {
  const srv = await withServer(t);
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
  t.after(() => {
    stalled.destroy();
  });
  const stalledReset = once(stalled, 'error');
  const accepted = once(srv.server, 'request');
  stalled.write(body.slice(0, 1));
  await accepted;
  const duplicate = http.request(url, options);
  const duplicateReset = once(duplicate, 'error');
  t.after(() => {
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

  const reopened = await startServer({ token: 'secret', dataFile: srv.dataFile, distDir: srv.tmp });
  try {
    const base = `http://127.0.0.1:${String(reopened.port)}`;
    assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth })))['rev'], 1);
    const retry = await keyedWrite(base, 'tasks', task, key);
    assert.equal(retry.status, 201);
    assert.equal(retry.replay, null);
    assert.deepEqual(await keyedWrite(base, 'tasks', task, key), { ...retry, replay: 'true' });
    assert.equal((await jsonBody(await fetch(base + '/api/status', { headers: auth })))['rev'], 2);
    assert.deepEqual(
      logged.mock.calls.map(call => call.arguments),
      [],
    );
  } finally {
    await reopened.close();
  }
});

await test('standalone server startup rejects when the requested port is occupied', { timeout: 5000 }, async t => {
  await using probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  await assert.rejects(startStandaloneServer(t, boundPort(probe)), /exited before readiness/);
});

for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT'])) {
  await test(`standalone server ends SSE and closes SQLite on ${signal}`, { timeout: 5000, skip: process.platform === 'win32' }, async t => {
    const { child, exited, dataFile, base } = await startStandaloneServer(t);
    const events = await fetch(`${base}/api/events`, { headers: auth });
    assert.equal(events.status, 200);
    child.kill(signal);
    assert.deepEqual(await exited, [0, null]);
    assert.match(await events.text(), /^event: rev/);
    assert.ok(!fs.existsSync(`${dataFile}-wal`));
  });
}

await test('standalone server closes SQLite on SIGTERM despite a stalled POST', { timeout: 9000, skip: process.platform === 'win32' }, async t => {
  const { child, exited, dataFile, base } = await startStandaloneServer(t);
  const req = http.request(`${base}/api/sync`, { method: 'POST', headers: { ...auth, Expect: '100-continue', 'Content-Length': 2 } });
  t.after(() => {
    req.destroy();
  });
  const disconnected = once(req, 'error');
  req.write('{');
  await once(req, 'continue'); // The server has accepted the headers and is waiting for the rest of the body.
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
  /** @type {unknown} */
  const err = (await disconnected)[0];
  assert.ok(err instanceof Error && 'code' in err);
  assert.equal(err.code, 'ECONNRESET');
  assert.ok(!fs.existsSync(`${dataFile}-wal`));
});

await test('late GET /api/events during shutdown returns 503 and lets close() complete', { timeout: 5000 }, async t => {
  const dir = sqliteDir(t);
  const srv = await startServer({ token: 'secret', dataFile: path.join(dir, 'state.sqlite'), distDir: dir });
  const sseSock = net.connect(srv.port, '127.0.0.1');
  t.after(async () => {
    sseSock.destroy();
    if (srv.server.listening) {
      await srv.close();
    }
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

await test('keeps state across a restart', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-restart-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dataFile = path.join(tmp, 'state.sqlite');
  const first = await startServer({ token: 'secret', dataFile, distDir: tmp });
  t.after(() => first.close());
  await fetch(`http://127.0.0.1:${String(first.port)}/api/sync`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 0, state: markedState('kept') }),
  });
  await first.close();
  const second = await startServer({ token: 'secret', dataFile, distDir: tmp });
  t.after(() => second.close());
  const j = await jsonBody(await fetch(`http://127.0.0.1:${String(second.port)}/api/state`, { headers: auth }));
  assert.equal(j['rev'], 1);
  assert.equal(required(rows(workspaceData(j['state'])['tasks'])[0])['title'], 'kept');
});

await test('serves the built app with a hash-routing fallback', async t => {
  const root = sqliteDir(t);
  const tmp = path.join(root, 'dist');
  fs.mkdirSync(path.join(tmp, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(root, 'dist-evil'));
  fs.writeFileSync(path.join(root, 'dist-evil', 'x.txt'), 'outside');
  fs.writeFileSync(path.join(tmp, 'index.html'), '<!doctype html><title>gr8r</title>');
  fs.writeFileSync(path.join(tmp, 'assets', 'app.js'), 'console.log(1)');
  const { base } = await withServer(t, { distDir: tmp });
  const index = await fetch(base + '/');
  assert.equal(index.status, 200);
  assert.equal(index.headers.get('cache-control'), 'no-store');
  assert.match(await index.text(), /gr8r/);
  const asset = await fetch(base + '/assets/app.js');
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
  const fallback = await fetch(base + '/anything/else');
  assert.match(await fallback.text(), /gr8r/);
  assert.equal((await fetch(base + '/', { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(base + '/assets/app.js', { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(base + '/assets/missing.js')).status, 404);
  assert.equal((await fetch(base + '/missing.js')).status, 404);
  assert.equal((await fetch(base + '/%2e%2e%2fdist-evil/x.txt')).status, 403);
});

await test('a malformed request path gets 400 and the server keeps serving', async t => {
  const tmp = sqliteDir(t);
  fs.writeFileSync(path.join(tmp, 'index.html'), '<!doctype html><title>gr8r</title>');
  const { base } = await withServer(t, { distDir: tmp });
  assert.equal((await fetch(base + '/%')).status, 400);
  /** @type {string} */
  const raw = await new Promise((resolve, reject) => {
    const sock = net.connect(Number(new URL(base).port), '127.0.0.1', () => sock.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    let data = '';
    sock.on('data', (/** @type {Buffer} */ c) => {
      data += c.toString();
    });
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
  });
  assert.match(raw, /^HTTP\/1\.1 400/);
  assert.match(await (await fetch(base + '/')).text(), /gr8r/);
});

await test('the CLI requires a token and honors GR8R_DATA, DIST and PORT', async t => {
  const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');
  const noToken = spawn(process.execPath, [serverPath], { env: { ...process.env, GR8R_TOKEN: '' } });
  assert.equal((await once(noToken, 'exit'))[0], 1);

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = boundPort(probe);
  await probe[Symbol.asyncDispose]();
  const { base, dataFile, distDir } = await startStandaloneServer(t, port);
  assert.equal(new URL(base).port, String(port));
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>cli</title>');
  assert.match(await (await fetch(base + '/')).text(), /cli/);
  const push = await fetch(base + '/api/sync', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRev: 0, state: markedState('cli') }),
  });
  assert.equal(push.status, 200);
  assert.ok(fs.existsSync(dataFile), 'state written at GR8R_DATA');
});

await test('streams revision events over GET /api/events for both domain mutations and /api/sync', async t => {
  const { base } = await withServer(t);
  assert.equal((await fetch(base + '/api/events')).status, 401);

  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const streamRes = await fetch(base + '/api/events', { headers: auth, signal: ctrl.signal });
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

  await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Live SSE', key: 'SSE' }),
  });
  assert.equal(await nextRev(), 1);

  await fetch(base + '/api/tasks', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'SSE', title: 'Instant tab update' }),
  });
  assert.equal(await nextRev(), 2);

  // Idempotent re-claim skips commitState and emits no SSE rev frame.
  await fetch(base + '/api/tasks/SSE-201/claim', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:sse-worker' },
    body: JSON.stringify({}),
  });
  assert.equal(await nextRev(), 3);
  const noopClaim = await jsonBody(
    await fetch(base + '/api/tasks/SSE-201/claim', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'x-gr8r-agent': 'pi:sse-worker' },
      body: JSON.stringify({}),
    }),
  );
  assert.equal(noopClaim['rev'], 3);
  await fetch(base + '/api/tasks', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'SSE', title: 'After noop claim' }),
  });
  assert.equal(await nextRev(), 4);
});

await test('gates /api/config token bootstrap to loopback and private Tailscale routes, and verifies tokens via /api/auth', async t => {
  const { port, base } = await withServer(t);

  // Private Tailscale Serve route (Tailscale-User-Login + tailnet CGNAT IP) receives bootstrap token.
  const tsServe = await rawGet(port, '/api/config', {
    host: 'm1-mbp.tail854973.ts.net:8443',
    'tailscale-user-login': 'mitchfultz@gmail.com',
    'x-forwarded-for': '100.101.102.103',
    'x-forwarded-host': 'm1-mbp.tail854973.ts.net:8443',
  });
  assert.deepEqual(tsServe.json, { token: 'secret', authRequired: false, idempotencyKeys: true, idempotencyReplayOnly: true });

  // Tailscale IPv6 ULA route also receives bootstrap token.
  const tsV6 = await rawGet(port, '/api/config', {
    host: 'm1-mbp.tail854973.ts.net:8443',
    'tailscale-user-login': 'mitchfultz@gmail.com',
    'x-forwarded-for': 'fd7a:115c:a1e0::1234',
  });
  assert.deepEqual(tsV6.json, { token: 'secret', authRequired: false, idempotencyKeys: true, idempotencyReplayOnly: true });

  // Public exposure vectors withhold the token unless authenticated.
  for (const headers of [
    // Proxied .ts.net without Tailscale-User-Login (e.g. Funnel or unauthenticated proxy) is rejected.
    { host: 'm1-mbp.tail854973.ts.net:8443', 'x-forwarded-for': '100.101.102.103' },
    { host: 'm1-mbp.tail854973.ts.net', 'tailscale-funnel-request': '?1', 'x-forwarded-for': '203.0.113.9' },
    // Spoofed Tailscale-User-Login through a public reverse proxy (public X-Forwarded-For) is rejected.
    { host: 'gr8r.example.com', 'tailscale-user-login': 'spoof@example.com', 'x-forwarded-for': '203.0.113.9' },
    // Cloudflare WARP CGNAT (100.96.x.x) + spoofed Tailscale-User-Login through Cloudflare Tunnel is rejected.
    {
      host: 'gr8r.example.com',
      'cf-connecting-ip': '100.96.1.2',
      'x-forwarded-for': '100.96.1.2',
      'tailscale-user-login': 'attacker@example.com',
    },
    // CGNAT client through a non-.ts.net reverse proxy + spoofed Tailscale-User-Login is rejected.
    { host: 'gr8r.example.com', 'x-forwarded-for': '100.96.1.2', 'tailscale-user-login': 'attacker@example.com' },
    { host: 'gr8r.example.com', 'cf-connecting-ip': '203.0.113.9' },
    { host: '127.0.0.1:' + String(port), 'x-forwarded-for': '203.0.113.9' },
    { host: '127.0.0.1:' + String(port), 'x-real-ip': '198.51.100.4' },
    { host: 'gr8r.example.com' },
    { host: '127.0.0.1:' + String(port), 'x-forwarded-host': 'gr8r.example.com' },
    { host: '127.0.0.1:' + String(port), forwarded: 'for=203.0.113.9;proto=https' },
    { host: '127.0.0.1:' + String(port), forwarded: 'proto=https;host=gr8r.example.com' },
  ]) {
    const denied = await rawGet(port, '/api/config', headers);
    assert.equal(denied.status, 200);
    assert.deepEqual(denied.json, { token: null, authRequired: true, idempotencyKeys: true, idempotencyReplayOnly: true });

    const authed = await rawGet(port, '/api/config', { ...headers, authorization: 'Bearer secret' });
    assert.deepEqual(authed.json, { token: 'secret', authRequired: false, idempotencyKeys: true, idempotencyReplayOnly: true });
  }

  // POST /api/auth verifies explicit tokens without exposing the secret.
  assert.equal(
    (await fetch(base + '/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'wrong' }) })).status,
    401,
  );
  const okAuth = await fetch(base + '/api/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'secret' }),
  });
  assert.equal(okAuth.status, 200);
  assert.deepEqual(await jsonBody(okAuth), { ok: true });

  // Explicit trustBootstrap: 'none' disables unauthenticated bootstrap even on loopback.
  const strict = await withServer(t, { trustBootstrap: 'none' });
  const strictCfg = await jsonBody(await fetch(strict.base + '/api/config'));
  assert.deepEqual(strictCfg, { token: null, authRequired: true, idempotencyKeys: true, idempotencyReplayOnly: true });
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
    const body = await jsonBody(res);
    assert.match(string(body['error']), /10 MB/);
  }
});

await test('isTrustedPrivateRequest rejects array or empty PUBLIC_EDGE_HEADERS and validates IPv6 hosts strictly', () => {
  const baseReq = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:4180' },
  };
  assert.equal(isTrustedPrivateRequest(baseReq), true);
  // Empty-valued or array-valued public edge headers cannot bypass trust gating.
  assert.equal(isTrustedPrivateRequest({ ...baseReq, headers: { host: '127.0.0.1:4180', 'cf-ray': '' } }), false);
  assert.equal(isTrustedPrivateRequest({ ...baseReq, headers: { host: '127.0.0.1:4180', 'cf-connecting-ip': ['', '203.0.113.9'] } }), false);
  assert.equal(isTrustedPrivateRequest({ ...baseReq, headers: { host: '127.0.0.1:4180', 'tailscale-funnel-request': '' } }), false);
  // Multi-value X-Forwarded-For arrays cannot hide a second public hop.
  assert.equal(
    isTrustedPrivateRequest({
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        host: 'node.tail123.ts.net',
        'tailscale-user-login': 'user@example.com',
        'x-forwarded-for': ['100.64.0.1', '203.0.113.5'],
      },
    }),
    false,
  );
  // bareHost handles bracketed, unbracketed, and rejects malformed IPv6.
  assert.equal(bareHost('[::1]:4180'), '::1');
  assert.equal(bareHost('::1'), '::1');
  assert.equal(bareHost('fd7a:115c:a1e0::1'), 'fd7a:115c:a1e0::1');
  assert.equal(bareHost('[::1'), '');
  assert.equal(bareHost(['127.0.0.1:4180', 'evil.example.com']), '');
  assert.equal(isTrustedPrivateRequest({ socket: { remoteAddress: '::1' }, headers: { host: '::1' } }), true);
  assert.equal(isTrustedPrivateRequest({ socket: { remoteAddress: '::1' }, headers: { host: '[::1' } }), false);
});

await test('SSE ping intervals are cleared immediately when close() runs', async t => {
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
  const srv = await startServer({ token: 'secret', dataFile: path.join(sqliteDir(t), 'sse-close.sqlite') });
  t.after(() => srv.close());
  const res = await fetch(`http://127.0.0.1:${String(srv.port)}/api/events`, { headers: auth });
  assert.equal(res.status, 200);
  const reader = required(res.body).getReader();
  const firstChunk = await reader.read();
  assert.equal(firstChunk.done, false);
  assert.equal(created.length, 1);
  await srv.close();
  assert.ok(cleared.includes(required(created[0])), 'expected SSE ping interval to be cleared during close()');
  await reader.cancel();
});

await test('serveStatic rejects null bytes with 400 and symlink escapes outside DIST with 403', { skip: process.platform === 'win32' }, async t => {
  const root = sqliteDir(t);
  const dist = path.join(root, 'dist');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<h1>ok</h1>');
  const secretFile = path.join(root, 'secret.txt');
  fs.writeFileSync(secretFile, 'top-secret');
  fs.symlinkSync(secretFile, path.join(dist, 'leak.txt'));
  const { base } = await withServer(t, { distDir: dist });
  assert.equal((await fetch(`${base}/index%00.html`)).status, 400);
  assert.equal((await fetch(`${base}/leak.txt`)).status, 403);
});
