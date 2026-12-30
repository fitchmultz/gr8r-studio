import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buffer } from 'node:stream/consumers';
import { parse, record, required } from './json-helpers.js';
import { startServer } from '../server.js';
import { SqliteWorkspaceStore } from '../store-sqlite.js';

/** @typedef {import('../../types/fork-domain.js').WorkspaceState} WorkspaceState */
/** @typedef {import('node:test').TestContext} TestContext */

export const auth = { authorization: 'Bearer secret' };

/** @param {Response} response */
export async function jsonBody(response) {
  return record(await response.json());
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

/** @param {TestContext} t @param {Partial<Parameters<typeof startServer>[0]>} [opts] */
export async function withServer(t, opts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-test-'));
  const srv = await startServer({ token: 'secret', dataFile: path.join(tmp, 'state.sqlite'), distDir: tmp, ...opts });
  t.after(async () => {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { ...srv, tmp, base: `http://127.0.0.1:${String(srv.port)}` };
}

/** @param {TestContext} t */
export function sqliteDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-sqlite-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** @param {string} base @param {string} route @param {unknown} body @param {string} key @param {string} [method] @param {Record<string, string>} [headers] */
export async function keyedWrite(base, route, body, key, method = 'POST', headers = {}) {
  const response = await fetch(base + '/api/' + route, {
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

/** @param {TestContext} t @param {number} [requestedPort] */
export async function startStandaloneServer(t, requestedPort = 0) {
  const distDir = sqliteDir(t);
  const dataFile = path.join(sqliteDir(t), 'state.sqlite');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], {
    env: { ...process.env, GR8R_TOKEN: 'secret', HOST: '127.0.0.1', PORT: String(requestedPort), GR8R_DATA: dataFile, DIST: distDir },
  });
  /** @type {Promise<unknown[]>} */
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    await exited;
  });
  /** @type {unknown[]} */
  const [ready, signal] = await Promise.race([once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) }), exited]);
  if (!Buffer.isBuffer(ready)) {
    throw new Error(`Server exited before readiness: ${String(signal ?? ready)}`);
  }
  const port = required(/localhost:(\d+)/.exec(String(ready))?.[1]);
  assert.ok(fs.existsSync(`${dataFile}-wal`));
  return { child, exited, dataFile, distDir, base: `http://127.0.0.1:${port}` };
}
