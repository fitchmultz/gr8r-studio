import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Gr8rClient } from '../../cli/client.js';
import { runCli } from '../../cli/gr8r.js';
import { startCliWorkspace } from './cli-fixture.js';
import { numeric, parse, record, required, rows, string } from './json-helpers.js';

await test('projects, labels, milestones, archived visibility, defaults, sorting, and task view formatting', async t => {
  const { json, run } = await startCliWorkspace(t);

  // Workspace defaults, dash-leading option values, recurrence, and server task sorting.
  await json(['project', 'create', 'Alpha', '--key', 'AA']);
  const first = record((await json(['task', 'create', 'First', '--desc=-foo', '--priority', 'urgent', '--recur', 'Weekly']))['task']);
  assert.equal(first['descMarkdown'], '-foo');
  assert.equal(record((await json(['doc', 'create', 'Guide']))['doc'])['project'], first['project']);
  await json(['task', 'create', 'Second', '--priority', 'low']);
  assert.match((await run(['tasks', '--sort', 'ready', '--dir=-1'])).stdout, /Second[\s\S]*First/);
  assert.match((await run(['project', 'view', string(first['project'])])).stdout, /ASSIGNEE.*TITLE[\s\S]*First/);
  assert.match((await run(['task', 'view', string(first['key'])])).stdout, /Recur: Weekly/);

  // Project milestones, labels, archived visibility, and people search.
  await json(['project', 'update', 'AA', '--add-milestone', 'GA@2026-11-30']);
  assert.deepEqual(record((await json(['project', 'get', 'AA']))['project'])['milestones'], [{ name: 'GA', date: '2026-11-30' }]);
  await json(['project', 'update', 'AA', '--remove-milestone', 'GA@2026-11-30']);
  assert.deepEqual(record((await json(['project', 'get', 'AA']))['project'])['milestones'], []);
  assert.match((await run(['label', 'create', 'Infra', '--color', 'indigo'])).stdout, /Created label infra/);

  await json(['project', 'update', 'AA', '--archive']);
  assert.match((await run(['task', 'create', 'Archived item', '-p', 'AA'])).stdout, /project archived/);
  assert.match((await run(['task', 'view', 'AA-203'])).stdout, /project archived/);
  assert.match((await run(['tasks', '-p', 'AA'])).stdout, /project archived/);
  await json(['project', 'update', 'AA', '--restore']);
  assert.equal(record((await json(['task', 'view', 'AA-203']))['task'])['projectArchived'], false);
  assert.doesNotMatch((await run(['task', 'view', 'AA-203'])).stdout, /archived/);

  // Task view keeps titles and subtasks single-line without flattening Markdown, and renders sub-issues and reverse Blocks.
  await json(['project', 'create', 'Dogfood', '--key', 'DOG']);
  await json(['task', 'create', 'Parent\nitem  one', '-p', 'DOG', '-l', 'Infra', '--desc', 'One\n\nTwo', '--subtask', 'First\nstep']);
  await json(['task', 'create', 'Child\nitem', '-p', 'DOG', '--parent', 'DOG-201']);
  const depTask = record((await json(['task', 'create', 'Dependent slice', '-p', 'DOG', '--dep', 'DOG-201', '--add-dep', 'DOG-202']))['task']);
  assert.deepEqual(depTask['depKeys'], ['DOG-201', 'DOG-202']);

  const view = (await run(['task', 'view', 'DOG-201', 'DOG-202'])).stdout;
  assert.match(view, /DOG-201 {2}Parent item {2}one\n/);
  assert.match(view, /Blocks: DOG-203/);
  assert.match(view, /Parent: DOG-201 \(Parent item {2}one\)/);
  assert.match(view, /--- Sub-issues \(0\/1\) ---\n- \[todo\] DOG-202 {2}Child item/);
  assert.match(view, /- \[ \] .* {2}First step/);
  assert.match(view, /One\n\nTwo/);
  assert.match((await run(['search', 'Mitch'])).stdout, /People \(1\):/);
});

