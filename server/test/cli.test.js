import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Gr8rClient, resolveSessionNameFromFile, runCli, writeUserConfig } from '../../cli/gr8r.js';
import { Gr8rTransports } from '../../cli/transports.js';
import { startServer } from '../server.js';

async function startHttpProxy() {
  let hits = 0;
  const proxy = http.createServer((req, res) => {
    hits += 1;
    const u = new URL(req.url);
    const up = http.request(u, { method: req.method, headers: req.headers }, upRes => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    up.on('error', () => res.writeHead(502).end());
    req.pipe(up);
  });
  proxy.on('connect', (req, clientSocket, head) => {
    hits += 1;
    const [host, portStr] = req.url.split(':');
    const upstream = net.connect(Number(portStr), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${proxy.address().port}`,
    get hits() {
      return hits;
    },
    close: () => {
      proxy.closeAllConnections();
      return new Promise(resolve => proxy.close(resolve));
    },
  };
}

async function startEndpoint(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const transports = new Gr8rTransports();
  t.after(() => {
    transports.destroy();
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}`, env: { GR8R_CONFIG: '/dev/null' }, transports };
}

test('task views overlap, retain argument order and stop at the first error without waiting for later keys', { timeout: 5000 }, async t => {
  const pending = new Map();
  const disconnected = Promise.withResolvers();
  const options = await startEndpoint(t, (req, res) => {
    const key = req.url.split('/').at(-1);
    pending.set(key, res);
    if (key === 'hang') res.on('close', disconnected.resolve);
    if (pending.has('a') && pending.has('b')) {
      pending.get('b').end('{"rev":2}');
      pending.get('a').end('{"rev":1}');
      pending.clear();
    }
    if (pending.has('first') && pending.has('second') && pending.has('hang')) {
      pending.get('second').writeHead(404).end('{"error":"second"}');
      pending.get('first').writeHead(404).end('{"error":"first"}');
    }
  });
  using client = new Gr8rClient({ ...options, token: 'test' });
  assert.deepEqual(await client.taskViews(['a', 'b']), [{ rev: 1 }, { rev: 2 }]);
  await assert.rejects(client.taskViews(['first', 'second', 'hang', '\ud800']), { status: 404, message: 'first' });
  await disconnected.promise;
});

test('clients share a connection and bootstrap per route, preserving agent and explicit token isolation', async t => {
  const seen = [];
  const sockets = new Set();
  let configs = 0;
  const handler = (req, res) => {
    sockets.add(req.socket);
    if (req.url.endsWith('/api/config')) return res.end(JSON.stringify({ token: `auto-${++configs}` }));
    seen.push([req.headers.authorization, req.headers['x-gr8r-agent']]);
    res.end('{}');
  };
  const options = await startEndpoint(t, handler);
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
});

test('default clients dispose their own sockets and bootstrap tokens independently', async t => {
  let bootstraps = 0;
  const { url, env } = await startEndpoint(t, (req, res) => {
    res.end(req.url.endsWith('/config') ? JSON.stringify({ token: `token-${++bootstraps}` }) : '{}');
  });
  const first = new Gr8rClient({ url, env });
  const second = new Gr8rClient({ url, env });
  await first.request('GET', '/workspace');
  await second.request('GET', '/workspace');
  assert.equal(first.token, 'token-1');
  assert.equal(second.token, 'token-2');
  const { agent, tokens } = first.transport;
  const [socket] = Object.values(agent.freeSockets).flat();
  const [other] = Object.values(second.transport.agent.freeSockets).flat();
  first.destroy();
  assert.equal(socket.destroyed, true);
  assert.equal(tokens.size, 0);
  assert.equal(other.destroyed, false);
  await second.request('GET', '/workspace');
  assert.equal(bootstraps, 2);
  second[Symbol.dispose]();
  assert.equal(other.destroyed, true);
});

test('concurrent Tailscale callers switch routes together and only cache bootstrap on the proxy', async t => {
  const requests = [];
  const proxy = await startEndpoint(t, (req, res) => {
    requests.push([req.url, req.headers.authorization]);
    res.end(req.url.endsWith('/config') ? '{"token":"proxy-only"}' : '{"ok":true}');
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
  const directAttempts = t.mock.method(direct.agent, 'createConnection', (_, callback) => {
    queueMicrotask(() => callback(Object.assign(new Error('no direct route'), { code: 'ENOTFOUND' })));
  });
  // Redirect the local Tailscale port probe and HTTP proxy connections to our ephemeral listener.
  t.mock.method(net, 'connect', opts => {
    assert.equal(opts.port, 1055);
    return connect({ ...opts, port });
  });
  t.mock.method(proxied.agent, 'createConnection', () => connect({ host: '127.0.0.1', port }));
  const get = c => c.request('GET', '/workspace');
  await Promise.all([get(first), get(second)]);
  const later = client();
  await get(later);
  assert.equal(directAttempts.mock.callCount(), 2);
  assert.equal(direct.tokens.size, 0);
  assert.equal(first.transport, proxied);
  assert.equal(first.transport, second.transport);
  assert.equal(later.transport, first.transport);
  assert.equal(first.transport.tokens.get('').token, 'proxy-only');
  assert.deepEqual(requests, [[`${url}/api/config`, undefined], ...Array(3).fill([`${url}/api/workspace`, 'Bearer proxy-only'])]);

  // Once direct connectivity recovers, a fresh client uses direct immediately without proxy pinning.
  t.mock.method(direct.agent, 'createConnection', () => connect({ host: '127.0.0.1', port }));
  const recovered = client();
  assert.equal(recovered.transport, direct);
  await get(recovered);
  assert.equal(direct.tokens.get('').token, 'proxy-only');
});

test('task views share one proxy probe and retry late direct failures on the selected route', { timeout: 5000 }, async t => {
  const switched = Promise.withResolvers();
  const proxy = await startEndpoint(t, (req, res) => {
    switched.resolve();
    res.end(JSON.stringify({ key: req.url.split('/').at(-1) }));
  });
  const options = { ...proxy, url: 'http://workspace.test.ts.net', token: 'explicit' };
  using client = new Gr8rClient(options);
  using proxied = new Gr8rClient({ ...options, proxy: 'http://127.0.0.1:1055' });
  const connect = net.connect;
  const port = Number(new URL(proxy.url).port);
  const probes = t.mock.method(net, 'connect', opts => {
    assert.equal(opts.port, 1055);
    return connect({ ...opts, port });
  });
  t.mock.method(proxied.transport.agent, 'createConnection', () => connect({ host: '127.0.0.1', port }));
  let attempts = 0;
  t.mock.method(client.transport.agent, 'createConnection', (_, callback) => {
    const fail = () => callback(Object.assign(new Error('no direct route'), { code: 'ENOTFOUND' }));
    if (++attempts === 3) switched.promise.then(fail);
    else queueMicrotask(fail);
  });
  const views = await Promise.all([client.taskViews(['a', 'b']), client.taskViews(['c'])]);
  assert.deepEqual(views, [[{ key: 'a' }, { key: 'b' }], [{ key: 'c' }]]);
  assert.equal(attempts, 3);
  assert.equal(probes.mock.callCount(), 1);
});

test('concurrent clients refresh once on rotation, including blobs, and stop after a second rejection', async t => {
  let token = 'first';
  let status = 401;
  let configs = 0;
  let attempts = 0;
  const options = await startEndpoint(t, (req, res) => {
    if (req.url === '/api/config') {
      configs++;
      return res.end(JSON.stringify({ token }));
    }
    attempts++;
    if (req.headers.authorization !== `Bearer ${token}` || req.url === '/api/deny') return res.writeHead(status).end();
    res.end('{"ok":true}');
  });
  const client = () => new Gr8rClient(options);
  const get = () => client().request('GET', '/workspace');
  assert.deepEqual(await Promise.all([get(), get()]), [{ ok: true }, { ok: true }]);
  assert.equal(configs, 1);
  token = 'second';
  await Promise.all([get(), get(), get()]);
  assert.equal(configs, 2);
  status = 403;
  token = 'third';
  assert.deepEqual(await client().uploadBlob(Buffer.from('data'), 'file'), { ok: true });
  assert.equal((await client().downloadBlob('id')).toString(), '{"ok":true}');
  assert.equal(configs, 3);
  attempts = 0;
  await assert.rejects(client().request('POST', '/deny', {}), { status: 403 });
  assert.equal(attempts, 2);
  assert.equal(configs, 4);
  await get();
  assert.equal(configs, 5);
});

test('a failed refresh does not permanently suppress an explicit token on routes without bootstrap', async t => {
  let ready = false;
  const options = await startEndpoint(t, (req, res) => {
    if (req.url === '/api/config') return res.end('{"authRequired":true}');
    if (!ready || req.headers.authorization !== 'Bearer manual') return res.writeHead(401).end();
    res.end('{"ok":true}');
  });
  const get = () => new Gr8rClient({ ...options, token: 'manual' }).request('GET', '/workspace');
  await assert.rejects(get(), /requires an explicit token/);
  ready = true;
  assert.deepEqual(await get(), { ok: true });
});

test('a late auth rejection cannot invalidate a newer bootstrap that returned the same token', async t => {
  const delayed = Promise.withResolvers();
  let configs = 0;
  let reads = 0;
  const options = await startEndpoint(t, (req, res) => {
    if (req.url === '/api/config') {
      configs++;
      return res.end('{"token":"same"}');
    }
    if (++reads === 1) return delayed.resolve(res);
    if (reads === 2) return res.writeHead(401).end();
    res.end('{}');
  });
  const get = () => new Gr8rClient(options).request('GET', '/workspace');
  const slow = get();
  const response = await delayed.promise;
  await get();
  response.writeHead(401).end();
  await slow;
  assert.equal(reads, 4);
  assert.equal(configs, 2);
});

test('cancelling a bootstrap waiter leaves its peers running; a failed write is never replayed', { timeout: 5000 }, async t => {
  const config = Promise.withResolvers();
  let configs = 0;
  let writes = 0;
  const options = await startEndpoint(t, (req, res) => {
    if (req.url === '/api/config') {
      configs++;
      return config.resolve(res);
    }
    if (req.method === 'POST') {
      writes++;
      return req.socket.destroy();
    }
    res.end('{"ok":true}');
  });
  const controller = new AbortController();
  const first = new Gr8rClient({ ...options, signal: controller.signal }).request('GET', '/workspace');
  const response = await config.promise;
  const second = new Gr8rClient(options).request('GET', '/workspace');
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  response.end('{"token":"active"}');
  assert.deepEqual(await second, { ok: true });
  assert.equal(configs, 1);
  await assert.rejects(new Gr8rClient(options).request('POST', '/tasks', {}), { outcomeUnknown: true });
  assert.equal(writes, 1);
});

test('cancelling the last waiter closes bootstrap and allows a new request', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let configs = 0;
  const options = await startEndpoint(t, (req, res) => {
    if (req.url !== '/api/config') return res.end('{}');
    if (++configs > 1) return res.end('{"token":"next"}');
    res.once('close', closed.resolve);
    started.resolve();
  });
  const controller = new AbortController();
  const request = new Gr8rClient({ ...options, signal: controller.signal }).request('GET', '/workspace');
  await started.promise;
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await closed.promise;
  await new Gr8rClient(options).request('GET', '/workspace');
  assert.equal(configs, 2);
});

async function invoke(args, { env, stdin = '', readStdin = () => stdin } = {}) {
  const out = [];
  const err = [];
  const code = await runCli(args, {
    env,
    readStdin,
    stdout: s => out.push(s),
    stderr: s => err.push(s),
  });
  return { code, stdout: out.join('\n'), stderr: err.join('\n') };
}

test('corrupt config is reported without overwriting it or exposing its contents', async t => {
  const { env } = await startCliWorkspace(t);
  const broken = '{"token":"private"';
  fs.writeFileSync(env.GR8R_CONFIG, broken);
  await assert.rejects(invoke(['config', 'set', '--proxy', 'direct'], { env }), err => {
    assert.match(err.message, /invalid.*JSON/i);
    assert.ok(err.message.includes(env.GR8R_CONFIG));
    assert.ok(!err.message.includes('private'));
    return true;
  });
  assert.equal(fs.readFileSync(env.GR8R_CONFIG, 'utf8'), broken);
});

for (const failure of ['write', 'rename']) {
  test(`config ${failure} failure removes the temporary file`, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-config-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'config.json');
    if (failure === 'rename') fs.mkdirSync(file);
    else {
      fs.writeFileSync(file, '{}');
      const write = fs.writeFileSync;
      t.mock.method(fs, 'writeFileSync', target => {
        write(target, 'partial');
        throw new Error('disk full');
      });
    }
    assert.throws(() => writeUserConfig({ token: 'secret' }, { GR8R_CONFIG: file }));
    if (failure === 'write') assert.equal(fs.readFileSync(file, 'utf8'), '{}');
    assert.deepEqual(fs.readdirSync(dir), ['config.json']);
  });
}

test('pr-sync rejects invalid --pr numbers before contacting the server', async t => {
  const requests = [];
  const { url, env } = await startEndpoint(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push([req.url, JSON.parse(body).pullRequests[0].number]);
    res.end('{}');
  });
  const sync = number => invoke(['--url', url, '--token', 'test', 'pr-sync', '--repo', 'owner/repo', `--pr=${number}`], { env });
  for (const number of ['0', '000', '-1', '1.5', 'NaN', '1e3', '9007199254740993']) await assert.rejects(sync(number), /--pr.*positive integer/);
  assert.deepEqual(requests, []);
  await sync('0042');
  assert.deepEqual(requests, [['/api/github/pull-requests', 42]]);
});

test('file download rejects unsafe remote names unless an explicit destination is supplied', async t => {
  const { dir, download } = await downloadFixture(t);
  for (const name of ['../escaped.txt', path.join(dir, 'absolute.txt'), 'a/b', 'a\\b', 'C:file', '', '.', '..']) {
    await assert.rejects(download(name), /filename.*--output/i);
  }
  assert.deepEqual(fs.readdirSync(dir), ['downloads']);
  await download('../escaped.txt', '-o', 'chosen.txt');
  assert.equal(fs.readFileSync('chosen.txt', 'utf8'), 'contents');
});

test('file download stages privately, preserves regular file permissions and respects umask for new files', { skip: process.platform === 'win32' }, async t => {
  const { download } = await downloadFixture(t);
  const mask = process.umask(0o027);
  t.after(() => process.umask(mask));
  fs.writeFileSync('private.txt', 'original', { mode: 0o600 });
  fs.writeFileSync('shared.txt', 'original');
  fs.chmodSync('shared.txt', 0o664);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (fd, data) => {
    assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600);
    write(fd, data);
  });
  for (const [file, mode] of [
    ['private.txt', 0o600],
    ['shared.txt', 0o664],
    ['new.txt', 0o640],
  ]) {
    await download('remote.txt', '--output', file);
    assert.equal(fs.readFileSync(file, 'utf8'), 'contents');
    assert.equal(fs.statSync(file).mode & 0o777, mode);
  }
  await download('default.txt');
  assert.equal(fs.statSync('default.txt').mode & 0o777, 0o640);
});

