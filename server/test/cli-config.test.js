import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Gr8rClient, readUserConfig, resolveSessionNameFromFile, writeUserConfig } from '../../cli/client.js';
import { invoke, NULL_CONFIG_ENV, startCliWorkspace, startEndpoint, startHttpProxy } from './cli-fixture.js';
import { numeric, parse, record } from './json-helpers.js';

await test('config set/show validates proxy, scopes saved tokens per server, and reaches server via HTTP proxy', async t => {
  const { dir, url, env } = await startCliWorkspace(t, { trustBootstrap: 'loopback' });
  const proxy = await startHttpProxy(t);
  const configEnv = { HOME: dir, GR8R_CONFIG: env.GR8R_CONFIG };

  using unconfigured = new Gr8rClient({ env: configEnv });
  assert.equal(unconfigured.apiBase, 'https://m1-mbp.tail854973.ts.net:8443/api');

  /** @param {...string} args */
  const save = (...args) => invoke(['config', 'set', ...args], { env: configEnv });
  const saved = () => parse(fs.readFileSync(env.GR8R_CONFIG, 'utf8'));

  assert.equal((await save('--url', url, '--proxy', proxy.url)).code, 0);
  const shown = await invoke(['config', 'show', '--json'], { env: configEnv });
  assert.equal(shown.code, 0);
  const cfgInfo = parse(shown.stdout);
  assert.equal(cfgInfo['reachable'], true);
  assert.equal(cfgInfo['proxy'], proxy.url);
  assert.ok(proxy.hits >= 2);

  await save('--url', url, '--token', env.GR8R_TOKEN);
  await save('--url', `${url}/api/#tasks`, '--proxy', 'direct');
  assert.equal(saved()['proxy'], 'direct');
  assert.equal(saved()['token'], env.GR8R_TOKEN);
  assert.equal((await invoke(['--url', `${url}/api/#tasks`, 'status'], { env: configEnv })).code, 0);
  await assert.rejects(invoke(['--url=', 'status'], { env: configEnv }), /Invalid Gr8r server URL/);

  // Changing target server drops the previous server's token; invalid proxy does not clobber saved config.
  await save('--url', `${url}/other`, '--proxy', 'localhost:8080/');
  assert.equal(saved()['token'], undefined);
  await assert.rejects(save('--proxy', 'http://'), /Invalid proxy URL/);
  assert.equal(saved()['proxy'], 'http://localhost:8080');
  await save('--url', url, '--token', 'replacement');
  assert.equal(saved()['token'], 'replacement');

  // Saved token is not forwarded to a different server reached through ambient proxy overrides.
  /** @type {unknown[]} */
  const requests = [];
  const ambientProxy = await startEndpoint(t, (req, res) => {
    requests.push([req.url, req.headers.authorization]);
    res.end('{"authRequired":true}');
  });
  const overrides = { ...configEnv, GR8R_URL: 'http://workspace.invalid', http_proxy: ambientProxy.url, HTTP_PROXY: url, HTTPS_PROXY: url };
  await assert.rejects(invoke(['status'], { env: overrides }), /requires an explicit token/);
  assert.deepEqual(requests, [[`${overrides.GR8R_URL}/api/config`, undefined]]);
});

await test('corrupt config is reported without leaking contents, and failed writes clean up temp files', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  const env = { GR8R_CONFIG: file };
  const broken = '{"token":"private"';
  fs.writeFileSync(file, broken);

  await assert.rejects(invoke(['config', 'set', '--proxy', 'direct'], { env }), err => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /invalid.*JSON/i);
    assert.ok(err.message.includes(file));
    assert.ok(!err.message.includes('private'));
    return true;
  });
  assert.equal(fs.readFileSync(file, 'utf8'), broken);

  for (const nonObject of ['[]', 'null', '42', '"private"']) {
    fs.writeFileSync(file, nonObject);
    assert.throws(() => readUserConfig(env), /Configuration file must contain a JSON object/);
  }

  // Write failure preserves the existing config and removes the temp file.
  fs.writeFileSync(file, '{}');
  const origWrite = fs.writeFileSync;
  const writeMock = t.mock.method(fs, 'writeFileSync', (/** @type {fs.PathOrFileDescriptor} */ target) => {
    origWrite(target, 'partial');
    throw new Error('disk full');
  });
  assert.throws(() => writeUserConfig({ token: 'secret' }, env), /disk full/);
  writeMock.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');
  assert.deepEqual(fs.readdirSync(dir), ['config.json']);

  // Rename failure (destination is a directory) also removes the temp file.
  const renameDir = path.join(dir, 'rename-case');
  fs.mkdirSync(path.join(renameDir, 'config.json'), { recursive: true });
  assert.throws(() => writeUserConfig({ token: 'secret' }, { GR8R_CONFIG: path.join(renameDir, 'config.json') }));
  assert.deepEqual(fs.readdirSync(renameDir), ['config.json']);
});

