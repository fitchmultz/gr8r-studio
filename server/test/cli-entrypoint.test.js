import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { CLI_PATH, invoke, NULL_CONFIG_ENV, startCliWorkspace } from './cli-fixture.js';
import { parse, record } from './json-helpers.js';

/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {(child: import('node:child_process').ChildProcessByStdio<import('node:stream').Writable, import('node:stream').Readable, import('node:stream').Readable>) => (() => void) | void} [setup]
 * @returns {Promise<{ code: number | null; out: string; err: string }>}
 */
function spawnCli(args, env, setup) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (/** @type {Buffer} */ chunk) => {
      out += chunk.toString();
    });
    child.stderr.on('data', (/** @type {Buffer} */ chunk) => {
      err += chunk.toString();
    });
    const cleanup = setup?.(child);
    child.once('error', error => {
      cleanup?.();
      reject(error);
    });
    child.once('close', code => {
      cleanup?.();
      child.stdin.destroy();
      resolve({ code, out, err });
    });
  });
}

await test('help resolves top-level, groups, aliases, command-scoped flags, and unknown commands', async () => {
  const top = await invoke([]);
  assert.equal(top.code, 0);
  assert.match(top.stdout, /^gr8r — CLI for Gr8r Studio/);
  assert.match(top.stdout, /0 {2}Success\n {2}1 {2}Runtime, API, or command failure\n {2}2 {2}Usage or argument error/);
  assert.deepEqual(await invoke(['--help']), top);

  const taskCreate = await invoke(['task', 'create', '--help']);
  assert.equal(taskCreate.code, 0);
  assert.equal(taskCreate.stderr, '');
  assert.match(taskCreate.stdout, /^Usage: gr8r task create\b/);
  assert.match(taskCreate.stdout, /-p, --project <[^>]+>/);
  assert.match(taskCreate.stdout, /--priority <urgent\|high\|medium\|low\|none>/);
  assert.match(taskCreate.stdout, /Global flags:.*--json/);
  assert.doesNotMatch(taskCreate.stdout, /--archived|--add-milestone|^Commands:/m);

  const commentAdd = await invoke(['comment', 'add', 'PID-201', '--help']);
  assert.equal(commentAdd.code, 0);
  assert.match(commentAdd.stdout, /^Usage: gr8r comment add <task-ref>/);
  assert.match(commentAdd.stdout, /--needs-owner/);
  assert.doesNotMatch(commentAdd.stdout, /--priority|--project/);

  assert.match((await invoke(['task', '--help'])).stdout, /Subcommands:.*\bcreate\b/);
  assert.match((await invoke(['tasks', '-h'])).stdout, /--status <[^>]*\|open>/);
  assert.match((await invoke(['subtask', 'delete', '--help'])).stdout, /^Usage: gr8r subtask delete <task-ref> <subtask-id>/);
  assert.match((await invoke(['project', 'list', '--help'])).stdout, /^Usage: gr8r project list \[flags\]/);

  const unknownSub = await invoke(['project', 'not-a-command', '--help']);
  assert.equal(unknownSub.code, 1);
  assert.match(unknownSub.stderr, /Unknown subcommand: project not-a-command/);
  assert.match(unknownSub.stderr, /gr8r project --help/);

  const unknownCmd = await invoke(['no-such-command', '--help']);
  assert.equal(unknownCmd.code, 1);
  assert.match(unknownCmd.stderr, /Unknown command: no-such-command/);
  assert.match(unknownCmd.stderr, /gr8r --help/);
});

await test('CLI rejects extra operands for fixed-arity commands and unsupported per-command flags', async () => {
  const env = { ...NULL_CONFIG_ENV, GR8R_URL: 'http://127.0.0.1:1', GR8R_TOKEN: 'unused' };
  /** @type {[string, string, string][]} */
  const extraOperandCases = [
    ['tasks GR8', 'tasks', 'GR8'],
    ['task list GR8', 'tasks', 'GR8'],
    ['inbox extra', 'inbox', 'extra'],
    ['status extra', 'status', 'extra'],
    ['project view A B', 'project view', 'B'],
    ['project create A --name B', 'project create', 'A'],
    ['task claim GR8-201 --next', 'task claim', 'GR8-201'],
    ['subtask done GR8-201 1 --all', 'subtask done', '1'],
    ['comment add GR8-201 one extra', 'comment add', 'extra'],
    ['inbox read extra --all', 'inbox read', 'extra'],
    ['doc update runbook extra', 'doc update', 'extra'],
    ['pr-sync first.json extra', 'pr-sync', 'extra'],
    ['search extra --query word', 'search', 'extra'],
  ];
  for (const [command, label, operand] of extraOperandCases) {
    const suffix = label === 'tasks' ? 'To filter by project, use: gr8r tasks -p GR8' : `Run: gr8r ${label} --help`;
    await assert.rejects(invoke(command.split(' '), { env }), { message: `Unexpected argument "${operand}" for "${label}". ${suffix}` });
  }

  await assert.rejects(
    invoke(['task', 'create', 'Bad flag', '-p', 'GS', '--add-milestone', 'M1@2026-12-01'], { env }),
    /Flag --add-milestone is not supported for "task create"/,
  );
  await assert.rejects(invoke(['project', 'delete', 'GS', '--yes', '--status', 'active'], { env }), /Flag --status is not supported for "project delete"/);
  await assert.rejects(invoke(['task', 'done', 'GS-201', '--status', 'review'], { env }), /Flag --status is not supported for "task done"/);
});

await test('real CLI entrypoint maps exit codes, handles slow/open stdin pipes, and exits 0 on EPIPE', async t => {
  for (const args of [['--unsupported'], ['task', 'view']]) {
    const result = spawnSync(process.execPath, [CLI_PATH, ...args], { env: NULL_CONFIG_ENV, encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
  }
  assert.equal(spawnSync(process.execPath, [CLI_PATH, 'unknown'], { env: NULL_CONFIG_ENV }).status, 1);

  const { env, json } = await startCliWorkspace(t);
  await json(['project', 'create', 'Alpha', '--key', 'AA']);
  const spawnEnv = { ...process.env, ...env };

  // Slow stdin producer (>50ms) with `--desc -` reads to EOF instead of dropping text.
  const slowPipe = await spawnCli(['task', 'create', 'From slow pipe', '-p', 'AA', '--desc', '-', '--json'], spawnEnv, child => {
    const timer = setTimeout(() => {
      child.stdin.end('Delayed **spec body**');
    }, 120);
    return () => clearTimeout(timer);
  });
  assert.equal(slowPipe.code, 0, slowPipe.err);
  assert.equal(record(parse(slowPipe.out)['task'])['descMarkdown'], 'Delayed **spec body**');

  // Open stdin pipe without `-` never blocks waiting for EOF.
  const openPipe = await spawnCli(['task', 'create', 'From open pipe', '-p', 'AA', '--json'], spawnEnv);
  assert.equal(openPipe.code, 0, openPipe.err);
  assert.equal(record(parse(openPipe.out)['task'])['title'], 'From open pipe');

  // Closed consumer stdout pipe triggers EPIPE and exits 0 cleanly without stderr noise.
  const epipeChild = spawn(process.execPath, [CLI_PATH, 'tasks', '--json'], {
    env: spawnEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  epipeChild.stdout.destroy();
  let stderrText = '';
  epipeChild.stderr.on('data', (/** @type {Buffer} */ chunk) => {
    stderrText += chunk.toString();
  });
  /** @type {unknown} */
  const exitCode = (await once(epipeChild, 'close'))[0];
  assert.equal(exitCode, 0, stderrText);
  assert.equal(stderrText, '');
});
