import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { Gr8rClient } from '../../cli/client.js';
import { flushImmediate, register } from './extension-harness.js';
import { recoverySession, runCliOutput } from './extension-recovery-harness.js';

await test('recovery uses only confirmed direct mutations, including the applied prefix of a failed batch', async t => {
  const { create, direct, evidence, expect, lifecycle } = await recoverySession(t);
  await create('First');
  await create('Second', { subtasks: ['Check'] });
  const keys = ['AA-201', 'AA-202'];
  for (const input of [
    { action: 'tasks' },
    { action: 'task_view', keys },
    { action: 'search', query: 'First' },
    { action: 'status' },
    { action: 'inbox' },
    { action: 'doc_upsert', project: 'AA', title: 'AA-201' },
    { action: 'doc_view', project: 'AA', doc: 'AA-201' },
    { action: 'task_claim', keys: ['AA-999'] },
  ]) {
    await direct(input);
  }
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  await lifecycle('agent_settled');
  await flushImmediate();
  assert.equal(evidence(), '');
  assert.equal(requests.mock.callCount(), 0);

  const partial = await direct({ action: 'task_update', title: 'Changed', keys: ['AA-201', 'AA-999', 'AA-202'] });
  assert.equal(partial.isError, true);
  await expect(/AA-201 \[\w+\] Changed/);
  assert.doesNotMatch(evidence(), /AA-999|AA-202/);
  await direct({ action: 'task_done', keys: ['AA-201'] });
  assert.equal(evidence(), '');
  await direct({ action: 'task_claim', keys: ['AA-202'] });
  await expect(/AA-202/);
  await direct({ action: 'task_release', keys: ['AA-202'] });
  assert.equal(evidence(), '');
  await direct({ action: 'subtask_done', keys: ['AA-202'], targets: ['1'] });
  await expect(/AA-202 .*subtasks 1\/1/);
  await direct({ action: 'task_done', keys: ['AA-202'] });
  assert.equal(evidence(), '');
  await create('Third');
  await direct({ action: 'comment_add', keys: ['AA-203'], text: 'Private comment' });
  await expect(/AA-203/);
  assert.doesNotMatch(evidence(), /Private comment/);
  await direct({ action: 'task_cancel', keys: ['AA-203'] });
  assert.equal(evidence(), '');
});

await test('recovery checks branch bounds synchronously before turn_end and restores only ancestral receipts', async t => {
  const { direct, branch, evidence, expect, lifecycle, ctx } = await recoverySession(t);
  await direct({ action: 'task_create', project: 'AA', title: 'Before' });
  const firstEntry = branch.at(-1);
  assert.ok(firstEntry);
  const first = firstEntry.id;
  await expect(/AA-201/);
  const split = branch.length;
  await direct({ action: 'task_create', project: 'AA', title: 'After' });
  const secondEntry = branch.at(-1);
  assert.ok(secondEntry);
  const second = secondEntry.id;
  await expect(/AA-202/);

  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  branch.push({ type: 'message', id: 'new-leaf', message: { role: 'assistant', content: [] } });
  const section = evidence({ chainStartId: second });
  assert.match(section, /^Gr8r Studio \(last checked \d{4}-\d\d-\d\dT[\d:.]+Z; verify before acting\):\nAA-202 /);
  assert.doesNotMatch(section, /Before/);
  assert.match(evidence({ branchLeafId: first }), /Before/);
  assert.doesNotMatch(evidence({ branchLeafId: first }), /After/);
  for (const invalid of [
    { version: 2 },
    { sessionId: 'another' },
    { branchLeafId: 'other' },
    { branchLeafId: null },
    { chainStartId: 'other' },
    { chainStartId: second, branchLeafId: first },
    { chainStartId: 'new-leaf' },
  ]) {
    assert.equal(evidence(invalid), '');
  }
  await flushImmediate();
  assert.equal(requests.mock.callCount(), 0);

  await lifecycle('turn_end');
  branch.splice(split, Infinity, { id: 'sibling', type: 'message', message: { role: 'user', content: 'Different branch' } });
  ctx.sessionManager.getBranch = (...args) => {
    if (args.length > 0) {
      throw new TypeError('legacy host');
    }
    return branch;
  };
  await lifecycle('session_tree');
  await expect(/Before/);
  assert.doesNotMatch(evidence(), /After/);
  assert.equal(evidence({ chainStartId: second }), '');
});

