import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { invoke, startCliWorkspace, startEndpoint } from './cli-fixture.js';
import { record, required, rows, string } from './json-helpers.js';

/** @param {import('node:test').TestContext} t */
async function downloadFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr8r-download-'));
  const cwd = process.cwd();
  t.after(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, 'downloads'));
  process.chdir(path.join(dir, 'downloads'));
  /** @type {string} */
  let name;
  const { url, env } = await startEndpoint(t, (req, res) => {
    res.end(req.url === '/api/files' ? JSON.stringify({ files: [{ id: 'file', blobId: 'blob', name }] }) : 'contents');
  });
  /** @param {string} remote @param {string[]} args */
  const download = (remote, ...args) => {
    name = remote;
    return invoke(['file', 'download', 'file', ...args], { env: { ...env, GR8R_URL: url, GR8R_TOKEN: 'test' } });
  };
  return { dir, download };
}

await test('file download blocks unsafe remote names, streams stdout safely, and protects existing targets', async t => {
  const { dir, download } = await downloadFixture(t);
  for (const name of ['../escaped.txt', path.join(dir, 'absolute.txt'), 'a/b', 'a\\b', 'C:file', '', '.', '..']) {
    await assert.rejects(download(name), /filename.*--output/i);
  }
  assert.deepEqual(fs.readdirSync(dir), ['downloads']);
  await download('../escaped.txt', '-o', 'chosen.txt');
  assert.equal(fs.readFileSync('chosen.txt', 'utf8'), 'contents');

  // Streaming to stdout uses injected stdout and rejects --json.
  assert.equal((await download('test.bin', '-o', '-')).stdout, 'contents');
  await assert.rejects(download('test.bin', '-o', '-', '--json'), /Cannot use --json with --output -/);

  // Never overwrites by default (regular file or symlink); explicit -o replaces atomically without mutating symlink targets.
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
  assert.deepEqual(fs.readdirSync('.').sort(), ['chosen.txt', 'folder', 'link.txt', 'report.txt']);
});

await test(
  'file download stages privately, preserves modes/umask, and drops group/world bits when fchown fails or is ignored',
  { skip: process.platform === 'win32' },
  async t => {
    const { download } = await downloadFixture(t);
    const mask = process.umask(0o027);
    t.after(() => {
      process.umask(mask);
    });
    fs.writeFileSync('private.txt', 'original', { mode: 0o600 });
    fs.writeFileSync('shared.txt', 'original');
    fs.chmodSync('shared.txt', 0o664);

    const origWrite = fs.writeFileSync;
    const writeMock = t.mock.method(fs, 'writeFileSync', (/** @type {number} */ fd, /** @type {Uint8Array} */ data) => {
      assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600);
      origWrite(fd, data);
    });
    for (const [file, mode] of /** @type {const} */ ([
      ['private.txt', 0o600],
      ['shared.txt', 0o664],
      ['new.txt', 0o640],
    ])) {
      await download('remote.txt', '--output', file);
      assert.equal(fs.readFileSync(file, 'utf8'), 'contents');
      assert.equal(fs.statSync(file).mode & 0o777, mode);
    }
    await download('default.txt');
    assert.equal(fs.statSync('default.txt').mode & 0o777, 0o640);
    writeMock.mock.restore();

    // When restoring the original group is denied or silently ignored, keep only owner permission bits.
    const restricted = 'restricted.txt';
    fs.writeFileSync(restricted, 'original');
    const gid = fs.statSync(restricted).gid + 1;
    const origLstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (/** @type {fs.PathLike} */ target, /** @type {{ bigint?: false; throwIfNoEntry?: boolean }} */ opts) => {
      const stat = origLstat(target, opts);
      if (target === restricted) {
        required(stat).gid = gid;
      }
      return stat;
    });
    let denyChown = true;
    const chown = t.mock.method(fs, 'fchownSync', () => {
      if (denyChown) {
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      }
    });
    for (const denied of [true, false]) {
      denyChown = denied;
      for (const mode of [0o640, 0o604]) {
        fs.chmodSync(restricted, mode);
        await download('remote.txt', '--output', restricted);
        assert.equal(fs.statSync(restricted).mode & 0o777, 0o600);
        assert.deepEqual(required(chown.mock.calls.at(-1)).arguments.slice(1), [-1, gid]);
      }
    }
  },
);

