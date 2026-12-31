import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { Gr8rClient } from '../../cli/client.js';
import { Gr8rTransports } from '../../cli/transports.js';
import { listen, NULL_CONFIG_ENV as env, startEndpoint } from './cli-fixture.js';
import { numeric, required } from './json-helpers.js';

await test('ambient proxy selection follows API protocol, lowercase bypass precedence, and proxy validation', { timeout: 5000 }, async () => {
  await using endpoint = http.createServer((_req, res) => res.end('{"via":"origin"}'));
  await using lower = http.createServer((_req, res) => res.end('{"via":"lower"}'));
  await using upper = http.createServer((_req, res) => res.end('{"via":"upper"}'));
  upper.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'));
  const originUrl = await listen(endpoint);
  const lowerUrl = await listen(lower);
  const upperUrl = await listen(upper);
  const ambient = { ...env, http_proxy: lowerUrl, HTTP_PROXY: upperUrl, HTTPS_PROXY: upperUrl };

  /** @param {ConstructorParameters<typeof Gr8rClient>[0]} options */
  async function get(options) {
    using client = new Gr8rClient({ url: originUrl, token: 'test', ...options });
    return await client.request('GET', '/workspace');
  }

  assert.deepEqual(await get({ env: { ...ambient, NO_PROXY: '' } }), { via: 'lower' });
  assert.deepEqual(await get({ env: { ...ambient, http_proxy: '', NO_PROXY: '' } }), { via: 'upper' });
  assert.deepEqual(await get({ env: { ...ambient, no_proxy: '', NO_PROXY: '127.0.0.1' } }), { via: 'origin' });
  assert.deepEqual(await get({ env: { ...ambient, no_proxy: '127.0.0.1', NO_PROXY: 'other.invalid' } }), { via: 'origin' });
  assert.deepEqual(await get({ env: { ...env, ALL_PROXY: lowerUrl, HTTPS_PROXY: upperUrl, NO_PROXY: '' } }), { via: 'lower' });
  assert.deepEqual(await get({ env: { ...ambient, GR8R_PROXY: upperUrl } }), { via: 'upper' });
  assert.deepEqual(await get({ proxy: '', env: { ...ambient, GR8R_PROXY: upperUrl } }), { via: 'origin' });
  assert.throws(() => new Gr8rClient({ url: originUrl, env: { ...env, HTTP_PROXY: 'socks5://127.0.0.1:1080' } }), /Invalid proxy URL/);
  await assert.rejects(get({ url: 'https://workspace.invalid', env: ambient }), { code: 'ERR_PROXY_TUNNEL', statusCode: 403 });
});

await test('clients share keep-alive connections and bootstrap per route while isolating agent, explicit tokens, and default disposal', async t => {
  /** @type {unknown[][]} */
  const seen = [];
  /** @type {Set<net.Socket>} */
  const sockets = new Set();
  let configs = 0;
  /** @type {http.RequestListener} */
  const handler = (req, res) => {
    sockets.add(req.socket);
    if (required(req.url).endsWith('/api/config')) {
      configs += 1;
      res.end(JSON.stringify({ token: `auto-${String(configs)}` }));
      return;
    }
    seen.push([req.headers.authorization, req.headers['x-gr8r-agent']]);
    res.end('{}');
  };
  const options = await startEndpoint(t, handler);
  /** @param {ConstructorParameters<typeof Gr8rClient>[0]} overrides */
  const get = async overrides => {
    using client = new Gr8rClient({ ...options, ...overrides });
    await client.request('GET', '/workspace');
  };

  await get({ agent: 'first' });
  await get({ agent: 'second' });
  await get({ token: 'manual' });
  assert.equal(sockets.size, 1);
  const { url: proxy } = await startEndpoint(t, handler);
  await get({ proxy });
  await get({ proxy });
  assert.equal(sockets.size, 2);
  await get({ proxy, env: { ...options.env, NO_PROXY: '127.0.0.1' } });
  assert.equal(sockets.size, 3);
  assert.deepEqual(seen, [
    ['Bearer auto-1', 'first'],
    ['Bearer auto-1', 'second'],
    ['Bearer manual', undefined],
    ['Bearer auto-2', undefined],
    ['Bearer auto-2', undefined],
    ['Bearer auto-3', undefined],
  ]);

  // Default clients without shared Gr8rTransports own and dispose sockets/tokens independently.
  let privateBootstraps = 0;
  const isolated = await startEndpoint(t, (req, res) => {
    if (required(req.url).endsWith('/config')) {
      privateBootstraps += 1;
      res.end(JSON.stringify({ token: `token-${String(privateBootstraps)}` }));
      return;
    }
    res.end('{}');
  });
  const first = new Gr8rClient({ url: isolated.url, env });
  const second = new Gr8rClient({ url: isolated.url, env });
  await first.request('GET', '/workspace');
  await second.request('GET', '/workspace');
  assert.equal(first.token, 'token-1');
  assert.equal(second.token, 'token-2');
  const [firstSocket] = Object.values(first.transport.agent.freeSockets).flat();
  const [secondSocket] = Object.values(second.transport.agent.freeSockets).flat();
  assert.ok(firstSocket && secondSocket);
  first.destroy();
  assert.equal(firstSocket.destroyed, true);
  assert.equal(first.transport.tokens.size, 0);
  assert.equal(secondSocket.destroyed, false);
  await second.request('GET', '/workspace');
  assert.equal(privateBootstraps, 2);
  second[Symbol.dispose]();
  assert.equal(secondSocket.destroyed, true);
});