await test('batch task views, updates, guarded revisions, receipts, unblocking, and partial failure', async t => {
  const { json, run, env } = await startCliWorkspace(t);
  const withSession = { env: { ...env, PI_SESSION_ID: '77f2d5c7-45a1-4bc6-b0af-89640bd02644', PI_SESSION_NAME: 'batch worker' } };
  await json(['project', 'create', 'Alpha', '--key', 'AA']);
  await json(['project', 'create', 'Bravo', '--key', 'BB']);
  await json(['project', 'create', 'Other', '--key', 'CC']);
  const projectKeys = rows((await json(['project', 'ls']))['projects']).map(project => string(project['key']));
  assert.deepEqual(new Set(projectKeys.filter(key => ['AA', 'BB', 'CC'].includes(key))), new Set(['AA', 'BB', 'CC']));

  // Deduplicated batch update commits once per resolved task and preserves the --if-rev guard.
  const ccFirst = record((await json(['task', 'create', 'Third project', '-p', 'CC']))['task']);
  const ccRev = numeric((await json(['task', 'create', 'Third second', '-p', 'CC']))['rev']);
  const guardedArgs = ['task', 'update', string(ccFirst['id']), string(ccFirst['key']), 'CC-202', '--comment', 'Once', '--if-rev', String(ccRev)];
  const guarded = await json(guardedArgs);
  assert.equal(guarded['rev'], ccRev + 2);
  assert.deepEqual(
    rows(guarded['results']).map(item => [item['rev'], record(item['task'])['key']]),
    [
      [ccRev + 1, 'CC-201'],
      [ccRev + 2, 'CC-202'],
    ],
  );
  await assert.rejects(run(guardedArgs), /conflict/);
  assert.equal(rows((await json(['task', 'view', string(ccFirst['id'])]))['comments']).length, 1);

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
  const followTask = record(follow['task']);
  const followReceipt = record(followTask['receipt']);
  assert.deepEqual(followTask['depKeys'], ['AA-201', 'AA-202']);
  assert.equal(followTask['discoveredFromKey'], 'AA-201');
  assert.equal(followTask['descMarkdown'], 'Initial body');
  assert.equal(followReceipt['commit'], 'first');
  assert.equal(followReceipt['pr'], 'owner/repo#1');
  assert.equal(followReceipt['verified'], 'Created the follow-up');

  await json(['task', 'create', 'Second project', '-p', 'BB']);
  const edited = record(
    (await json(['task', 'set', 'AA-201', '--add-label', 'frontend', '--status', 'working', '--verified', 'Edits verified'], withSession))['task'],
  );
  assert.deepEqual(edited['labels'], ['backend', 'frontend']);
  assert.equal(edited['status'], 'progress');
  assert.equal(record(edited['receipt'])['verified'], 'Edits verified');

  const batchEdit = await json(['task', 'edit', 'AA-201', 'BB-201', '--label', 'backend', '--status', 'in_review']);
  const batchResults = rows(batchEdit['results']);
  assert.deepEqual(
    batchResults.map(item => {
      const task = record(item['task']);
      return [task['key'], task['status'], task['labels']];
    }),
    [
      ['AA-201', 'review', ['backend']],
      ['BB-201', 'review', ['backend']],
    ],
  );
  assert.equal(batchEdit['rev'], required(batchResults[1])['rev']);

  const listed = await json(['task', 'ls', '-p', 'AA,BB', '-s', 'in-review,queued', '-n', '20']);
  assert.deepEqual(new Set(rows(listed['tasks']).map(task => task['key'])), new Set(['AA-201', 'AA-202', 'AA-203', 'BB-201']));
  const limited = await json(['tasks', '-p', 'AA,BB', '--sort', 'title', '-n', '1']);
  assert.deepEqual(
    rows(limited['tasks']).map(task => task['key']),
    ['AA-203'],
  );

  const single = await json(['task', 'get', 'AA-201']);
  assert.equal(record(single['task'])['key'], 'AA-201');
  assert.ok(Array.isArray(single['subIssues']) && Array.isArray(single['comments']) && Array.isArray(single['activity']));
  const many = await json(['task', 'show', 'AA-201', 'AA-203']);
  assert.deepEqual(
    rows(many['tasks']).map(task => task['key']),
    ['AA-201', 'AA-203'],
  );

  const done = await json(
    ['task', 'complete', 'AA-201', 'BB-201', '--comment', '-', '--commit', 'abc', '--pr', 'owner/repo#2', '--verified', 'Checks passed'],
    { ...withSession, stdin: 'Verified live\nSecond line' },
  );
  const completed = rows(done['results']);
  assert.deepEqual(
    completed.map(item => record(item['task'])['status']),
    ['done', 'done'],
  );
  assert.equal(required(completed[0])['unblocked'], undefined);
  assert.equal(record(record(required(completed[0])['task'])['receipt'])['sessionId'], withSession.env.PI_SESSION_ID);

  // Repeating task done from another session without new receipt flags preserves the original receipt.
  await json(['task', 'done', 'AA-201'], { env: { ...env, PI_SESSION_ID: 'other-session-999', PI_SESSION_NAME: 'other worker' } });
  const originalReceipt = record(record((await json(['task', 'view', 'AA-201']))['task'])['receipt']);
  assert.equal(originalReceipt['sessionId'], withSession.env.PI_SESSION_ID);
  assert.equal(originalReceipt['agent'], 'pi:batch worker');

  // Canceling AA-202 unblocks AA-203, suppresses spurious inbox alerts, and removes it from open lists.
  const beforeCancelNotifs = rows((await json(['inbox', '-t', 'AA-202']))['notifications']).length;
  const cancellation = await run(['task', 'cancel', 'AA-202', '--comment', 'Superseded by AA-203'], {
    env: { ...env, PI_SESSION_NAME: 'cancel-worker' },
  });
  assert.match(cancellation.stdout, /Updated AA-202 -> canceled/);
  assert.match(cancellation.stdout, /Unblocked: AA-203 \(Follow-up\)/);
  assert.equal(rows((await json(['inbox', '-t', 'AA-202']))['notifications']).length, beforeCancelNotifs);
  assert.ok(!rows((await json(['tasks', '-p', 'AA', '-s', 'open']))['tasks']).some(task => task['key'] === 'AA-202'));

  const view = (await run(['task', 'view', 'AA-201', 'AA-203'])).stdout;
  assert.match(view, /Spawned follow-ups: AA-203/);
  assert.match(view, /Receipt:\n {2}summary: Verified live\n {2}commit: abc\n {2}pr: owner\/repo#2\n {2}verified: Checks passed\n {2}agent: pi:batch worker/);
  assert.match(view, /Discovered from: AA-201/);

  // Partial batch failure emits completed items and stops before later keys.
  /** @type {string[]} */
  const partialOut = [];
  await assert.rejects(
    runCli(['task', 'update', 'AA-203', 'AA-999', 'AA-202', '--status', 'started', '--json'], {
      env,
      stdout: line => partialOut.push(line.toString()),
    }),
    { message: 'Stopped at AA-999: Task not found: AA-999' },
  );
  assert.deepEqual(
    rows(parse(partialOut.join('\n'))['results']).map(result => record(result['task'])['key']),
    ['AA-203'],
  );
  assert.deepEqual(
    rows((await json(['task', 'view', 'AA-203', 'AA-202']))['tasks']).map(task => task['status']),
    ['progress', 'canceled'],
  );
  assert.equal(rows((await json(['activity', '-n', '1']))['activity']).length, 1);
});

await test('explicit stdin rules, comments, and subtask lifecycles', async t => {
  const { json, run } = await startCliWorkspace(t);
  await json(['project', 'create', 'Alpha', '--key', 'AA']);

  const task = record(
    (
      await json(
        ['task', 'create', 'Write it', '-p', 'AA', '--desc', '-', '--subtask', 'First', '--subtask', 'Second', '--subtask', 'Third', '--subtask', 'Fourth'],
        { stdin: 'Piped **description**.' },
      )
    )['task'],
  );
  assert.equal(task['descMarkdown'], 'Piped **description**.');

  const updated = record(
    (
      await json(['task', 'update', 'AA-201', '--status', 'active'], {
        readStdin: () => assert.fail('Task update must not read inherited stdin'),
      })
    )['task'],
  );
  assert.equal(updated['descMarkdown'], task['descMarkdown']);
  assert.equal(updated['status'], 'progress');

  const appended = await json(['task', 'update', 'AA-201', '--append-desc', '-'], { stdin: 'Explicit appendix' });
  assert.match(string(record(appended['task'])['descMarkdown']), /Explicit appendix/);

  const comment = record((await json(['task', 'comment', 'AA-201', '--body', '-', '--needs-owner'], { stdin: 'Piped **comment**.' }))['comment']);
  assert.equal(comment['text'], 'Piped **comment**.');
  const edited = record((await json(['comment', 'update', 'AA-201', string(comment['id']), '--body', '-'], { stdin: 'Edited from stdin.' }))['comment']);
  assert.equal(edited['text'], 'Edited from stdin.');
  assert.equal(edited['needsOwner'], true);
  assert.equal(edited['taskKey'], 'AA-201');
  for (const command of [
    ['task', 'view'],
    ['comment', 'list'],
  ]) {
    assert.match((await run([...command, 'AA-201'])).stdout, /\[NEEDS OWNER\] \(edited\).*Edited from stdin\./);
  }
  const cleared = record(
    (
      await json(['comment', 'update', 'AA-201', string(comment['id']), '--clear-needs-owner'], {
        readStdin: () => assert.fail('Flag-only comment update must not read inherited stdin'),
      })
    )['comment'],
  );
  assert.equal(cleared['needsOwner'], false);
  assert.equal(cleared['text'], 'Edited from stdin.');

  // Subtask listing, atomic missing-target failure, batch check, note, promote, and --all.
  assert.match((await run(['subtask', 'ls', 'AA-201'])).stdout, /1\. \[ \].*First/);
  await assert.rejects(json(['subtask', 'done', 'AA-201', '1', 'Missing']), /Subtask "Missing" not found/);
  assert.equal(record((await json(['task', 'view', 'AA-201']))['task'])['subtaskDoneCount'], 0);

  const checked = await json(['subtask', 'check', 'AA-201', '1', 'SECOND']);
  assert.deepEqual(
    rows(checked['results']).map(item => {
      const subtask = record(item['subtask']);
      return [subtask['title'], subtask['done']];
    }),
    [
      ['First', true],
      ['Second', true],
    ],
  );
  const subtasks = rows(task['subtasks']);
  const thirdId = string(required(subtasks[2])['id']);
  const fourthId = string(required(subtasks[3])['id']);
  assert.equal(record((await json(['subtask', 'done', 'AA-201', thirdId, '--note', 'Shipped in PR #42']))['subtask'])['done'], true);
  assert.equal(record((await json(['subtask', 'done', 'AA-201', '--all']))['task'])['subtaskDoneCount'], 4);
  assert.equal(record((await json(['subtask', 'promote', 'AA-201', fourthId]))['task'])['key'], 'AA-202');
});

await test('inbox pagination, filtering, truncation, and bulk mark-read', async t => {
  const { dir, env, json, run } = await startCliWorkspace(t);
  const sessionFile = path.join(dir, 'session.jsonl');
  fs.writeFileSync(sessionFile, `${JSON.stringify({ type: 'session_info', name: 'latest-dogfood-session' })}\n`);
  const sessionEnv = { ...env, PI_SESSION_FILE: sessionFile };

  await json(['project', 'create', 'Dogfood', '--key', 'DOG']);
  await json(['task', 'create', 'Base task', '-p', 'DOG']);
  await json(['task', 'create', 'Comment target', '-p', 'DOG']);

  const longComment = `Detailed verification log: ${'x'.repeat(140)}`;
  await run(['task', 'update', 'DOG-201', '--needs-owner'], { env: sessionEnv });
  await run(['comment', 'add', 'DOG-202', longComment, '--needs-owner'], { env: sessionEnv });

  // Inbox table clips long snippets, omits trailing separator for empty snippets, and preserves full text in --json.
  const inboxTable = (await run(['inbox', '-p', 'DOG'])).stdout;
  assert.match(inboxTable, /pi:latest-dogfood-session/);
  const taskLine = inboxTable.split('\n').find(line => line.includes('DOG-201'));
  assert.ok(taskLine !== undefined && taskLine.length > 0);
  assert.doesNotMatch(taskLine, /\s—\s*$/);
  const commentLine = inboxTable.split('\n').find(line => line.includes('DOG-202'));
  assert.ok(commentLine !== undefined && commentLine.length > 0);
  assert.match(commentLine, /…$/);
  assert.doesNotMatch(commentLine, new RegExp('x'.repeat(130)));

  const inboxJson = await json(['inbox', '-p', 'DOG']);
  assert.equal(required(rows(inboxJson['notifications']).find(n => n['taskKey'] === 'DOG-202'))['snippet'], longComment);

  const unreadBlockers = (await run(['inbox', '--unread', '--type', 'blocker'])).stdout;
  assert.match(unreadBlockers, /Inbox \([1-9]\d* unread\)/);
  assert.match(unreadBlockers, /blocker\s+DOG-202/);
  assert.match((await run(['inbox', 'read', '--all', '-p', 'DOG'])).stdout, /0 unread remaining/);

  // Inbox follows all pages by default and respects an explicit --limit.
  const baseRev = numeric((await json(['status']))['rev']);
  const notifs = Array.from({ length: 405 }, (_, i) => ({ id: `n${String(i)}`, at: i, read: false }));
  using client = new Gr8rClient({ env });
  await client.request('POST', '/sync', { baseRev, state: { data: { tasks: [], notifs } } });
  const all = await json(['inbox', '--unread']);
  assert.deepEqual(
    rows(all['notifications']).map(n => n['id']),
    notifs.reverse().map(n => n.id),
  );
  assert.equal(rows((await json(['inbox', '--limit', '1']))['notifications']).length, 1);
});