for (const outcome of ['denied', 'ignored']) {
  test(`file download keeps only owner permissions when restoring the original group is ${outcome}`, { skip: process.platform === 'win32' }, async t => {
    const { download } = await downloadFixture(t);
    const file = 'restricted.txt';
    fs.writeFileSync(file, 'original');
    const gid = fs.statSync(file).gid + 1;
    const lstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (name, opts) => {
      const stat = lstat(name, opts);
      if (name === file) stat.gid = gid;
      return stat;
    });
    const chown = t.mock.method(fs, 'fchownSync', () => {
      if (outcome === 'denied') throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    });
    for (const mode of [0o640, 0o604]) {
      fs.chmodSync(file, mode);
      await download('remote.txt', '--output', file);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.deepEqual(chown.mock.calls.at(-1).arguments.slice(1), [-1, gid]);
    }
  });
}

test('file download never overwrites by default and replaces explicit destinations atomically', async t => {
  const { download } = await downloadFixture(t);
  await download('report.txt');
  assert.equal(fs.readFileSync('report.txt', 'utf8'), 'contents');
  fs.writeFileSync('report.txt', 'original');
  await assert.rejects(download('report.txt'), /exists/i);
  assert.equal(fs.readFileSync('report.txt', 'utf8'), 'original');
  fs.symlinkSync('report.txt', 'link.txt');
  await assert.rejects(download('link.txt'), /exists/i);
  await download('remote.txt', '-o', 'link.txt');
  assert.equal(fs.readFileSync('link.txt', 'utf8'), 'contents');
  assert.equal(fs.readFileSync('report.txt', 'utf8'), 'original');
  fs.mkdirSync('folder');
  await assert.rejects(download('remote.txt', '-o', 'folder'));
  assert.deepEqual(fs.readdirSync('.').sort(), ['folder', 'link.txt', 'report.txt']);
});