await test('disposing a client closes its active request without disturbing a shared transport', { timeout: 5000 }, async () => {
  /** @type {PromiseWithResolvers<void>} */
  const started = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const closed = Promise.withResolvers();
  await using endpoint = http.createServer((req, res) => {
    if (req.url !== '/api/hang') {
      res.end('{"ok":true}');
      return;
    }
    res.once('close', closed.resolve);
    started.resolve();
  });
  const url = await listen(endpoint);
  using transports = new Gr8rTransports();
  using client = new Gr8rClient({ url, env, transports });
  using sibling = new Gr8rClient({ url, env, transports, token: 'test' });
  assert.equal(client.transport, sibling.transport);
  const pending = assert.rejects(client.sendRaw('/hang', { timeoutMs: 1000 }), { code: 'ABORT_ERR' });
  await started.promise;
  client.destroy();
  try {
    await pending;
    await closed.promise;
    await assert.rejects(client.sendRaw('/workspace'), /Gr8r client has been destroyed/);
    assert.deepEqual(await sibling.request('GET', '/workspace'), { ok: true });
  } finally {
    endpoint.closeAllConnections();
  }
});

await test('shared bootstrap survives peer abort or disposal and closes when the last waiter cancels', { timeout: 5000 }, async t => {
  /** @type {PromiseWithResolvers<http.ServerResponse>} */
  const firstBootstrap = Promise.withResolvers();
  let bootstraps = 0;
  const options = await startEndpoint(t, (req, res) => {
    if (req.url === '/api/config') {
      bootstraps += 1;
      if (bootstraps === 1) {
        firstBootstrap.resolve(res);
      } else {
        res.end('{"token":"extra"}');
      }
      return;
    }
    res.end(JSON.stringify({ authorization: req.headers.authorization }));
  });

  using disposed = new Gr8rClient(options);
  const controller = new AbortController();
  using aborted = new Gr8rClient({ ...options, signal: controller.signal });
  using survivor = new Gr8rClient(options);
  const disposedReq = assert.rejects(disposed.request('GET', '/workspace'), /Gr8r client has been destroyed/);
  const configRes = await firstBootstrap.promise;
  const abortedReq = assert.rejects(aborted.request('GET', '/workspace'), { name: 'AbortError' });
  const survivingReq = survivor.request('GET', '/workspace');
  disposed.destroy();
  controller.abort();
  configRes.end('{"token":"shared"}');
  await disposedReq;
  await abortedReq;
  assert.deepEqual(await survivingReq, { authorization: 'Bearer shared' });
  assert.equal(bootstraps, 1);

  // Cancelling the sole waiter aborts the in-flight /api/config request so a subsequent call starts cleanly.
  /** @type {PromiseWithResolvers<void>} */
  const started = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const closed = Promise.withResolvers();
  let soleBootstraps = 0;
  const sole = await startEndpoint(t, (req, res) => {
    if (req.url !== '/api/config') {
      res.end('{}');
      return;
    }
    soleBootstraps += 1;
    if (soleBootstraps > 1) {
      res.end('{"token":"next"}');
      return;
    }
    res.once('close', closed.resolve);
    started.resolve();
  });
  const soleController = new AbortController();
  const cancelled = new Gr8rClient({ ...sole, signal: soleController.signal }).request('GET', '/workspace');
  await started.promise;
  soleController.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await closed.promise;
  await new Gr8rClient(sole).request('GET', '/workspace');
  assert.equal(soleBootstraps, 2);
});