await test('session identity enforces precedence, distinguishes UUIDv7 IDs, and scans past 64 KiB and split UTF-8', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-session-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...NULL_CONFIG_ENV, GR8R_URL: 'http://127.0.0.1:1', GR8R_TOKEN: 'unused' };

  const sessionFile = path.join(dir, 'session.jsonl');
  fs.writeFileSync(
    sessionFile,
    [
      JSON.stringify({ type: 'session_info', name: 'old-session-name' }),
      '{not valid json',
      JSON.stringify({ type: 'message', text: 'hello' }),
      JSON.stringify({ type: 'session_info', name: 'latest-dogfood-session' }),
      JSON.stringify({ type: 'session_info', name: '   ' }),
    ].join('\n') + '\n',
  );

  // Precedence: --agent > GR8R_AGENT > PI_SESSION_NAME > PI_SESSION_FILE > PI_SESSION_ID.
  assert.equal(new Gr8rClient({ agent: 'custom-cli', env: { ...env, GR8R_AGENT: 'env-agent', PI_SESSION_NAME: 'named' } }).agent, 'custom-cli');
  assert.equal(new Gr8rClient({ env: { ...env, GR8R_AGENT: 'env-agent', PI_SESSION_NAME: 'named' } }).agent, 'env-agent');
  assert.equal(new Gr8rClient({ env: { ...env, PI_SESSION_NAME: 'named', PI_SESSION_FILE: sessionFile } }).agent, 'pi:named');
  assert.equal(
    new Gr8rClient({ env: { ...env, PI_SESSION_FILE: sessionFile, PI_SESSION_ID: '12345678-aaaa-4bbb-8ccc-1234567890ab' } }).agent,
    'pi:latest-dogfood-session',
  );
  assert.equal(
    new Gr8rClient({ env: { ...env, PI_SESSION_FILE: path.join(dir, 'missing.jsonl'), PI_SESSION_ID: '12345678-aaaa-4bbb-8ccc-1234567890ab' } }).agent,
    'pi:12345678',
  );
  assert.equal(new Gr8rClient({ env: { ...env, PI_SESSION_ID: 'custom-non-uuid' } }).agent, 'pi:custom-non-uuid');

  // UUIDv7 sessions sharing a timestamp prefix still produce distinct agent IDs.
  const sessionA = '0195a1b2-c3d4-7e5f-8a9b-111122223333';
  const sessionB = '0195a1b2-c3d4-7e5f-9c0d-444455556666';
  assert.equal(new Gr8rClient({ env: { ...env, PI_SESSION_ID: sessionA } }).agent, 'pi:0195a1b2-22223333');
  assert.equal(new Gr8rClient({ env: { ...env, PI_SESSION_ID: sessionB } }).agent, 'pi:0195a1b2-55556666');

  // Large JSONL (>2 MiB): preserves startup session_info, ignores partial record in tail, prefers later rename, handles split UTF-8.
  const largeFile = path.join(dir, 'large.jsonl');
  /** @param {string} name */
  const entry = name => `${JSON.stringify({ type: 'session_info', name })}\n`;
  const old = entry('startup worker');
  const pretend = entry('partial record');
  const message = JSON.stringify({ type: 'message', content: 'x'.repeat(65536 - Buffer.byteLength(pretend) - 32) });
  fs.writeFileSync(largeFile, old + 'x'.repeat(2 * 1024 * 1024) + '\nnot-json:' + pretend + `${message}\n`.padEnd(65536 - Buffer.byteLength(pretend), '\n'));
  assert.equal(resolveSessionNameFromFile(largeFile), 'startup worker');
  fs.appendFileSync(largeFile, `${entry('recent worker')}{"type":`);
  assert.equal(resolveSessionNameFromFile(largeFile), 'recent worker');

  const splitFile = path.join(dir, 'split-utf8.jsonl');
  const utf8Line = entry('aaaaaézzzzz');
  const splitOffset = utf8Line.indexOf('é');
  const splitBuf = Buffer.concat([Buffer.alloc(65535 - splitOffset - 1, 0x78), Buffer.from(`\n${utf8Line}`, 'utf8')]);
  assert.equal(splitBuf[65535], 0xc3);
  fs.writeFileSync(splitFile, splitBuf);
  assert.equal(resolveSessionNameFromFile(splitFile), 'aaaaaézzzzz');
});

