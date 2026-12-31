import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { Gr8rClient } from '../../cli/client.js';
import { Gr8rTransports } from '../../cli/transports.js';

const env = { GR8R_CONFIG: '/dev/null' };

/** @param {http.Server} server */
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return `http://127.0.0.1:${String(address.port)}`;
}

await test('ambient proxy selection follows the API protocol and Node lowercase bypass precedence', { timeout: 5000 }, async () => {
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

  // A local proxy rejecting CONNECT proves the real HTTPS request took the matching route without needing a TLS fixture.
  await assert.rejects(get({ url: 'https://workspace.invalid', env: ambient }), { code: 'ERR_PROXY_TUNNEL', statusCode: 403 });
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

await test('disposing the first client leaves a shared token bootstrap running for another waiter', { timeout: 5000 }, async () => {
  /** @type {PromiseWithResolvers<http.ServerResponse>} */
  const bootstrap = Promise.withResolvers();
  let bootstraps = 0;
  await using endpoint = http.createServer((req, res) => {
    if (req.url === '/api/config') {
      bootstraps += 1;
      if (bootstraps === 1) {
        bootstrap.resolve(res);
      } else {
        res.end('{"token":"extra"}');
      }
      return;
    }
    res.end(JSON.stringify({ authorization: req.headers.authorization }));
  });
  const url = await listen(endpoint);
  using transports = new Gr8rTransports();
  using first = new Gr8rClient({ url, env, transports });
  using second = new Gr8rClient({ url, env, transports });
  const cancelled = assert.rejects(first.request('GET', '/workspace'), /Gr8r client has been destroyed/);
  const config = await bootstrap.promise;
  const surviving = second.request('GET', '/workspace');
  first.destroy();
  config.end('{"token":"shared"}');
  await cancelled;
  assert.deepEqual(await surviving, { authorization: 'Bearer shared' });
  assert.equal(bootstraps, 1);
});