for (const code of ['EPERM', 'ENOTSUP', 'EXDEV']) {
  test(`file download preserves no-overwrite behavior when hard links fail with ${code}`, async t => {
    const { download } = await downloadFixture(t);
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === 'report.txt') assert.ok(!fs.readdirSync('.').some(name => name.endsWith('.tmp')));
      return open(file, ...args);
    });
    t.mock.method(fs, 'linkSync', () => {
      throw Object.assign(new Error(code), { code });
    });
    await download('report.txt');
    assert.equal(fs.readFileSync('report.txt', 'utf8'), 'contents');
    fs.writeFileSync('report.txt', 'original');
    await assert.rejects(download('report.txt'), /exists/i);
    assert.equal(fs.readFileSync('report.txt', 'utf8'), 'original');
    assert.deepEqual(fs.readdirSync('.'), ['report.txt']);
  });
}

for (const operation of ['writeFileSync', 'closeSync']) {
  test(`file download removes an incomplete file on ${operation} failure without hard links`, async t => {
    const { download } = await downloadFixture(t);
    const original = fs[operation];
    let fd;
    t.mock.method(fs, 'linkSync', () => {
      t.mock.method(fs, operation, target => {
        fd = target;
        if (operation === 'closeSync') original(target);
        else original(target, 'partial');
        throw new Error('disk full');
      });
      throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' });
    });
    await assert.rejects(download('report.txt'), /disk full/);
    assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
    assert.deepEqual(fs.readdirSync('.'), []);
  });
}

async function downloadFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-download-'));
  const cwd = process.cwd();
  t.after(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, 'downloads'));
  process.chdir(path.join(dir, 'downloads'));
  let name;
  const { url, env } = await startEndpoint(t, (req, res) => {
    res.end(req.url === '/api/files' ? JSON.stringify({ files: [{ id: 'file', blobId: 'blob', name }] }) : 'contents');
  });
  const download = (remote, ...args) => {
    name = remote;
    return invoke(['file', 'download', 'file', ...args], { env: { ...env, GR8R_URL: url, GR8R_TOKEN: 'test' } });
  };
  return { dir, download };
}

test('gr8r help shows command usage, supported flags, vocabulary, and examples', async () => {
  const task = await invoke(['task', 'create', '--help']);
  assert.equal(task.code, 0);
  assert.equal(task.stderr, '');
  assert.match(task.stdout, /^Usage: gr8r task create\b/);
  assert.match(task.stdout, /-p, --project <[^>]+>/);
  assert.match(task.stdout, /-s, --status <backlog\|todo\|progress\|review\|done\|canceled>/);
  assert.match(task.stdout, /--priority <urgent\|high\|medium\|low\|none>/);
  assert.match(task.stdout, /Global flags:.*--json/);
  assert.match(task.stdout, /Examples?:\n {2}gr8r task create "/);
  assert.doesNotMatch(task.stdout, /--archived|--add-milestone|^Commands:/m);

  const tasks = await invoke(['tasks', '-h']);
  assert.equal(tasks.code, 0);
  assert.match(tasks.stdout, /--status <backlog\|todo\|progress\|review\|done\|canceled\|open>/);
  const project = await invoke(['project', 'update', '--help']);
  assert.equal(project.code, 0);
  assert.match(project.stdout, /--status <planning\|active\|risk\|hold\|complete>/);

  const comment = await invoke(['comment', 'add', 'PID-201', '--help']);
  assert.equal(comment.code, 0);
  assert.match(comment.stdout, /^Usage: gr8r comment add <task-ref>/);
  assert.match(comment.stdout, /--body-file <[^>]+>/);
  assert.match(comment.stdout, /--needs-owner/);
  assert.doesNotMatch(comment.stdout, /--priority|--project/);

  const projects = await invoke(['projects', '--help']);
  assert.equal(projects.code, 0);
  assert.match(projects.stdout, /^Usage: gr8r projects\b/);
  assert.match(projects.stdout, /--archived/);
});

test('gr8r help recognizes command groups and aliases and reports unknown commands', async () => {
  const top = await invoke([]);
  assert.match(top.stdout, /^gr8r — CLI for Gr8r Studio/);
  assert.deepEqual(await invoke(['--help']), top);

  const group = await invoke(['task', '--help']);
  assert.equal(group.code, 0);
  assert.match(group.stdout, /Subcommands:.*\bcreate\b/);
  const alias = await invoke(['subtask', 'delete', '--help']);
  assert.equal(alias.code, 0);
  assert.match(alias.stdout, /^Usage: gr8r subtask delete <task-ref> <subtask-id>/);
  const inbox = await invoke(['inbox', '--help']);
  assert.equal(inbox.code, 0);
  assert.match(inbox.stdout, /^Usage: gr8r inbox \[flags\]/);
  assert.match(inbox.stdout, /--unread/);

  const list = await invoke(['project', 'list', '--help']);
  assert.equal(list.code, 0);
  assert.match(list.stdout, /^Usage: gr8r project list \[flags\]/);

  const unknown = await invoke(['project', 'not-a-command', '--help']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Unknown subcommand: project not-a-command/);
  assert.match(unknown.stderr, /gr8r project --help/);
  const unknownCommand = await invoke(['no-such-command', '--help']);
  assert.equal(unknownCommand.code, 1);
  assert.match(unknownCommand.stderr, /Unknown command: no-such-command/);
  assert.match(unknownCommand.stderr, /gr8r --help/);
});

test('gr8r rejects operands that fixed-arity commands cannot consume', async () => {
  const env = { GR8R_URL: 'http://127.0.0.1:1', GR8R_TOKEN: 'unused', GR8R_CONFIG: '/dev/null' };
  const cases = [
    ['tasks GR8', 'tasks', 'GR8'],
    ['task list GR8', 'tasks', 'GR8'],
    ['inbox extra', 'inbox', 'extra'],
    ['status extra', 'status', 'extra'],
    ['workspace extra', 'status', 'extra'],
    ['projects extra', 'projects', 'extra'],
    ['project view A B', 'project view', 'B'],
    ['project create A --name B', 'project create', 'A'],
    ['config show extra', 'config show', 'extra'],
    ['task claim GR8-201 --next', 'task claim', 'GR8-201'],
    ['task start GR8-201 extra', 'task start', 'extra'],
    ['subtask list GR8-201 extra', 'subtask list', 'extra'],
    ['subtask done GR8-201 1 --all', 'subtask done', '1'],
    ['comment add GR8-201 one extra', 'comment add', 'extra'],
    ['comment update GR8-201 c_1 extra --body replacement', 'comment update', 'extra'],
    ['inbox read extra --all', 'inbox read', 'extra'],
    ['doc update runbook extra', 'doc update', 'extra'],
    ['pr-sync first.json extra', 'pr-sync', 'extra'],
    ['search extra --query word', 'search', 'extra'],
  ];
  for (const [command, label, operand] of cases) {
    const suffix = label === 'tasks' ? 'To filter by project, use: gr8r tasks -p GR8' : `Run: gr8r ${label} --help`;
    await assert.rejects(invoke(command.split(' '), { env }), { message: `Unexpected argument "${operand}" for "${label}". ${suffix}` });
  }
});

async function startCliWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-batch-cli-'));
  const srv = await startServer({ dataFile: path.join(dir, 'state.sqlite'), distDir: dir, token: 'gr8r-secret', trustBootstrap: 'none' });
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const env = { GR8R_URL: `http://127.0.0.1:${srv.port}`, GR8R_TOKEN: 'gr8r-secret', GR8R_CONFIG: path.join(dir, 'config.json') };
  const run = (argv, options) => invoke(argv, { env, ...options });
  return { dir, env, run, json: async (argv, options) => JSON.parse((await run([...argv, '--json'], options)).stdout) };
}