await test('task views overlap, retain argument order, and stop at the first error without waiting for later keys', { timeout: 5000 }, async t => {
  /** @type {Map<string, http.ServerResponse>} */
  const pending = new Map();
  /** @type {PromiseWithResolvers<void>} */
  const disconnected = Promise.withResolvers();
  const options = await startEndpoint(t, (req, res) => {
    const key = required(req.url).split('/').at(-1);
    pending.set(required(key), res);
    if (key === 'hang') {
      res.on('close', disconnected.resolve);
    }
    if (pending.has('a') && pending.has('b')) {
      required(pending.get('b')).end('{"rev":2}');
      required(pending.get('a')).end('{"rev":1}');
      pending.clear();
    }
    if (pending.has('first') && pending.has('second') && pending.has('hang')) {
      required(pending.get('second')).writeHead(404).end('{"error":"second"}');
      required(pending.get('first')).writeHead(404).end('{"error":"first"}');
    }
  });
  using client = new Gr8rClient({ ...options, token: 'test' });
  assert.deepEqual(await client.taskViews(['a', 'b']), [{ rev: 1 }, { rev: 2 }]);
  await assert.rejects(client.taskViews(['first', 'second', 'hang', '\ud800']), { status: 404, message: 'first' });
  await disconnected.promise;
});

await test('concurrent Tailscale callers switch routes together, cache bootstrap on proxy only, and recover direct', async t => {
  /** @type {unknown[]} */
  const requests = [];
  const proxy = await startEndpoint(t, (req, res) => {
    requests.push([req.url, req.headers.authorization]);
    res.end(required(req.url).endsWith('/config') ? '{"token":"proxy-only"}' : '{"ok":true}');
  });
  const url = 'http://workspace.test.ts.net';
  const options = { url, env: proxy.env, transports: proxy.transports };
  const client = () => new Gr8rClient(options);
  const first = client();
  const second = client();
  const direct = first.transport;
  const proxied = new Gr8rClient({ ...options, proxy: 'http://127.0.0.1:1055' }).transport;
  const connect = net.connect;
  const port = Number(new URL(proxy.url).port);
  const directAttempts = t.mock.method(direct.agent, 'createConnection', (/** @type {unknown} */ _, /** @type {(err: Error) => void} */ callback) => {
    queueMicrotask(() => callback(Object.assign(new Error('no direct route'), { code: 'ENOTFOUND' })));
  });
  t.mock.method(net, 'connect', (/** @type {net.TcpNetConnectOpts} */ opts) => {
    assert.equal(opts.port, 1055);
    return connect({ ...opts, port });
  });
  t.mock.method(proxied.agent, 'createConnection', () => connect({ host: '127.0.0.1', port }));

  /** @param {Gr8rClient} c */
  const get = c => c.request('GET', '/workspace');
  await Promise.all([get(first), get(second)]);
  const later = client();
  await get(later);
  assert.equal(directAttempts.mock.callCount(), 2);
  assert.equal(direct.tokens.size, 0);
  assert.equal(first.transport, proxied);
  assert.equal(first.transport, second.transport);
  assert.equal(later.transport, first.transport);
  assert.equal(required(first.transport.tokens.get('')).token, 'proxy-only');
  assert.deepEqual(requests, [[`${url}/api/config`, undefined], ...Array.from({ length: 3 }, () => [`${url}/api/workspace`, 'Bearer proxy-only'])]);

  t.mock.method(direct.agent, 'createConnection', () => connect({ host: '127.0.0.1', port }));
  const recovered = client();
  assert.equal(recovered.transport, direct);
  await get(recovered);
  assert.equal(required(direct.tokens.get('')).token, 'proxy-only');
});