await test('file download preserves no-overwrite and cleans up incomplete files when hard links fail', async t => {
  const { download } = await downloadFixture(t);
  const origOpen = fs.openSync;
  const origClose = fs.closeSync;
  const origWrite = fs.writeFileSync;

  let linkCode = 'EPERM';
  const openMock = t.mock.method(
    fs,
    'openSync',
    (/** @type {fs.PathLike} */ file, /** @type {string | number} */ flags, /** @type {fs.Mode | undefined} */ mode) => {
      if (file === 'report.txt') {
        assert.ok(!fs.readdirSync('.').some(name => name.endsWith('.tmp')));
      }
      return origOpen(file, flags, mode);
    },
  );
  const linkMock = t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error(linkCode), { code: linkCode });
  });
  for (const code of ['EPERM', 'ENOTSUP', 'EXDEV']) {
    linkCode = code;
    await download('report.txt');
    assert.equal(fs.readFileSync('report.txt', 'utf8'), 'contents');
    fs.writeFileSync('report.txt', 'original');
    await assert.rejects(download('report.txt'), /exists/i);
    assert.equal(fs.readFileSync('report.txt', 'utf8'), 'original');
    assert.deepEqual(fs.readdirSync('.'), ['report.txt']);
    fs.rmSync('report.txt');
  }
  openMock.mock.restore();
  linkMock.mock.restore();

  // Failure during writeFileSync or closeSync in the fallback path closes the fd and removes the incomplete file.
  for (const operation of /** @type {const} */ (['writeFileSync', 'closeSync'])) {
    /** @type {number | undefined} */
    let fd;
    /** @type {{ mock: { restore: () => void } } | undefined} */
    let innerMock;
    const fallbackLinkMock = t.mock.method(fs, 'linkSync', () => {
      innerMock = t.mock.method(fs, operation, (/** @type {number} */ target) => {
        fd = target;
        if (operation === 'closeSync') {
          origClose(target);
        } else {
          origWrite(target, 'partial');
        }
        throw new Error('disk full');
      });
      throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' });
    });
    try {
      await assert.rejects(download('report.txt'), /disk full/);
      assert.ok(fd !== undefined);
      assert.throws(() => fs.fstatSync(required(fd)), { code: 'EBADF' });
      assert.deepEqual(fs.readdirSync('.'), []);
    } finally {
      innerMock?.mock.restore();
      fallbackLinkMock.mock.restore();
    }
  }
});

await test('CLI attaches binary files, roundtrips downloads, cleans up blobs, rejects orphan uploads, and searches docs/files', async t => {
  const { dir, url, env, json, run } = await startCliWorkspace(t);
  await json(['project', 'create', 'Pi Durable', '--key', 'PID']);
  await json(['task', 'create', 'Attachment target', '-p', 'PID']);

  const pngPath = path.join(dir, 'qa-proof.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
  fs.writeFileSync(pngPath, pngBytes);

  const attOut = await run(['attach', 'PID-201', pngPath]);
  assert.match(attOut.stdout, /Attached qa-proof\.png .* to PID-201/);
  const filesJson = await json(['files', '-t', 'PID-201']);
  assert.equal(rows(filesJson['files']).length, 1);
  const attachment = required(rows(filesJson['files'])[0]);
  const attachmentId = string(attachment['id']);
  assert.match((await run(['task', 'view', 'PID-201'])).stdout, new RegExp(`Attachments \\(1\\): \\[${attachmentId}\\] qa-proof\\.png \\([^,]+, persisted\\)`));

  const dlPath = path.join(dir, 'downloaded.png');
  await run(['file', 'download', attachmentId, '-o', dlPath]);
  assert.deepEqual(fs.readFileSync(dlPath), pngBytes);

  await run(['doc', 'create', 'Service Runbook', '-p', 'PID', '--pinned', '--body', '-'], {
    stdin: '#### Verification\n\nVerified live blob upload.',
  });
  assert.equal(required(rows((await json(['doc', 'list', '-p', 'PID']))['docs'])[0])['slug'], 'service-runbook');
  assert.equal(record((await json(['doc', 'show', 'service-runbook', '-p', 'PID']))['doc'])['bodyMarkdown'], '#### Verification\n\nVerified live blob upload.');
  const docView = await run(['doc', 'view', 'service-runbook', '-p', 'PID']);
  assert.match(docView.stdout, /# Service Runbook/);
  assert.match(docView.stdout, /Verified live blob upload\./);

  const searchDoc = await run(['search', 'Verified live blob']);
  assert.match(searchDoc.stdout, /Docs \(1\):/);
  assert.match(searchDoc.stdout, /\[service-runbook\] Service Runbook \(PID\)/);
  const searchFile = await run(['search', 'qa-proof']);
  assert.match(searchFile.stdout, /Files \(1\):\n\s+qa-proof\.png \(PID\)/);

  // Deleting an attachment removes its unreferenced blob from /api/blobs.
  const delBlobId = string(attachment['blobId']);
  await run(['file', 'delete', attachmentId, '--yes']);
  const afterDel = await fetch(`${url}/api/blobs/${delBlobId}`, {
    headers: { authorization: `Bearer ${env.GR8R_TOKEN}` },
  });
  assert.equal(afterDel.status, 404);

  // Failed attach to a nonexistent task validates the target before uploading any blob bytes.
  const blobsDir = path.join(dir, 'blobs');
  const beforeOrphanCount = fs.existsSync(blobsDir) ? fs.readdirSync(blobsDir).length : 0;
  await assert.rejects(() => run(['attach', 'PID-999', pngPath]), /Task not found: PID-999/);
  const afterOrphanCount = fs.existsSync(blobsDir) ? fs.readdirSync(blobsDir).length : 0;
  assert.equal(afterOrphanCount, beforeOrphanCount);
});
