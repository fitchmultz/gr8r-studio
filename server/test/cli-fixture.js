import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../../cli/gr8r.js';
import { Gr8rTransports } from '../../cli/transports.js';
import { withServer } from './server-harness.js';
import { parse, required } from './json-helpers.js';

/**
 * @typedef {import('node:test').TestContext} TestContext
 * @typedef {{
 *   env?: import('../../cli/client.js').EnvMap | undefined;
 *   stdin?: string | undefined;
 *   readStdin?: (() => Promise<string>) | undefined;
 * }} Invocation
 */

export const CLI_PATH = fileURLToPath(new URL('../../cli/gr8r.js', import.meta.url));
export const NULL_CONFIG_ENV = { GR8R_CONFIG: '/dev/null' };

/** @param {http.Server} server */
export async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return `http://127.0.0.1:${String(address.port)}`;
}

/** @param {TestContext} t */
export async function startHttpProxy(t) {
  let hits = 0;
  const proxy = http.createServer((req, res) => {
    hits += 1;
    const target = new URL(required(req.url));
    const upstream = http.request(target, { method: req.method, headers: req.headers }, upRes => {
      res.writeHead(required(upRes.statusCode), upRes.headers);
      upRes.pipe(res);
    });
    upstream.on('error', () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  proxy.on('connect', (req, clientSocket, head) => {
    hits += 1;
    const [host, portStr] = required(req.url).split(':');
    const upstream = net.connect(Number(portStr), required(host), () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  const url = await listen(proxy);
  t.after(() => {
    proxy.closeAllConnections();
    return proxy[Symbol.asyncDispose]();
  });
  return {
    url,
    get hits() {
      return hits;
    },
  };
}

/** @param {TestContext} t @param {http.RequestListener} handler */
export async function startEndpoint(t, handler) {
  const server = http.createServer(handler);
  const url = await listen(server);
  const transports = new Gr8rTransports();
  t.after(() => {
    transports.destroy();
    server.closeAllConnections();
    return server[Symbol.asyncDispose]();
  });
  return { url, env: NULL_CONFIG_ENV, transports };
}

/** @param {string[]} args @param {Invocation} [options] */
export async function invoke(args, { env, stdin = '', readStdin = () => Promise.resolve(stdin) } = {}) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await runCli(args, {
    ...(env === undefined ? {} : { env }),
    readStdin,
    stdout: chunk => out.push(chunk.toString()),
    stderr: (/** @type {string} */ chunk) => err.push(chunk),
  });
  return { code, stdout: out.join('\n'), stderr: err.join('\n') };
}

/** @param {TestContext} t @param {Parameters<typeof withServer>[1]} [opts] */
export async function startCliWorkspace(t, opts = {}) {
  const token = opts.token ?? 'gr8r-secret';
  const srv = await withServer(t, { trustBootstrap: 'none', ...opts, token });
  const { tmp: dir, base: url } = srv;
  const env = {
    HOME: dir,
    GR8R_URL: url,
    GR8R_TOKEN: token,
    GR8R_CONFIG: path.join(dir, 'config.json'),
  };
  /** @param {string[]} argv @param {Invocation} [options] */
  const run = (argv, options) => invoke(argv, { env, ...options });
  /** @param {string[]} argv @param {Invocation} [options] */
  const json = async (argv, options) => parse((await run([...argv, '--json'], options)).stdout);
  return { dir, srv, url, env, run, json };
}