await test('Tailscale proxy probe deduplicates across callers, survives single-caller abort, and retries late direct failures', { timeout: 5000 }, async t => {
  /** @type {PromiseWithResolvers<void>} */
  const switched = Promise.withResolvers();
  const proxy = await startEndpoint(t, (req, res) => {
    switched.resolve();
    res.end(JSON.stringify({ key: required(req.url).split('/').at(-1) }));
  });
  const options = { ...proxy, url: 'http://workspace.test.ts.net', token: 'explicit' };
  const connect = net.connect;
  const port = Number(new URL(proxy.url).port);
  const probes = t.mock.method(net, 'connect', (/** @type {net.TcpNetConnectOpts} */ opts) => {
    assert.equal(opts.port, 1055);
    return connect({ ...opts, port });
  });

  // Aborting one caller leaves the shared TCP probe running for another caller.
  using probeClient = new Gr8rClient({ ...proxy, url: 'http://workspace.test.ts.net' });
  const failed = Object.assign(new Error('no direct route'), { code: 'ENOTFOUND' });
  const controller = new AbortController();
  const cancelled = assert.rejects(probeClient.tryProxy(failed, controller.signal), { name: 'AbortError' });
  const remaining = probeClient.tryProxy(failed);
  controller.abort();
  await cancelled;
  assert.equal(await remaining, true);
  assert.equal(probes.mock.callCount(), 1);

  // Concurrent taskViews share a single probe and retry late direct failures on the selected proxy.
  using client = new Gr8rClient(options);
  using proxied = new Gr8rClient({ ...options, proxy: 'http://127.0.0.1:1055' });
  t.mock.method(proxied.transport.agent, 'createConnection', () => connect({ host: '127.0.0.1', port }));
  let attempts = 0;
  /** @type {Promise<void> | undefined} */
  let lateFailure;
  t.mock.method(client.transport.agent, 'createConnection', (/** @type {unknown} */ _, /** @type {(err: Error) => void} */ callback) => {
    const fail = () => callback(Object.assign(new Error('no direct route'), { code: 'ENOTFOUND' }));
    attempts += 1;
    if (attempts === 3) {
      lateFailure = switched.promise.then(fail);
    } else {
      queueMicrotask(fail);
    }
  });
  const views = await Promise.all([client.taskViews(['a', 'b']), client.taskViews(['c'])]);
  await required(lateFailure);
  assert.deepEqual(views, [[{ key: 'a' }, { key: 'b' }], [{ key: 'c' }]]);
  assert.equal(attempts, 3);
  assert.equal(probes.mock.callCount(), 2);
});

await test('token rotation coalesces refresh across requests and blobs, caps retries, and preserves explicit/newer tokens', async t => {
  let token = 'first';
  let status = 401;
  let configs = 0;
  let attempts = 0;
  const rotating = await startEndpoint(t, (req, res) => {
    if (req.url === '/api/config') {
      configs += 1;
      res.end(JSON.stringify({ token }));
      return;
    }
    attempts += 1;
    if (req.headers.authorization !== `Bearer ${token}` || req.url === '/api/deny') {
      res.writeHead(status).end();
      return;
    }
    res.end('{"ok":true}');
  });
  const getRotating = () => new Gr8rClient(rotating).request('GET', '/workspace');
  assert.deepEqual(await Promise.all([getRotating(), getRotating()]), [{ ok: true }, { ok: true }]);
  assert.equal(configs, 1);
  token = 'second';
  await Promise.all([getRotating(), getRotating(), getRotating()]);
  assert.equal(configs, 2);
  status = 403;
  token = 'third';
  assert.deepEqual(await new Gr8rClient(rotating).uploadBlob(Buffer.from('data'), 'file'), { ok: true });
  assert.equal((await new Gr8rClient(rotating).downloadBlob('id')).toString(), '{"ok":true}');
  assert.equal(configs, 3);
  attempts = 0;
  await assert.rejects(new Gr8rClient(rotating).request('POST', '/deny', {}), { status: 403 });
  assert.equal(attempts, 2);
  assert.equal(configs, 4);
  await getRotating();
  assert.equal(configs, 5);

  // Failed refresh must not permanently suppress an explicit token on routes without bootstrap.
  let ready = false;
  const manual = await startEndpoint(t, (req, res) => {
    if (req.url === '/api/config') {
      res.end('{"authRequired":true}');
      return;
    }
    if (!ready || req.headers.authorization !== 'Bearer manual') {
      res.writeHead(401).end();
      return;
    }
    res.end('{"ok":true}');
  });
  const getManual = () => new Gr8rClient({ ...manual, token: 'manual' }).request('GET', '/workspace');
  await assert.rejects(getManual(), /requires an explicit token/);
  ready = true;
  assert.deepEqual(await getManual(), { ok: true });

  // A late 401 from an older generation cannot invalidate a newer bootstrap that returned the same token.
  /** @type {PromiseWithResolvers<http.ServerResponse>} */
  const delayed = Promise.withResolvers();
  let sameConfigs = 0;
  let reads = 0;
  const generational = await startEndpoint(t, (req, res) => {
    if (req.url === '/api/config') {
      sameConfigs += 1;
      res.end('{"token":"same"}');
      return;
    }
    reads += 1;
    if (reads === 1) {
      delayed.resolve(res);
      return;
    }
    if (reads === 2) {
      res.writeHead(401).end();
      return;
    }
    res.end('{}');
  });
  const getGen = () => new Gr8rClient(generational).request('GET', '/workspace');
  const slow = getGen();
  const response = await delayed.promise;
  await getGen();
  response.writeHead(401).end();
  await slow;
  assert.equal(reads, 4);
  assert.equal(sameConfigs, 2);
});

