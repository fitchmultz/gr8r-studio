import assert from 'node:assert/strict';
import test from 'node:test';
import { invoke, startCliWorkspace, startEndpoint } from './cli-fixture.js';
import { parse, record, required, rows } from './json-helpers.js';

await test('pr-sync rejects invalid --pr numbers before contacting the server', async t => {
  /** @type {unknown[]} */
  const requests = [];
  const { url, env } = await startEndpoint(t, (req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', (/** @type {string} */ chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push([req.url, required(rows(parse(body)['pullRequests'])[0])['number']]);
      res.end('{}');
    });
  });
  /** @param {string} number */
  const sync = number => invoke(['--url', url, '--token', 'test', 'pr-sync', '--repo', 'owner/repo', `--pr=${number}`], { env });
  for (const number of ['0', '000', '-1', '1.5', 'NaN', '1e3', '9007199254740993']) {
    await assert.rejects(sync(number), /--pr.*positive integer/);
  }
  assert.deepEqual(requests, []);
  await sync('0042');
  assert.deepEqual(requests, [['/api/github/pull-requests', 42]]);
});

await test('pr-sync links piped/flag metadata, preserves omitted fields, and fetches GitHub without leaking GR8R_TOKEN', async t => {
  const { env, json, run } = await startCliWorkspace(t);
  await json(['project', 'create', 'Alpha', '--key', 'AA']);
  await json(['task', 'create', 'GitHub refresh target', '-p', 'AA']);
  await json(['task', 'create', 'Metadata sync target', '-p', 'AA']);

  // Piped JSON default + partial flag updates preserve omitted fields and render status changes.
  const pr = { repo: 'owner/repo', number: 42, title: 'AA-202 fix', headRef: 'topic', draft: true };
  await json(['pr-sync'], { stdin: JSON.stringify(pr) });
  await json(['pr-sync', '--repo', pr.repo, '--pr', '42', '--state', 'open']);
  const linked = required(rows(record((await json(['task', 'view', 'AA-202']))['task'])['prs'])[0]);
  assert.deepEqual([linked['title'], linked['headRef'], linked['draft'], linked['state']], [pr.title, pr.headRef, true, 'open']);
  await json(['pr-sync', '--repo', pr.repo, '--pr', '42', '--state', 'closed']);
  await json(['pr-sync', '--repo', pr.repo, '--pr', '42', '--title', 'AA-202 done']);
  assert.equal(required(rows(record((await json(['task', 'view', 'AA-202']))['task'])['prs'])[0])['state'], 'closed');

  const syncOut = await run(['pr-sync', '--repo', 'fitchmultz/pi-durable', '--pr', '447', '--title', 'feat: autofix (AA-202)', '--state', 'open']);
  assert.match(syncOut.stdout, /Synced AA-202 -> review/);
  assert.match((await run(['task', 'view', 'AA-202'])).stdout, /Pull requests:\n[\s\S]*\[open\] fitchmultz\/pi-durable#447/);

  // GitHub API refresh sends only distinct GITHUB_TOKEN, disambiguates --url, and preserves links across updates.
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

  await json(['--url', env.GR8R_URL, 'pr-sync', '--url', 'https://github.com/owner/repo/pull/11', '--url=https://github.com/owner/repo/pull/12'], {
    env: { ...env, GITHUB_TOKEN: env.GR8R_TOKEN },
  });
  assert.deepEqual(requests.splice(0), [
    { path: '/repos/owner/repo/pulls/11', authorization: undefined },
    { path: '/repos/owner/repo/pulls/12', authorization: undefined },
  ]);
  assert.deepEqual(
    rows(record((await json(['task', 'view', 'AA-201']))['task'])['prs']).map(item => item['number']),
    [11, 12],
  );

  includeTask = false;
  await json(['pr-sync', '--task', 'AA-201'], { env: { ...env, GITHUB_TOKEN: 'github-only' } });
  assert.deepEqual(requests.splice(0), [
    { path: '/repos/owner/repo/pulls/11', authorization: 'Bearer github-only' },
    { path: '/repos/owner/repo/pulls/12', authorization: 'Bearer github-only' },
  ]);
  const task = record((await json(['task', 'view', 'AA-201']))['task']);
  assert.deepEqual(
    rows(task['prs']).map(item => [item['number'], item['title'], item['state']]),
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