await test('bash recovery matches real CLI receipts, nested codemode results, and JSON batches, never queried tasks', async t => {
  const { create, cli, direct, evidence, expect, branch, ctx, lifecycle } = await recoverySession(t);
  await create('Ready', { status: 'todo', subtasks: ['Test'] });
  await cli(['task', 'view', 'AA-201', '--json']);
  await cli(['tasks', '--json']);
  await cli(['search', 'Ready']);
  assert.equal(evidence(), '');

  const assistant = await cli(['--json', 'task', 'claim', '--next', '-p', 'AA'], true);
  await expect(/AA-201/, { chainStartId: assistant });
  const custom = branch.find(entry => entry.type === 'custom');
  assert.ok(custom);
  assert.equal(custom.customType, 'gr8r-recovery:mutation');
  assert.doesNotMatch(JSON.stringify(custom.data), /Ready|Test|gr8r task/);
  assert.equal(evidence({ chainStartId: custom.id }), '');

  await direct({ action: 'task_create', project: 'AA', title: 'Nested direct' }, true);
  await expect(/AA-202/);
  const restarted = register();
  await restarted.emit('session_start', {}, ctx);
  await expect(/AA-202.*\nAA-201/, {}, restarted.events);
  await restarted.emit('session_shutdown');
  assert.equal(restarted.events.listenerCount('pi-posthorse:recovery-evidence'), 0);

  await cli(['task', 'release', 'AA-201']);
  await cli(['task', 'delete', 'AA-202', '--yes', '--json']);
  assert.equal(evidence(), '');
  await cli(['task', 'start', 'AA-201'], true);
  await expect(/AA-201 \[progress\]/);
  await cli(['task', 'release', 'AA-201', '--json']);
  assert.equal(evidence(), '');
  await cli(['subtask', 'done', 'AA-201', '1']);
  await expect(/subtasks 1\/1/);
  await cli(['task', 'update', 'AA-201', '--status', 'done']);
  assert.equal(evidence(), '');

  await cli(['task', 'create', 'Other task', '-p', 'AA']);
  await expect(/Other task/);
  const otherMatch = evidence().match(/\n(AA-\d+) /);
  assert.ok(otherMatch !== null && otherMatch[1] !== undefined);
  const other = otherMatch[1];
  await cli(['task', 'update', 'AA-201', other, '--status', 'review', '--json']);
  await expect(/Other task.*\nAA-201 \[review\]/);
  await cli(['task', 'cancel', 'AA-201', other]);
  assert.equal(evidence(), '');
  await cli(['task', 'reopen', 'AA-201']);
  await expect(/AA-201 \[todo\]/);
  await cli(['task', 'update', 'AA-201', '--archive']);
  assert.equal(evidence(), '');
  await lifecycle('session_tree');
  assert.equal(evidence(), '');
});

await test('bash recovery rejects failed, ambiguous, truncated, or cross-workspace receipts and incidental mentions', async t => {
  const { bash, create, evidence, lifecycle } = await recoverySession(t);
  await create('Ready');
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const command = 'gr8r task start AA-201';
  const receipt = 'Updated AA-201 -> progress: Ready [rev 1]';
  for (const invalid of [
    'echo gr8r task start AA-201',
    'gr8r task view AA-201',
    'gr8r task claim AA-201',
    'gr8r task start AA-202',
    `false && ${command}`,
    `${command} | tail`,
    `GR8R_URL=https://elsewhere ${command}`,
    `${command} --url=https://elsewhere`,
    'gr8r search "gr8r task start AA-201"',
    'gr8r task view AA-201 --json',
  ]) {
    await bash(invalid, receipt);
  }
  for (const output of ['AA-201 is ready', `Maybe ${receipt}`, `${receipt}\nmore text`, `${receipt}\nUpdated AA-202 -> todo: Not changed [rev 1]`]) {
    await bash(command, output);
  }
  for (const options of [
    { isError: true },
    { structuredContent: { output: receipt, truncated: true } },
    { structuredContent: { output: receipt, exit_code: 1 } },
    { structuredContent: { output: 'wrong output' } },
    { details: { truncation: { truncated: true } } },
  ]) {
    await bash(command, receipt, options);
  }
  await lifecycle('agent_settled');
  await flushImmediate();
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(evidence(), '');
});

await test('bash recovery attributes node <path>/cli/gr8r.js invocations and rejects unrelated node scripts', async t => {
  const { bash, evidence, expect } = await recoverySession(t);
  const createOut = await runCliOutput(['task', 'create', 'Via node script', '-p', 'AA']);
  await bash(`node ${join(process.cwd(), 'cli', 'gr8r.js')} task create 'Via node script' -p AA`, createOut);
  await expect(/AA-201 \[todo\] Via node script/);

  const startOut = await runCliOutput(['task', 'start', 'AA-201']);
  await bash('node ./cli/gr8r.js task start AA-201', startOut);
  await expect(/AA-201 \[progress\] Via node script/);

  // Unrelated node scripts must never be attributed even if stdout looks like a receipt.
  await bash('node ./other/script.js task release AA-201', 'Released AA-201 -> todo: Via node script [rev 99]');
  await bash('node -e "console.log(\'gr8r\')"', 'Released AA-201 -> todo: Via node script [rev 99]');
  assert.match(evidence(), /AA-201 \[progress\] Via node script/);
});
