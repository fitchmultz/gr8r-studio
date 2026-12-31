import assert from 'node:assert/strict';
import test from 'node:test';
import { Gr8rClient } from '../../cli/client.js';
import { expectRecord, flushImmediate, isRecord, register } from './extension-harness.js';
import { betaWorkspace, recoverySession, runCliOutput } from './extension-recovery-harness.js';

/** @param {string} url @param {string} token */
function useWorkspace(url, token) {
  process.env['GR8R_URL'] = url;
  process.env['GR8R_TOKEN'] = token;
}

await test('recovery hooks ignore malformed workspace URLs and negative receipt counters', async t => {
  const { create, cli, bash, evidence, expect, lifecycle, ctx, emit, record, client } = await recoverySession(t);
  await create('Keep the valid receipt');
  await cli(['task', 'start', 'AA-201']);
  const progress = /AA-201 \[progress\] Keep the valid receipt/;
  await expect(progress);
  for (const command of ['gr8r --url https:// task done AA-201', 'GR8R_URL=ftp://example.org gr8r task done AA-201']) {
    await emit('tool_call', { toolName: 'bash', toolCallId: 'invalid-url', input: { command } }, ctx);
    await bash(command, 'Updated AA-201 -> done: Keep the valid receipt [rev 99]');
  }
  for (const invalid of [{ rev: -1 }, { count: -1 }, { apiBase: 'https://' }]) {
    const details = { action: 'task_done', keys: ['AA-201'], count: 1, rev: 99, apiBase: client.apiBase, ...invalid };
    await record('gr8r', { action: 'task_done' }, { details }, false);
  }
  assert.match(evidence(), progress);
  await lifecycle('session_tree');
  await expect(progress);
  assert.match(evidence(), progress);
});

await test('unscoped legacy direct, nested, and bash receipts never replay after URL changes or restart', async t => {
  const { direct, cli, expect, evidence, ctx, branch } = await recoverySession(t);
  const betaUrl = await betaWorkspace(t);
  await direct({ action: 'task_create', project: 'AA', title: 'Legacy direct' });
  await direct({ action: 'task_create', project: 'AA', title: 'Legacy nested' }, true);
  await cli(['task', 'create', 'Legacy bash', '-p', 'AA']);
  await expect(/Legacy bash.*\n.*Legacy nested.*\n.*Legacy direct/);
  // Pre-upgrade branches have no API base in details or nested entries, and no bash scope tag.
  for (const entry of branch) {
    const details = entry.message && 'details' in entry.message ? entry.message.details : entry.data;
    if (isRecord(details)) {
      delete details['apiBase'];
    }
  }
  const legacy = branch.filter(entry => !isRecord(entry.data) || entry.data['toolCallId'] === undefined);
  const replayCtx = { sessionManager: { ...ctx.sessionManager, getBranch: () => legacy } };
  const host = register();
  t.after(() => host.emit('session_shutdown'));
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  await host.emit('session_start', {}, replayCtx);
  assert.equal(requests.mock.callCount(), 0);
  useWorkspace(betaUrl, 'beta-token');
  await host.emit('agent_settled', {}, replayCtx);
  await host.emit('session_tree', {}, replayCtx);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(evidence({}, host.events), '');
  const reopened = register();
  t.after(() => reopened.emit('session_shutdown'));
  await reopened.emit('session_start', {}, replayCtx);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(evidence({}, reopened.events), '');
});

await test('bash receipts with an explicit workspace replay without custom entries only on that workspace', async t => {
  const { branch, cli, ctx, expect, evidence } = await recoverySession(t);
  const alphaUrl = process.env['GR8R_URL'];
  assert.ok(alphaUrl !== undefined);
  const betaUrl = await betaWorkspace(t);
  await cli(['--url', alphaUrl, 'task', 'create', 'Explicit flag', '-p', 'AA']);
  await cli(['task', 'create', 'Explicit environment', '-p', 'AA']);
  const assistant = branch.findLast(entry => entry.message?.role === 'assistant');
  const content = assistant?.message?.content;
  assert.ok(Array.isArray(content));
  const args = expectRecord(expectRecord(content[0])['arguments']);
  args['command'] = `GR8R_URL=${alphaUrl} ${String(args['command'])}`;
  const replayCtx = { sessionManager: { ...ctx.sessionManager, getBranch: () => branch.filter(entry => entry.type === 'message') } };
  const host = register();
  t.after(() => host.emit('session_shutdown'));
  await host.emit('session_start', {}, replayCtx);
  await expect(/Explicit environment.*\n.*Explicit flag/, {}, host.events);
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  useWorkspace(betaUrl, 'beta-token');
  await host.emit('agent_settled', {}, replayCtx);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(evidence({}, host.events), '');
});