test('CLI follows inbox pages by default and respects an explicit limit', async t => {
  const { env, json } = await startCliWorkspace(t);
  const notifs = Array.from({ length: 405 }, (_, i) => ({ id: `n${i}`, at: i, read: false }));
  const client = new Gr8rClient({ env });
  await client.request('POST', '/sync', { baseRev: 0, state: { data: { tasks: [], notifs } } });
  const all = await json(['inbox', '--unread']);
  assert.deepEqual(
    all.notifications.map(n => n.id),
    notifs.reverse().map(n => n.id),
  );
  assert.equal((await json(['inbox', '--limit', '1'])).notifications.length, 1);
});

test('the CLI shows an archived project on task creation and inspection', async t => {
  const { json, run } = await startCliWorkspace(t);
  await json(['project', 'create', 'Alpha', '--key', 'AA']);
  await json(['project', 'update', 'AA', '--archive']);
  assert.match((await run(['task', 'create', 'First', '-p', 'AA'])).stdout, /project archived/);
  assert.match((await run(['task', 'view', 'AA-201'])).stdout, /project archived/);
  assert.match((await run(['tasks', '-p', 'AA'])).stdout, /project archived/);
  await json(['project', 'update', 'AA', '--restore']);
  assert.equal((await json(['task', 'view', 'AA-201'])).task.projectArchived, false);
  assert.doesNotMatch((await run(['task', 'view', 'AA-201'])).stdout, /archived/);
});

test('batch updates commit once per resolved task and preserve the guarded revision', async t => {
  const { json, run } = await startCliWorkspace(t);
  await json(['project', 'create', 'Alpha', '--key', 'AA']);
  const { task } = await json(['task', 'create', 'First', '-p', 'AA']);
  const { rev } = await json(['task', 'create', 'Second', '-p', 'AA']);
  const args = ['task', 'update', task.id, task.key, 'AA-202', '--comment', 'Once', '--if-rev', String(rev)];
  const updated = await json(args);
  assert.equal(updated.rev, rev + 2);
  assert.deepEqual(
    updated.results.map(item => [item.rev, item.task.key]),
    [
      [rev + 1, 'AA-201'],
      [rev + 2, 'AA-202'],
    ],
  );
  await assert.rejects(run(args), /conflict/);
  assert.equal((await json(['task', 'view', task.id])).comments.length, 1);
});

test('gr8r batches task views and changes, reports newly unblocked tasks, and records receipts', async t => {
  const { json, run, env } = await startCliWorkspace(t);
  const withSession = { env: { ...env, PI_SESSION_ID: '77f2d5c7-45a1-4bc6-b0af-89640bd02644', PI_SESSION_NAME: 'batch worker' } };
  await json(['project', 'create', 'Alpha', '--key', 'AA']);
  await json(['project', 'create', 'Bravo', '--key', 'BB']);
  await json(['project', 'create', 'Other', '--key', 'CC']);
  assert.equal((await json(['project', 'get', 'AA'])).project.key, 'AA');
  const projects = (await json(['project', 'ls'])).projects.map(project => project.key);
  assert.deepEqual(new Set(projects.filter(key => ['AA', 'BB', 'CC'].includes(key))), new Set(['AA', 'BB', 'CC']));

  await json(['task', 'create', 'Foundation', '-p', 'AA', '--tag', 'backend', '--description', 'Original']);
  await json(['task', 'create', 'Second gate', '-p', 'AA']);
  const follow = await json(
    [
      'task',
      'create',
      'Follow-up',
      '-p',
      'AA',
      '--depends-on',
      'AA-201',
      '--blocked-by',
      'AA-202',
      '--discovered-from',
      'AA-201',
      '--commit',
      'first',
      '--pr',
      'owner/repo#1',
      '--verified',
      'Created the follow-up',
      '--body',
      'Initial body',
    ],
    withSession,
  );
  assert.deepEqual(follow.task.depKeys, ['AA-201', 'AA-202']);
  assert.equal(follow.task.discoveredFromKey, 'AA-201');
  assert.equal(follow.task.descMarkdown, 'Initial body');
  assert.equal(follow.task.receipt.commit, 'first');
  assert.equal(follow.task.receipt.pr, 'owner/repo#1');
  assert.equal(follow.task.receipt.verified, 'Created the follow-up');
  await json(['task', 'create', 'Second project', '-p', 'BB']);
  await json(['task', 'create', 'Third project', '-p', 'CC']);
  const receipt = await json(['task', 'set', 'AA-201', '--add-label', 'frontend', '--status', 'working', '--verified', 'Edits verified'], withSession);
  assert.deepEqual(receipt.task.labels, ['backend', 'frontend']);
  assert.equal(receipt.task.status, 'progress');
  assert.equal(receipt.task.receipt.verified, 'Edits verified');
  const updated = await json(['task', 'edit', 'AA-201', 'BB-201', '--label', 'backend', '--status', 'in_review']);
  assert.deepEqual(
    updated.results.map(({ task }) => [task.key, task.status, task.labels]),
    [
      ['AA-201', 'review', ['backend']],
      ['BB-201', 'review', ['backend']],
    ],
  );
  assert.equal(updated.rev, updated.results[1].rev);

  const listed = await json(['task', 'ls', '-p', 'AA,BB', '-s', 'in-review,queued', '-n', '20']);
  assert.deepEqual(new Set(listed.tasks.map(task => task.key)), new Set(['AA-201', 'AA-202', 'AA-203', 'BB-201']));
  const limited = await json(['tasks', '-p', 'AA,BB', '--sort', 'title', '-n', '1']);
  assert.deepEqual(
    limited.tasks.map(task => task.key),
    ['AA-203'],
  );

  const single = await json(['task', 'get', 'AA-201']);
  assert.equal(single.task.key, 'AA-201');
  assert.ok(single.subIssues && single.comments && single.activity);
  const many = await json(['task', 'show', 'AA-201', 'AA-203']);
  assert.deepEqual(
    many.tasks.map(task => task.key),
    ['AA-201', 'AA-203'],
  );
  assert.ok(many.tasks[0].comments && many.tasks[1].activity);
  const done = await json(
    ['task', 'complete', 'AA-201', 'BB-201', '--comment', '-', '--commit', 'abc', '--pr', 'owner/repo#2', '--verified', 'Checks passed'],
    {
      ...withSession,
      stdin: 'Verified live\nSecond line',
    },
  );
  assert.deepEqual(
    done.results.map(({ task }) => task.status),
    ['done', 'done'],
  );
  assert.equal(done.results[0].unblocked, undefined);
  assert.equal(done.results[0].task.receipt.sessionId, withSession.env.PI_SESSION_ID);
  // Repeating task done from a second session without new receipt flags preserves the original completion receipt.
  await json(['task', 'done', 'AA-201'], { env: { ...env, PI_SESSION_ID: 'other-session-999', PI_SESSION_NAME: 'other worker' } });
  assert.equal((await json(['task', 'view', 'AA-201'])).task.receipt.sessionId, withSession.env.PI_SESSION_ID);
  assert.equal((await json(['task', 'view', 'AA-201'])).task.receipt.agent, 'pi:batch worker');
  const cancellation = await run(['task', 'cancel', 'AA-202']);
  assert.match(cancellation.stdout, /Unblocked: AA-203 \(Follow-up\)/);
  const view = await run(['task', 'view', 'AA-201', 'AA-203']);
  assert.match(view.stdout, /Spawned follow-ups: AA-203/);
  assert.match(
    view.stdout,
    /Receipt:\n {2}summary: Verified live\n {2}commit: abc\n {2}pr: owner\/repo#2\n {2}verified: Checks passed\n {2}agent: pi:batch worker/,
  );
  assert.match(view.stdout, /Discovered from: AA-201/);

  const output = [];
  const args = ['task', 'update', 'AA-203', 'AA-999', 'AA-202', '--status', 'started', '--json'];
  await assert.rejects(runCli(args, { env, stdout: line => output.push(line) }), {
    message: 'Stopped at AA-999: Task not found: AA-999',
  });
  assert.deepEqual(
    JSON.parse(output.join('\n')).results.map(result => result.task.key),
    ['AA-203'],
  );
  assert.deepEqual(
    (await json(['task', 'view', 'AA-203', 'AA-202'])).tasks.map(task => task.status),
    ['progress', 'canceled'],
  );
  assert.equal((await json(['activity', '-n', '1'])).activity.length, 1);
});