await test('strict bootstrap guides to GR8R_TOKEN and enforces session claim TTL, attribution, and UUIDv7 409 isolation', async t => {
  const { dir, url, env, json, run } = await startCliWorkspace(t, { token: 'strict-secret', trustBootstrap: 'none' });
  const unauthEnv = { HOME: dir, GR8R_CONFIG: env.GR8R_CONFIG, GR8R_URL: url };

  await assert.rejects(() => invoke(['status'], { env: unauthEnv }), /requires an explicit token on non-Tailscale routes/);
  assert.equal((await json(['status']))['rev'], 0);

  await json(['project', 'create', 'Alpha', '--key', 'AA']);
  await json(['task', 'create', 'First work item', '-p', 'AA']);
  await json(['task', 'create', 'Second work item', '-p', 'AA']);
  await json(['task', 'create', 'Concurrent claim target', '-p', 'AA']);

  // Claim TTL, --next, renewal, and session file/ID forwarding.
  const sessionFile = path.join(dir, 'session.jsonl');
  fs.writeFileSync(sessionFile, `${JSON.stringify({ type: 'session_info', name: 'recent worker' })}\n`);
  const sessionOpts = { env: { ...env, PI_SESSION_FILE: sessionFile, PI_SESSION_ID: 'sess-42' } };

  const first = record((await json(['task', 'claim', 'AA-201', '--ttl', '3h'], sessionOpts))['task']);
  assert.equal(first['claimedBy'], 'pi:recent worker');
  assert.equal(first['claimedSessionId'], 'sess-42');
  assert.equal(numeric(first['claimExpiresAt']) - numeric(first['claimedAt']), 3 * 60 * 60 * 1000);

  const next = record((await json(['task', 'claim', '--next', '-p', 'AA', '--ttl', '15m'], sessionOpts))['task']);
  assert.equal(next['key'], 'AA-202');
  assert.equal(next['claimedSessionId'], 'sess-42');
  assert.equal(numeric(next['claimExpiresAt']) - numeric(next['claimedAt']), 15 * 60 * 1000);

  const renewed = record((await json(['task', 'claim', 'AA-202', '--ttl', '4h'], sessionOpts))['task']);
  assert.equal(numeric(renewed['claimExpiresAt']) - numeric(renewed['claimedAt']), 4 * 60 * 60 * 1000);
  assert.ok(numeric(renewed['claimExpiresAt']) > numeric(next['claimExpiresAt']));

  // Claim conflict error message, UUIDv7 activity attribution, and release.
  await assert.rejects(() => run(['task', 'claim', 'AA-201', '--agent', 'pi:worker-b']), /already claimed by pi:recent worker/);
  const autoEnv = { ...env, PI_SESSION_ID: 'abcdef12-3456-7890-abcd-ef1234567890' };
  await run(['comment', 'add', 'AA-201', 'Progress note from Pi session'], { env: autoEnv });
  assert.match((await run(['task', 'view', 'AA-201'], { env: autoEnv })).stdout, /Claimed by: pi:recent worker/);
  assert.match((await run(['activity', '-t', 'AA-201'], { env: autoEnv })).stdout, /\[pi:abcdef12-34567890\] commented on AA-201/);
  await run(['task', 'release', 'AA-201', '--status', 'todo'], { env: autoEnv });

  // Concurrent unnamed UUIDv7 sessions enforce 409 claim isolation.
  const sessionA = '0195a1b2-c3d4-7e5f-8a9b-111122223333';
  const sessionB = '0195a1b2-c3d4-7e5f-9c0d-444455556666';
  using clientA = new Gr8rClient({ env: { ...env, PI_SESSION_ID: sessionA } });
  using clientB = new Gr8rClient({ env: { ...env, PI_SESSION_ID: sessionB } });
  const claimed = await clientA.request('POST', '/tasks/AA-203/claim', { sessionId: sessionA });
  assert.equal(record(claimed['task'])['claimedBy'], 'pi:0195a1b2-22223333');
  await assert.rejects(clientB.request('POST', '/tasks/AA-203/claim', { sessionId: sessionB }), err => {
    assert.ok(err instanceof Error && 'status' in err);
    assert.equal(err.status, 409);
    return true;
  });
});