await test('bash workspace survives tree navigation and in-flight URL changes without appendEntry', async t => {
  const { create, expect, evidence, ctx, branch } = await recoverySession(t);
  await create('Alpha same-key task');
  const alphaUrl = process.env['GR8R_URL'];
  const alphaToken = process.env['GR8R_TOKEN'];
  assert.ok(alphaUrl !== undefined && alphaToken !== undefined);
  const betaUrl = await betaWorkspace(t);
  const host = register();
  t.after(() => host.emit('session_shutdown'));
  await host.emit('session_start', {}, ctx);
  useWorkspace(betaUrl, 'beta-token');
  await host.emit('agent_settled', {}, ctx);

  const input = { command: 'gr8r task start AA-201' };
  const call = { toolName: 'bash', toolCallId: 'bash-beta' };
  branch.push({
    type: 'message',
    id: 'assistant',
    message: { role: 'assistant', content: [{ type: 'toolCall', id: call.toolCallId, name: 'bash', arguments: input }] },
  });
  await host.emit('tool_call', { ...call, input }, ctx);
  const output = await runCliOutput(['task', 'start', 'AA-201']);
  useWorkspace(alphaUrl, alphaToken);
  await host.emit('session_tree', {}, ctx);
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const receipt = { ...call, role: 'toolResult', content: [{ type: 'text', text: output }] };
  await host.emit('tool_result', { ...receipt, input }, ctx);
  branch.push({ type: 'message', id: 'result', message: receipt });
  await host.emit('session_tree', {}, ctx);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(evidence({}, host.events), '');
  useWorkspace(betaUrl, 'beta-token');
  await host.emit('agent_settled', {}, ctx);
  await expect(/Beta same-key task/, {}, host.events);
});