test('gr8r reads stdin only when explicitly passed - and handles open pipes without reading stdin', async t => {
  const { json, run, env } = await startCliWorkspace(t);
  await json(['project', 'create', 'Alpha', '--key', 'AA']);
  const { task } = await json(['task', 'create', 'Write it', '-p', 'AA', '--desc', '-', '--subtask', 'First', '--subtask', 'Second', '--subtask', 'Third'], {
    stdin: 'Piped **description**.',
  });
  assert.equal(task.descMarkdown, 'Piped **description**.');
  const { task: updated } = await json(['task', 'update', 'AA-201', '--status', 'active'], {
    readStdin: () => assert.fail('Task update must not read inherited stdin'),
  });
  assert.equal(updated.descMarkdown, task.descMarkdown);
  assert.equal(updated.status, 'progress');
  const append = await json(['task', 'update', 'AA-201', '--append-desc', '-'], { stdin: 'Explicit appendix' });
  assert.match(append.task.descMarkdown, /Explicit appendix/);
  const doc = await json(['doc', 'create', 'Runbook', '-p', 'AA', '--body', '-'], { stdin: 'Piped **runbook**.' });
  assert.equal(doc.doc.bodyMarkdown, 'Piped **runbook**.');
  assert.equal((await json(['doc', 'list', '-p', 'AA'])).docs[0].slug, 'runbook');
  assert.equal((await json(['doc', 'show', 'runbook', '-p', 'AA'])).doc.bodyMarkdown, 'Piped **runbook**.');

  const { comment } = await json(['task', 'comment', 'AA-201', '--body', '-', '--needs-owner'], { stdin: 'Piped **comment**.' });
  assert.equal(comment.text, 'Piped **comment**.');
  const changed = await json(['comment', 'update', 'AA-201', comment.id, '--body', '-'], { stdin: 'Edited from stdin.' });
  assert.equal(changed.comment.text, 'Edited from stdin.');
  assert.equal(changed.comment.needsOwner, true);
  assert.equal(changed.comment.taskKey, 'AA-201');
  const cleared = await json(['comment', 'update', 'AA-201', comment.id, '--clear-needs-owner'], {
    readStdin: () => assert.fail('Flag-only comment update must not read inherited stdin'),
  });
  assert.equal(cleared.comment.needsOwner, false);
  assert.equal(cleared.comment.text, 'Edited from stdin.');
  assert.equal((await json(['inbox', '-n', '1'])).notifications.length, 1);

  assert.match((await run(['subtask', 'ls', 'AA-201'])).stdout, /1\. \[ \].*First/);
  await assert.rejects(json(['subtask', 'done', 'AA-201', '1', 'Missing']), /Subtask "Missing" not found/);
  assert.equal((await json(['task', 'view', 'AA-201'])).task.subtaskDoneCount, 0);
  const checked = await json(['subtask', 'check', 'AA-201', '1', 'SECOND']);
  assert.deepEqual(
    checked.results.map(({ subtask }) => [subtask.title, subtask.done]),
    [
      ['First', true],
      ['Second', true],
    ],
  );
  assert.equal((await json(['subtask', 'done', 'AA-201', '--all'])).task.subtaskDoneCount, 3);

  // Slow producer (>50ms) piped with `--desc -` reads to EOF instead of silently dropping text, while an open pipe without `-` never blocks.
  const cliPath = fileURLToPath(new URL('../../cli/gr8r.js', import.meta.url));
  const slowPipeCreate = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, 'task', 'create', 'From slow pipe', '-p', 'AA', '--desc', '-', '--json'], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', d => (out += d));
    child.stderr.on('data', d => (err += d));
    child.on('error', reject);
    setTimeout(() => {
      child.stdin.end('Delayed **spec body**');
    }, 120);
    child.on('close', code => resolve({ code, out, err }));
  });
  assert.equal(slowPipeCreate.code, 0, slowPipeCreate.err);
  assert.equal(JSON.parse(slowPipeCreate.out).task.descMarkdown, 'Delayed **spec body**');

  const openPipeCreate = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, 'task', 'create', 'From open pipe', '-p', 'AA', '--json'], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', d => (out += d));
    child.stderr.on('data', d => (err += d));
    child.on('error', reject);
    child.on('close', code => {
      child.stdin.destroy();
      resolve({ code, out, err });
    });
  });
  assert.equal(openPipeCreate.code, 0, openPipeCreate.err);
  assert.equal(JSON.parse(openPipeCreate.out).task.title, 'From open pipe');
});

