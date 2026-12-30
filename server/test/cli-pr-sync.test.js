import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../../cli/gr8r.js';
import { startServer } from '../server.js';
import { parse, record, required, rows } from './json-helpers.js';

await test('gr8r sends only GitHub credentials to GitHub and refreshes task PRs without unlinking them', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-pr-sync-'));
  const server = await startServer({ dataFile: path.join(dir, 'state.sqlite'), distDir: dir, token: 'gr8r-secret', trustBootstrap: 'none' });
  t.after(async () => {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const env = { GR8R_URL: `http://127.0.0.1:${String(server.port)}`, GR8R_TOKEN: 'gr8r-secret', GR8R_CONFIG: path.join(dir, 'config.json') };
  /** @param {string[]} argv @param {import('../../cli/client.js').EnvMap} [override] */
  const json = async (argv, override = env) => {
    /** @type {string[]} */
    const lines = [];
    await runCli([...argv, '--json'], { env: override, stdout: output => lines.push(output.toString()) });
    return parse(lines.join('\n'));
  };
  /** @type {unknown[]} */
  const requests = [];
  let includeTask = true;
  let invalidJson = false;
  const mergedAt = '2026-12-01T11:53:00Z';
  t.mock.method(globalThis, 'fetch', (/** @type {URL | string} */ input, /** @type {RequestInit} */ init) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal && !init.signal.aborted);
    const number = Number(url.pathname.split('/').at(-1));
    requests.push({ path: url.pathname, authorization: new Headers(init.headers).get('authorization') ?? undefined });
    if (invalidJson) {
      return Promise.resolve(new Response('invalid'));
    }
    return Promise.resolve(
      Response.json({
        title: includeTask ? 'AA-201 initial title' : `Updated title for #${String(number)}`,
        body: 'No reference here',
        state: includeTask || number === 12 ? 'open' : 'closed',
        merged_at: !includeTask && number === 11 ? mergedAt : null,
        head: { ref: 'topic' },
        html_url: `https://github.com/owner/repo/pull/${String(number)}`,
      }),
    );
  });

  await json(['project', 'create', 'Alpha', '--key', 'AA']);
  await json(['task', 'create', 'Work item', '-p', 'AA']);
  await json(['--url', env.GR8R_URL, 'pr-sync', '--url', 'https://github.com/owner/repo/pull/11', '--url=https://github.com/owner/repo/pull/12'], {
    ...env,
    GITHUB_TOKEN: env.GR8R_TOKEN,
  });
  assert.deepEqual(requests.splice(0), [
    { path: '/repos/owner/repo/pulls/11', authorization: undefined },
    { path: '/repos/owner/repo/pulls/12', authorization: undefined },
  ]);
  assert.deepEqual(
    rows(record((await json(['task', 'view', 'AA-201']))['task'])['prs']).map(pr => pr['number']),
    [11, 12],
  );
  includeTask = false;
  await json(['pr-sync', '--task', 'AA-201'], { ...env, GITHUB_TOKEN: 'github-only' });
  assert.deepEqual(requests.splice(0), [
    { path: '/repos/owner/repo/pulls/11', authorization: 'Bearer github-only' },
    { path: '/repos/owner/repo/pulls/12', authorization: 'Bearer github-only' },
  ]);
  const task = record((await json(['task', 'view', 'AA-201']))['task']);
  assert.deepEqual(
    rows(task['prs']).map(pr => [pr['number'], pr['title'], pr['state']]),
    [
      [11, 'Updated title for #11', 'merged'],
      [12, 'Updated title for #12', 'open'],
    ],
  );
  assert.equal(required(rows(task['prs'])[0])['mergedAt'], Date.parse(mergedAt));
  assert.equal(required(rows(task['prs'])[0])['mergedAtExact'], true);
  await json(['pr-sync', 'https://github.com/owner/repo/pull/12']);
  assert.deepEqual(requests.splice(0), [{ path: '/repos/owner/repo/pulls/12', authorization: undefined }]);
  await assert.rejects(json(['pr-sync', '--url', 'https://example.org/owner/repo/pull/11']), /Expected a GitHub pull request URL/);
  assert.deepEqual(requests, []);
  invalidJson = true;
  await assert.rejects(json(['pr-sync', 'https://github.com/owner/repo/pull/12']), /GitHub returned invalid JSON for owner\/repo#12/);
});