await test('recovery isolates workspaces across branch replay, mid-session GR8R_URL switches, and branch forks', async t => {
  const { direct, cli, evidence, expect, branch, ctx, lifecycle } = await recoverySession(t);
  const alphaUrl = process.env['GR8R_URL'];
  const alphaToken = process.env['GR8R_TOKEN'];
  assert.ok(alphaUrl !== undefined && alphaToken !== undefined);
  await direct({ action: 'task_create', project: 'AA', title: 'Alpha direct task' });
  await direct({ action: 'task_create', project: 'AA', title: 'Alpha nested task' }, true);
  await cli(['task', 'create', 'Alpha bash task', '-p', 'AA']);
  await expect(/Alpha bash task.*\n.*Alpha nested task.*\n.*Alpha direct task/);
  const betaUrl = await betaWorkspace(t);

  // Mid-session GR8R_URL switch drops Alpha cache immediately; replaying Alpha on Beta emits zero evidence.
  useWorkspace(betaUrl, 'beta-token');
  assert.equal(evidence(), '');
  await lifecycle('agent_settled');
  await flushImmediate();
  assert.equal(evidence(), '');
  const requests = t.mock.method(Gr8rClient.prototype, 'request');
  const replayed = register();
  t.after(() => replayed.emit('session_shutdown'));
  await replayed.emit('session_start', { type: 'session_start' }, ctx);
  await flushImmediate();
  assert.equal(evidence({}, replayed.events), '');
  assert.equal(requests.mock.callCount(), 0);

  // Switching Alpha -> Beta -> Alpha restores Alpha on agent_settled; creating on Beta emits only Beta evidence.
  useWorkspace(alphaUrl, alphaToken);
  assert.equal(evidence(), '');
  await lifecycle('agent_settled');
  await expect(/Alpha bash task/);
  useWorkspace(betaUrl, 'beta-token');
  const betaCustom = branch.find(entry => entry.type === 'custom');
  assert.ok(betaCustom && isRecord(betaCustom.data) && typeof betaCustom.data['apiBase'] === 'string');
  await direct({ action: 'task_create', project: 'AA', title: 'Beta created task' });
  await expect(/Beta created task/);
  assert.doesNotMatch(evidence(), /Alpha/);

  // In-flight bash started on Alpha whose tool_result lands after switching to Beta stays scoped to Alpha.
  useWorkspace(alphaUrl, alphaToken);
  const inFlightOutput = await runCliOutput(['task', 'create', 'Alpha in-flight bash', '-p', 'AA']);
  const inFlightCallId = 'call-inflight-bash';
  const inFlightInput = { command: "gr8r task create 'Alpha in-flight bash' -p AA" };
  branch.push({
    type: 'message',
    id: 'assistant-inflight',
    message: { role: 'assistant', content: [{ type: 'toolCall', id: inFlightCallId, name: 'bash', arguments: inFlightInput }] },
  });
  const inFlightHost = register({}, (customType, data) => {
    branch.push({ type: 'custom', id: `custom-inflight-${String(branch.length)}`, customType, data });
  });
  t.after(() => inFlightHost.emit('session_shutdown'));
  await inFlightHost.emit('session_start', { type: 'session_start' }, ctx);
  await inFlightHost.emit('tool_call', { type: 'tool_call', toolName: 'bash', toolCallId: inFlightCallId, input: inFlightInput }, ctx);
  useWorkspace(betaUrl, 'beta-token');
  const inFlightReceipt = {
    role: 'toolResult',
    toolName: 'bash',
    toolCallId: inFlightCallId,
    content: [{ type: 'text', text: inFlightOutput }],
  };
  branch.push({ type: 'message', id: 'result-inflight', message: inFlightReceipt });
  await inFlightHost.emit('tool_result', { type: 'tool_result', input: inFlightInput, ...inFlightReceipt }, ctx);
  await flushImmediate();
  assert.doesNotMatch(evidence({}, inFlightHost.events), /Alpha in-flight bash/);
  const persistedInflight = branch.findLast(entry => entry.type === 'custom' && isRecord(entry.data) && entry.data['toolCallId'] === inFlightCallId);
  assert.ok(persistedInflight && isRecord(persistedInflight.data));
  assert.equal(persistedInflight.data['apiBase'], `${alphaUrl}/api`);
  await inFlightHost.emit('agent_settled', { type: 'agent_settled' }, ctx);
  await flushImmediate();
  assert.doesNotMatch(evidence({}, inFlightHost.events), /Alpha in-flight bash|Beta same-key task/);

  // Forked branch at result-inflight keeps ancestor scope tag; without it, getEntries() discovers sibling scope.
  const resultIdx = branch.findIndex(entry => entry.id === 'result-inflight');
  assert.ok(resultIdx >= 0);
  const forkedAtResult = branch.slice(0, resultIdx + 1);
  assert.ok(
    forkedAtResult.some(
      entry => entry.type === 'custom' && isRecord(entry.data) && entry.data['toolCallId'] === inFlightCallId && entry.data['apiBase'] === `${alphaUrl}/api`,
    ),
  );
  const forkedWithoutScope = forkedAtResult.filter(entry => !(entry.type === 'custom' && isRecord(entry.data) && entry.data['toolCallId'] === inFlightCallId));
  for (const manager of [
    { getSessionId: () => ctx.sessionManager.getSessionId(), getBranch: () => forkedAtResult },
    { getSessionId: () => ctx.sessionManager.getSessionId(), getBranch: () => forkedWithoutScope, getEntries: () => branch.slice() },
  ]) {
    const forkHost = register();
    t.after(() => forkHost.emit('session_shutdown'));
    await forkHost.emit('session_start', { type: 'session_start' }, { sessionManager: manager });
    await flushImmediate();
    assert.equal(evidence({ branchLeafId: 'result-inflight' }, forkHost.events), '');
  }
});