test('gr8r preserves startup session-info records past 64 KiB, prefers later renames, and forwards claim TTL and session ID', async t => {
  const { dir, env, json } = await startCliWorkspace(t);
  const sessionFile = path.join(dir, 'session.jsonl');
  const entry = name => JSON.stringify({ type: 'session_info', name }) + '\n';
  const old = entry('startup worker');
  const pretend = entry('partial record');
  const message = JSON.stringify({ type: 'message', content: 'x'.repeat(65536 - Buffer.byteLength(pretend) - 32) });
  fs.writeFileSync(
    sessionFile,
    old + 'x'.repeat(2 * 1024 * 1024) + '\nnot-json:' + pretend + (message + '\n').padEnd(65536 - Buffer.byteLength(pretend), '\n'),
  );
  assert.equal(resolveSessionNameFromFile(sessionFile), 'startup worker');
  fs.appendFileSync(sessionFile, entry('recent worker') + '{"type":');
  assert.equal(resolveSessionNameFromFile(sessionFile), 'recent worker');
  const splitFile = path.join(dir, 'split-utf8.jsonl');
  const utf8Line = entry('aaaaaézzzzz');
  const splitOffset = utf8Line.indexOf('é');
  const splitBuf = Buffer.concat([Buffer.alloc(65535 - splitOffset - 1, 0x78), Buffer.from('\n' + utf8Line, 'utf8')]);
  assert.equal(splitBuf[65535], 0xc3);
  fs.writeFileSync(splitFile, splitBuf);
  assert.equal(resolveSessionNameFromFile(splitFile), 'aaaaaézzzzz');
  const opts = { env: { ...env, PI_SESSION_FILE: sessionFile, PI_SESSION_ID: 'sess-42' } };

  await json(['project', 'create', 'Alpha', '--key', 'AA']);
  await json(['task', 'create', 'First work item', '-p', 'AA']);
  await json(['task', 'create', 'Second work item', '-p', 'AA']);
  const first = await json(['task', 'claim', 'AA-201', '--ttl', '3h'], opts);
  assert.equal(first.task.claimedBy, 'pi:recent worker');
  assert.equal(first.task.claimedSessionId, 'sess-42');
  assert.equal(first.task.claimExpiresAt - first.task.claimedAt, 3 * 60 * 60 * 1000);
  const next = await json(['task', 'claim', '--next', '-p', 'AA', '--ttl', '15m'], opts);
  assert.equal(next.task.key, 'AA-202');
  assert.equal(next.task.claimedSessionId, 'sess-42');
  assert.equal(next.task.claimExpiresAt - next.task.claimedAt, 15 * 60 * 1000);
  const renewed = await json(['task', 'claim', 'AA-202', '--ttl', '4h'], opts);
  assert.equal(renewed.task.claimExpiresAt - renewed.task.claimedAt, 4 * 60 * 60 * 1000);
  assert.ok(renewed.task.claimExpiresAt > next.task.claimExpiresAt);
});

test('gr8r sends only GitHub credentials to GitHub and refreshes task PRs without unlinking them', async t => {
  const { env, json } = await startCliWorkspace(t);
  const requests = [];
  let includeTask = true;
  const mergedAt = '2026-12-01T11:53:00Z';
  const github = http.createServer((req, res) => {
    const number = Number(req.url.split('/').at(-1));
    requests.push({ path: req.url, authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        title: includeTask ? 'AA-201 initial title' : `Updated title for #${number}`,
        body: 'No reference here',
        state: includeTask || number === 12 ? 'open' : 'closed',
        merged_at: !includeTask && number === 11 ? mergedAt : null,
        head: { ref: 'topic' },
        html_url: `https://github.com/owner/repo/pull/${number}`,
      }),
    );
  });
  await new Promise(resolve => github.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => github.close(resolve)));
  const nodeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (target, init) => {
    const url = new URL(target);
    assert.equal(url.origin, 'https://api.github.com');
    return nodeFetch(`http://127.0.0.1:${github.address().port}${url.pathname}`, init);
  });

  await json(['project', 'create', 'Alpha', '--key', 'AA']);
  await json(['task', 'create', 'Work item', '-p', 'AA']);
  await json(['--url', env.GR8R_URL, 'pr-sync', '--url', 'https://github.com/owner/repo/pull/11', '--url=https://github.com/owner/repo/pull/12'], {
    env: { ...env, GITHUB_TOKEN: env.GR8R_TOKEN },
  });
  assert.deepEqual(requests.splice(0), [
    { path: '/repos/owner/repo/pulls/11', authorization: undefined },
    { path: '/repos/owner/repo/pulls/12', authorization: undefined },
  ]);
  assert.deepEqual(
    (await json(['task', 'view', 'AA-201'])).task.prs.map(pr => pr.number),
    [11, 12],
  );
  includeTask = false;
  await json(['pr-sync', '--task', 'AA-201'], { env: { ...env, GITHUB_TOKEN: 'github-only' } });
  assert.deepEqual(requests.splice(0), [
    { path: '/repos/owner/repo/pulls/11', authorization: 'Bearer github-only' },
    { path: '/repos/owner/repo/pulls/12', authorization: 'Bearer github-only' },
  ]);
  const { task } = await json(['task', 'view', 'AA-201']);
  assert.deepEqual(
    task.prs.map(pr => [pr.number, pr.title, pr.state]),
    [
      [11, 'Updated title for #11', 'merged'],
      [12, 'Updated title for #12', 'open'],
    ],
  );
  assert.equal(task.prs[0].mergedAt, Date.parse(mergedAt));
  assert.equal(task.prs[0].mergedAtExact, true);
  await json(['pr-sync', 'https://github.com/owner/repo/pull/12']);
  assert.deepEqual(requests.splice(0), [{ path: '/repos/owner/repo/pulls/12', authorization: undefined }]);
  await assert.rejects(json(['pr-sync', '--url', 'https://example.org/owner/repo/pull/11']), /Expected a GitHub pull request URL/);
  assert.deepEqual(requests, []);
});