await test('write safety marks dropped/HTML writes outcomeUnknown without replay, enforces timeouts, and forwards idempotency keys', async t => {
  /** @type {Array<{ method: string | undefined; url: string | undefined; idempotencyKey: string | string[] | undefined }>} */
  const seen = [];
  let droppedWrites = 0;
  const options = await startEndpoint(t, (req, res) => {
    seen.push({ method: req.method, url: req.url, idempotencyKey: req.headers['idempotency-key'] });
    if (req.url === '/api/drop') {
      droppedWrites += 1;
      req.socket.destroy();
      return;
    }
    if (req.url === '/api/hang') {
      return;
    }
    if (req.url === '/api/html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body>Login required</body></html>');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ rev: 1, task: { key: 'AA-1' }, results: [{ rev: 1, task: { key: 'AA-1' } }] }));
  });

  using client = new Gr8rClient({ ...options, token: 'test-token' });

  await assert.rejects(client.request('POST', '/drop', {}), { outcomeUnknown: true });
  assert.equal(droppedWrites, 1);

  await assert.rejects(client.request('GET', '/html'), err => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /Invalid JSON response from GET .*\/api\/html \(HTTP 200, content-type: text\/html; charset=utf-8\)/);
    assert.equal('status' in err ? err.status : undefined, 200);
    assert.notEqual('outcomeUnknown' in err ? err.outcomeUnknown : undefined, true);
    return true;
  });

  await assert.rejects(client.request('POST', '/html', { title: 'Test' }), err => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /Invalid JSON response from POST .*\/api\/html \(HTTP 200, content-type: text\/html; charset=utf-8\)/);
    assert.equal('status' in err ? err.status : undefined, 200);
    assert.equal('outcomeUnknown' in err ? err.outcomeUnknown : undefined, true);
    return true;
  });

  await assert.rejects(
    () => client.sendRaw('/hang', { timeoutMs: 40 }),
    err => err instanceof Error && 'code' in err && err.code === 'ERR_HTTP_REQUEST_TIMEOUT',
  );

  // Pre-connect timeout on an unreachable address yields a retryable transport error code.
  using blackholeClient = new Gr8rClient({ url: 'http://100.64.0.1:8443', proxy: '', env });
  await assert.rejects(
    () => blackholeClient.sendRaw('/health', { timeoutMs: 40 }),
    err => {
      assert.ok(err instanceof Error && 'code' in err && typeof err.code === 'string');
      assert.ok(['ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED'].includes(err.code));
      return true;
    },
  );

  await client.request('POST', '/tasks', { title: 'Idempotent' }, undefined, { idempotencyKey: 'idem-create-1' });
  for await (const item of client.patchTasks(['AA-1'], { status: 'done' }, { idempotencyKey: 'idem-patch-1' })) {
    assert.equal(numeric(item['rev']), 1);
  }
  for await (const item of client.patchTasks(['AA-1', 'AA-2'], { status: 'done' }, { idempotencyKey: 'idem-batch-1' })) {
    assert.equal(numeric(item['rev']), 1);
  }

  assert.deepEqual(
    seen.slice(-3).map(entry => [entry.method, entry.url, entry.idempotencyKey]),
    [
      ['POST', '/api/tasks', 'idem-create-1'],
      ['PATCH', '/api/tasks/AA-1', 'idem-patch-1'],
      ['PATCH', '/api/tasks', 'idem-batch-1'],
    ],
  );
});
