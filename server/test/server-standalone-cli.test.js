import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { apiJson, auth, boundPort, markedState, openStandaloneServer } from './server-harness.js';

await test('standalone CLI requires GR8R_TOKEN and rejects startup when the requested port is occupied', { timeout: 8000 }, async () => {
  await using stack = new AsyncDisposableStack();
  const serverPath = fileURLToPath(new URL('../server.js', import.meta.url));
  const noToken = spawn(process.execPath, [serverPath], { env: { ...process.env, GR8R_TOKEN: '' } });
  const noTokenExit = once(noToken, 'exit');
  stack.defer(async () => {
    if (noToken.exitCode === null && noToken.signalCode === null) {
      noToken.kill('SIGKILL');
    }
    await noTokenExit;
  });
  assert.equal((await noTokenExit)[0], 1);

  await using probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  await assert.rejects(openStandaloneServer(stack, boundPort(probe)), /exited before readiness/);
});

await test(
  'standalone server honors GR8R_DATA, DIST, and PORT, and closes SQLite on SIGTERM despite SSE and a stalled POST',
  { timeout: 15_000, skip: process.platform === 'win32' },
  async () => {
    await using stack = new AsyncDisposableStack();
    let port;
    {
      await using probe = net.createServer().listen(0, '127.0.0.1');
      await once(probe, 'listening');
      port = boundPort(probe);
    }

    const { child, exited, dataFile, distDir, base } = await openStandaloneServer(stack, port);
    assert.equal(new URL(base).port, String(port));
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>cli</title>');
    assert.match(await (await fetch(`${base}/`)).text(), /cli/);
    assert.equal((await apiJson(base, 'POST', 'sync', { baseRev: 0, state: markedState('cli') })).status, 200);
    assert.ok(fs.existsSync(dataFile), 'state written at GR8R_DATA');

    const events = await fetch(`${base}/api/events`, { headers: auth });
    assert.equal(events.status, 200);

    const req = http.request(`${base}/api/sync`, { method: 'POST', headers: { ...auth, Expect: '100-continue', 'Content-Length': 2 } });
    stack.defer(() => {
      req.destroy();
    });
    const disconnected = once(req, 'error');
    req.write('{');
    await once(req, 'continue'); // The server has accepted the headers and is waiting for the rest of the body.

    child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
    assert.match(await events.text(), /^event: rev/);
    /** @type {unknown} */
    const err = (await disconnected)[0];
    assert.ok(err instanceof Error && 'code' in err);
    assert.equal(err.code, 'ECONNRESET');
    assert.ok(!fs.existsSync(`${dataFile}-wal`));
  },
);

await test('standalone server ends SSE and closes SQLite on SIGINT', { timeout: 8000, skip: process.platform === 'win32' }, async () => {
  await using stack = new AsyncDisposableStack();
  const { child, exited, dataFile, base } = await openStandaloneServer(stack);
  const events = await fetch(`${base}/api/events`, { headers: auth });
  assert.equal(events.status, 200);
  child.kill('SIGINT');
  assert.deepEqual(await exited, [0, null]);
  assert.match(await events.text(), /^event: rev/);
  assert.ok(!fs.existsSync(`${dataFile}-wal`));
});