test('gr8r CLI manages config, projects, tasks, Markdown stdin, subtasks, comments, and HTTP CONNECT proxy', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-cli-'));
  const distDir = path.join(dir, 'dist');
  fs.mkdirSync(distDir);
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>gr8r</title>');

  const srv = await startServer({ dataFile: path.join(dir, 'state.sqlite'), distDir, token: 'cli-secret' });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const proxy = await startHttpProxy();

  t.after(async () => {
    await proxy.close();
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const env = {
    HOME: dir,
    GR8R_CONFIG: path.join(dir, 'config.json'),
  };

  const unconfigured = new Gr8rClient({ env });
  assert.equal(unconfigured.apiBase, 'https://m1-mbp.tail854973.ts.net:8443/api');

  // Pre-connect timeout stamps ETIMEDOUT and enters the .ts.net auto-proxy check.
  const blackholeClient = new Gr8rClient({ url: 'http://100.64.0.1:8443', proxy: '', env });
  await assert.rejects(
    () => blackholeClient.sendRaw('/health', { timeoutMs: 40 }),
    err => {
      assert.ok(['ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED'].includes(err?.code));
      return true;
    },
  );

  const slowSrv = http.createServer(() => {});
  await new Promise(resolve => slowSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => slowSrv.close(resolve)));
  const slowClient = new Gr8rClient({ url: `http://127.0.0.1:${slowSrv.address().port}`, proxy: '', env });
  await assert.rejects(
    () => slowClient.sendRaw('/health', { timeoutMs: 40 }),
    err => err?.code === 'ERR_HTTP_REQUEST_TIMEOUT',
  );

  let r = await invoke(['config', 'set', '--url', baseUrl, '--proxy', proxy.url], { env });
  assert.equal(r.code, 0);

  r = await invoke(['config', 'show', '--json'], { env });
  assert.equal(r.code, 0);
  const cfgInfo = JSON.parse(r.stdout);
  assert.equal(cfgInfo.reachable, true);
  assert.equal(cfgInfo.proxy, proxy.url);
  assert.ok(proxy.hits >= 2);

  r = await invoke(['project', 'create', 'Pi Durable', '--key', 'PID', '--status', 'active', '--json'], { env });
  const createdProj = JSON.parse(r.stdout);
  assert.equal(createdProj.project.key, 'PID');

  r = await invoke(['project', 'update', 'PID', '--add-milestone', 'GA@2026-11-30', '--json'], { env });
  assert.deepEqual(JSON.parse(r.stdout).project.milestones, [{ name: 'GA', date: '2026-11-30' }]);

  r = await invoke(['project', 'update', 'PID', '--remove-milestone', 'GA@2026-11-30', '--json'], { env });
  assert.deepEqual(JSON.parse(r.stdout).project.milestones, []);

  const md = '#### Goal\n\nWire **UsageDoc** in `chat-projection.ts`.\n\n- Root turns\n- Child runs';
  r = await invoke(
    [
      'task',
      'create',
      'Slice 1: Usage Ledger',
      '-p',
      'PID',
      '--priority',
      'high',
      '-a',
      'me',
      '-l',
      'backend,frontend',
      '--due',
      '2026-11-16',
      '--subtask',
      'Wire projection',
      '--subtask',
      'Verify live',
      '--desc',
      '-',
      '--json',
    ],
    { env, stdin: md },
  );
  const createdTask = JSON.parse(r.stdout);
  assert.equal(createdTask.task.key, 'PID-201');
  assert.deepEqual(createdTask.task.labels, ['backend', 'frontend']);
  assert.equal(createdTask.task.subtasks.length, 2);

  r = await invoke(['task', 'view', 'PID-201'], { env });
  assert.match(r.stdout, /PID-201\s+Slice 1: Usage Ledger/);
  assert.match(r.stdout, /Wire \*\*UsageDoc\*\* in `chat-projection\.ts`\./);

  const [sub1, sub2] = createdTask.task.subtasks;
  r = await invoke(['subtask', 'done', 'PID-201', sub1.id, '--note', 'Shipped in PR #42', '--json'], { env });
  assert.equal(JSON.parse(r.stdout).subtask.done, true);

  r = await invoke(['subtask', 'promote', 'PID-201', sub2.id, '--json'], { env });
  assert.equal(JSON.parse(r.stdout).task.key, 'PID-202');

  r = await invoke(['task', 'done', 'PID-201', '--comment', 'Merged sha abc1234 and verified live', '--json'], { env });
  const donePayload = JSON.parse(r.stdout);
  assert.equal(donePayload.task.status, 'done');
  assert.equal(donePayload.comment.text, 'Merged sha abc1234 and verified live');

  r = await invoke(['search', 'UsageDoc', '--json'], { env });
  assert.equal(JSON.parse(r.stdout).tasks[0].key, 'PID-201');

  r = await invoke(['search', 'Mitch'], { env });
  assert.match(r.stdout, /People \(1\):/);

  r = await invoke(['activity', '-p', 'PID', '--limit', '5', '--json'], { env });
  assert.ok(JSON.parse(r.stdout).activity.length >= 4);

  // Closed consumer pipe before output write triggers EPIPE and exits 0 cleanly.
  const cliPath = fileURLToPath(new URL('../../cli/gr8r.js', import.meta.url));
  const child = spawn(process.execPath, [cliPath, 'tasks', '--json'], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.destroy();
  let stderrText = '';
  child.stderr.on('data', d => {
    stderrText += String(d);
  });
  const exitCode = await new Promise(resolve => child.once('exit', resolve));
  assert.equal(exitCode, 0, stderrText);
  assert.equal(stderrText, '');
});

test('gr8r CLI guides user to GR8R_TOKEN when /api/config bootstrap is disabled, and works with explicit GR8R_TOKEN', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-cli-strict-'));
  const srv = await startServer({ dataFile: path.join(dir, 'state.sqlite'), distDir: dir, token: 'strict-secret', trustBootstrap: 'none' });
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const baseEnv = {
    HOME: dir,
    GR8R_CONFIG: path.join(dir, 'config.json'),
    GR8R_URL: `http://127.0.0.1:${srv.port}`,
  };
  await assert.rejects(() => invoke(['status'], { env: baseEnv }), /requires an explicit token on non-Tailscale routes/);

  const allowed = await invoke(['status', '--json'], { env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' } });
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.equal(JSON.parse(allowed.stdout).rev, 0);

  await invoke(['project', 'create', 'Pi Durable', '--key', 'PID'], { env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' } });
  await invoke(['task', 'create', 'Autofix slice', '-p', 'PID'], { env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' } });
  const syncOut = await invoke(['pr-sync', '--repo', 'fitchmultz/pi-durable', '--pr', '447', '--title', 'feat: autofix (PID-201)', '--state', 'open'], {
    env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' },
  });
  assert.match(syncOut.stdout, /Synced PID-201 -> review/);
  const detailOut = await invoke(['task', 'view', 'PID-201'], { env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' } });
  assert.match(detailOut.stdout, /Pull requests:\n\s+\[open\] fitchmultz\/pi-durable#447/);

  const beforeCancelNotifs = JSON.parse((await invoke(['inbox', '-t', 'PID-201', '--json'], { env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' } })).stdout)
    .notifications.length;
  const cancelOut = await invoke(['task', 'cancel', 'PID-201', '--comment', 'Superseded by PID-202'], {
    env: { ...baseEnv, GR8R_TOKEN: 'strict-secret', PI_SESSION_NAME: 'cancel-worker' },
  });
  assert.match(cancelOut.stdout, /Updated PID-201 -> canceled/);
  const cancelInbox = JSON.parse((await invoke(['inbox', '-t', 'PID-201', '--json'], { env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' } })).stdout);
  assert.equal(cancelInbox.notifications.length, beforeCancelNotifs);
  const canceledView = await invoke(['task', 'view', 'PID-201'], { env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' } });
  assert.match(canceledView.stdout, /Superseded by PID-202/);
  const openAfterCancel = await invoke(['tasks', '-p', 'PID', '-s', 'open', '--json'], {
    env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' },
  });
  assert.equal(JSON.parse(openAfterCancel.stdout).tasks.length, 0);

  const lblCreate = await invoke(['label', 'create', 'Infra', '--color', 'indigo'], {
    env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' },
  });
  assert.match(lblCreate.stdout, /Created label infra/);
  await invoke(['task', 'create', 'Parent initiative', '-p', 'PID', '-l', 'Infra'], {
    env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' },
  });
  await invoke(['task', 'create', 'Child slice', '-p', 'PID', '--parent', 'PID-202'], {
    env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' },
  });
  const parentView = await invoke(['task', 'view', 'PID-202'], {
    env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' },
  });
  assert.match(parentView.stdout, /--- Sub-issues \(0\/1\) ---\n- \[todo\] PID-203\s+Child slice/);

  const claimNext = await invoke(['task', 'claim', '--next', '-p', 'PID', '--agent', 'pi:worker-a'], {
    env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' },
  });
  assert.match(claimNext.stdout, /Claimed PID-202 \[pi:worker-a\] -> progress/);
  await assert.rejects(
    () => invoke(['task', 'claim', 'PID-202', '--agent', 'pi:worker-b'], { env: { ...baseEnv, GR8R_TOKEN: 'strict-secret' } }),
    /already claimed by pi:worker-a/,
  );
  const autoEnv = { ...baseEnv, GR8R_TOKEN: 'strict-secret', PI_SESSION_ID: 'abcdef12-3456-7890-abcd-ef1234567890' };
  await invoke(['comment', 'add', 'PID-202', 'Progress note from Pi session'], { env: autoEnv });
  const viewWithAgent = await invoke(['task', 'view', 'PID-202'], { env: autoEnv });
  assert.match(viewWithAgent.stdout, /Claimed by: pi:worker-a/);
  assert.match(viewWithAgent.stdout, /\[pi:abcdef12\]/);
  const activityOut = await invoke(['activity', '-t', 'PID-202'], { env: autoEnv });
  assert.match(activityOut.stdout, /Mitch Fultz \[pi:abcdef12\] commented on PID-202/);
  await invoke(['task', 'release', 'PID-202', '--status', 'todo'], { env: autoEnv });

  await invoke(['comment', 'add', 'PID-202', 'Need owner sign-off on schema', '--needs-owner'], { env: autoEnv });
  const inboxUnread = await invoke(['inbox', '--unread', '--type', 'blocker'], { env: autoEnv });
  assert.match(inboxUnread.stdout, /Inbox \([1-9]\d* unread\)/);
  assert.match(inboxUnread.stdout, /blocker\s+PID-202/);
  const markRead = await invoke(['inbox', 'read', '--all', '-p', 'PID'], { env: autoEnv });
  assert.match(markRead.stdout, /0 unread remaining/);

  const pngPath = path.join(dir, 'qa-proof.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
  fs.writeFileSync(pngPath, pngBytes);
  const attOut = await invoke(['attach', 'PID-202', pngPath], { env: autoEnv });
  assert.match(attOut.stdout, /Attached qa-proof\.png .* to PID-202/);
  const filesJson = JSON.parse((await invoke(['files', '-t', 'PID-202', '--json'], { env: autoEnv })).stdout);
  assert.equal(filesJson.files.length, 1);
  const viewWithAttachment = await invoke(['task', 'view', 'PID-202'], { env: autoEnv });
  assert.match(viewWithAttachment.stdout, new RegExp(`Attachments \\(1\\): \\[${filesJson.files[0].id}\\] qa-proof\\.png \\([^,]+, persisted\\)`));
  const dlPath = path.join(dir, 'downloaded.png');
  await invoke(['file', 'download', filesJson.files[0].id, '-o', dlPath], { env: autoEnv });
  assert.deepEqual(fs.readFileSync(dlPath), pngBytes);

  await invoke(['doc', 'create', 'Service Runbook', '-p', 'PID', '--pinned', '--body', '-'], {
    env: autoEnv,
    stdin: '#### Verification\n\nVerified live blob upload.',
  });
  const docView = await invoke(['doc', 'view', 'service-runbook', '-p', 'PID'], { env: autoEnv });
  assert.match(docView.stdout, /# Service Runbook/);
  assert.match(docView.stdout, /Verified live blob upload\./);

  const searchOut = await invoke(['search', 'Verified live blob'], { env: autoEnv });
  assert.match(searchOut.stdout, /Docs \(1\):/);
  assert.match(searchOut.stdout, /\[service-runbook\] Service Runbook \(PID\)/);
  const searchFileOut = await invoke(['search', 'qa-proof'], { env: autoEnv });
  assert.match(searchFileOut.stdout, /Files \(1\):\n\s+qa-proof\.png \(PID\)/);

  // Deleting an attachment removes its unreferenced blob from /api/blobs.
  const delBlobId = filesJson.files[0].blobId;
  await invoke(['file', 'delete', filesJson.files[0].id, '--yes'], { env: autoEnv });
  const afterDel = await fetch(`${baseEnv.GR8R_URL}/api/blobs/${delBlobId}`, {
    headers: { authorization: 'Bearer strict-secret' },
  });
  assert.equal(afterDel.status, 404);

  // Failed gr8r attach to a nonexistent task validates target before uploading any blob bytes.
  const blobsDir = path.join(dir, 'blobs');
  const beforeOrphanCount = fs.existsSync(blobsDir) ? fs.readdirSync(blobsDir).length : 0;
  await assert.rejects(() => invoke(['attach', 'PID-999', pngPath], { env: autoEnv }), /Task not found: PID-999/);
  const afterOrphanCount = fs.existsSync(blobsDir) ? fs.readdirSync(blobsDir).length : 0;
  assert.equal(afterOrphanCount, beforeOrphanCount);
});

test('gr8r CLI resolves Pi session identity, supports task create deps, validates per-command flags, and formats inbox/blocks output', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-cli-polish-'));
  const srv = await startServer({ dataFile: path.join(dir, 'state.sqlite'), distDir: dir, token: 'polish-secret' });
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const env = {
    HOME: dir,
    GR8R_CONFIG: path.join(dir, 'config.json'),
    GR8R_URL: `http://127.0.0.1:${srv.port}`,
    GR8R_TOKEN: 'polish-secret',
  };

  // Session identity precedence: --agent / GR8R_AGENT > PI_SESSION_NAME > PI_SESSION_FILE > PI_SESSION_ID (UUID shortened).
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
  assert.equal(new Gr8rClient({ agent: 'custom-cli', env: { ...env, GR8R_AGENT: 'env-agent', PI_SESSION_NAME: 'named' } }).agent, 'custom-cli');
  assert.equal(new Gr8rClient({ env: { ...env, GR8R_AGENT: 'env-agent', PI_SESSION_NAME: 'named' } }).agent, 'env-agent');
  assert.equal(new Gr8rClient({ env: { ...env, PI_SESSION_NAME: 'named', PI_SESSION_FILE: sessionFile } }).agent, 'pi:named');
  assert.equal(
    new Gr8rClient({ env: { ...env, PI_SESSION_FILE: sessionFile, PI_SESSION_ID: '12345678-aaaa-bbbb-cccc-1234567890ab' } }).agent,
    'pi:latest-dogfood-session',
  );
  assert.equal(
    new Gr8rClient({ env: { ...env, PI_SESSION_FILE: path.join(dir, 'missing.jsonl'), PI_SESSION_ID: '12345678-aaaa-bbbb-cccc-1234567890ab' } }).agent,
    'pi:12345678',
  );
  assert.equal(new Gr8rClient({ env: { ...env, PI_SESSION_ID: 'custom-non-uuid' } }).agent, 'pi:custom-non-uuid');

  // Reject unsupported flags per command/subcommand while allowing global flags and aliases.
  await assert.rejects(
    () => invoke(['task', 'create', 'Bad flag', '-p', 'GS', '--add-milestone', 'M1@2026-12-01'], { env }),
    /Flag --add-milestone is not supported for "task create"/,
  );
  await assert.rejects(
    () => invoke(['project', 'delete', 'GS', '--yes', '--status', 'active'], { env }),
    /Flag --status is not supported for "project delete"/,
  );
  await assert.rejects(() => invoke(['task', 'done', 'GS-201', '--status', 'review'], { env }), /Flag --status is not supported for "task done"/);

  await invoke(['project', 'create', 'Dogfood', '--key', 'DOG'], { env });
  await invoke(['task', 'create', 'Base task', '-p', 'DOG'], { env });
  await invoke(['task', 'create', 'Second dep', '-p', 'DOG'], { env });

  // task create accepts --dep, --add-dep, and --deps and populates reverse blocksKeys in task view.
  const depTaskRes = JSON.parse(
    (await invoke(['task', 'create', 'Dependent slice', '-p', 'DOG', '--dep', 'DOG-201', '--add-dep', 'DOG-202', '--json'], { env })).stdout,
  );
  assert.deepEqual(depTaskRes.task.depKeys, ['DOG-201', 'DOG-202']);
  const baseView = await invoke(['task', 'view', 'DOG-201', '--agent', 'pi:viewer'], { env });
  assert.match(baseView.stdout, /Blocks: DOG-203/);

  // Inbox table clips overly long summaries while preserving full text in --json, and omits " — " when snippet is empty.
  const longComment = 'Detailed verification log: ' + 'x'.repeat(140);
  await invoke(['task', 'update', 'DOG-201', '--needs-owner'], { env: { ...env, PI_SESSION_FILE: sessionFile } });
  await invoke(['comment', 'add', 'DOG-202', longComment, '--needs-owner'], { env: { ...env, PI_SESSION_FILE: sessionFile } });

  const inboxTable = await invoke(['inbox', '-p', 'DOG'], { env });
  assert.match(inboxTable.stdout, /pi:latest-dogfood-session/);
  const doneLine = inboxTable.stdout.split('\n').find(l => l.includes('DOG-201'));
  assert.ok(doneLine);
  assert.doesNotMatch(doneLine, /\s—\s*$/);
  const commentLine = inboxTable.stdout.split('\n').find(l => l.includes('DOG-202'));
  assert.ok(commentLine);
  assert.match(commentLine, /…$/);
  assert.doesNotMatch(commentLine, new RegExp('x'.repeat(130)));

  const inboxJson = JSON.parse((await invoke(['inbox', '-p', 'DOG', '--json'], { env })).stdout);
  assert.equal(inboxJson.notifications.find(n => n.taskKey === 'DOG-202').snippet, longComment);
});
