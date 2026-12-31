import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.js';
import { SqliteWorkspaceStore } from '../store-sqlite.js';
import { parse, record, required } from './json-helpers.js';

/** @typedef {import('../../types/fork-domain.js').WorkspaceState} WorkspaceState */
/** @typedef {import('node:test').TestContext} TestContext */

export const auth = { authorization: 'Bearer secret' };

/** @param {Response} response */
export async function jsonBody(response) {
  return record(await response.json());
}

/**
 * @param {string} base
 * @param {string} method
 * @param {string} route
 * @param {unknown} [body]
 * @param {Record<string, string>} [headers]
 */
export async function apiJson(base, method, route, body, headers = {}) {
  const url = route.startsWith('/api/') ? base + route : `${base}/api/${route}`;
  const response = await fetch(url, {
    method,
    headers: { ...auth, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, headers: response.headers, json: await jsonBody(response) };
}

/** @param {string} dataFile */
export function storedState(dataFile) {
  const store = new SqliteWorkspaceStore(dataFile);
  try {
    return required(store.read().state);
  } finally {
    store.close();
  }
}

/** @param {unknown} actual @param {WorkspaceState} expected */
export function checkedWorkspace(actual, expected) {
  assert.deepEqual(actual, expected);
  return actual;
}

/** @param {unknown} state */
export function workspaceData(state) {
  return record(record(state)['data']);
}

/** @param {import('node:net').Server} server */
export function boundPort(server) {
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return address.port;
}

/** @param {SqliteWorkspaceStore} store @param {number} since @param {number} rev */
export function deltasSince(store, since, rev) {
  const changes = store.changes(since, rev);
  assert.ok('deltas' in changes);
  return changes.deltas;
}

/** @param {string} marker */
export const markedState = marker => ({ data: { tasks: [{ id: 't1', title: marker }] }, prefs: {}, views: {}, collapsed: false });

/** @param {DisposableStack | AsyncDisposableStack} stack @param {string} [prefix] @returns {string} */
export function tempDir(stack, prefix = 'gr8r-sqlite-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  stack.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** @param {DisposableStack | AsyncDisposableStack} stack @param {string} file @returns {SqliteWorkspaceStore} */
export function openStore(stack, file) {
  const store = new SqliteWorkspaceStore(file);
  stack.defer(() => store.close());
  return store;
}

/** @param {DisposableStack | AsyncDisposableStack} stack @param {string} file @returns {DatabaseSync} */
export function openDb(stack, file) {
  const db = new DatabaseSync(file);
  stack.defer(() => db.close());
  return db;
}

/** @param {AsyncDisposableStack} stack @param {Partial<Parameters<typeof startServer>[0]>} [opts] */
export async function openServer(stack, opts = {}) {
  const tmp = opts.dataFile !== undefined && opts.distDir !== undefined ? path.dirname(opts.dataFile) : tempDir(stack, 'gr8r-test-');
  const srv = await startServer({ token: 'secret', dataFile: path.join(tmp, 'state.sqlite'), distDir: tmp, ...opts });
  stack.defer(() => srv.close());
  return { ...srv, tmp, base: `http://127.0.0.1:${String(srv.port)}` };
}

/** @param {TestContext} t @param {Partial<Parameters<typeof startServer>[0]>} [opts] */
export async function withServer(t, opts = {}) {
  const stack = new AsyncDisposableStack();
  t.after(() => stack.disposeAsync());
  return openServer(stack, opts);
}

/** @param {string} base @param {string} route @param {unknown} body @param {string} key @param {string} [method] @param {Record<string, string>} [headers] */
export async function keyedWrite(base, route, body, key, method = 'POST', headers = {}) {
  const response = await fetch(`${base}/api/${route}`, {
    method,
    headers: { ...auth, 'content-type': 'application/json', 'Idempotency-Key': key, ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, replay: response.headers.get('x-idempotent-replay'), json: await jsonBody(response) };
}

/** @param {number} port @param {string} pathname @param {Record<string, string | string[]>} [headers] */
export async function rawGet(port, pathname, headers = {}) {
  const req = http.get({ host: '127.0.0.1', port, path: pathname, headers });
  /** @type {unknown} */
  const res = (await once(req, 'response'))[0];
  assert.ok(res instanceof http.IncomingMessage);
  return { status: res.statusCode, json: parse((await buffer(res)).toString('utf8')) };
}

/** @param {AsyncDisposableStack} stack @param {number} [requestedPort] */
export async function openStandaloneServer(stack, requestedPort = 0) {
  const distDir = tempDir(stack);
  const dataFile = path.join(tempDir(stack), 'state.sqlite');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], {
    env: { ...process.env, GR8R_TOKEN: 'secret', HOST: '127.0.0.1', PORT: String(requestedPort), GR8R_DATA: dataFile, DIST: distDir },
  });
  /** @type {Promise<unknown[]>} */
  const exited = once(child, 'exit');
  stack.defer(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    await exited;
  });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('Timed out waiting for standalone server readiness')), 10_000);
  timer.unref();
  /** @type {unknown[]} */
  let result;
  try {
    result = await Promise.race([once(child.stdout, 'data', { signal: ac.signal }), exited]);
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
  const [ready, signal] = result;
  if (!Buffer.isBuffer(ready)) {
    throw new Error(`Server exited before readiness: ${String(signal ?? ready)}`);
  }
  const port = required(/localhost:(\d+)/.exec(String(ready))?.[1]);
  assert.ok(fs.existsSync(`${dataFile}-wal`));
  return { child, exited, dataFile, distDir, base: `http://127.0.0.1:${port}` };
}
