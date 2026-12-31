import test from 'node:test';
import assert from 'node:assert/strict';
import { VIEW_GROUP_OPTIONS, VIEW_SORT_OPTIONS } from '../../src/core/constants.js';
import { createDefaultState } from '../../src/core/domain/base.js';
import { isTaskPrUrl } from '../../src/core/domain/links.js';
import { validateWorkspaceImport } from '../../src/core/domain/import.js';
import { record, required } from './json-helpers.js';

await test('workspace imports reject orphaned tasks, duplicate IDs and unsafe display fields', () => {
  const valid = createDefaultState();
  const { data } = valid;
  const task = required(data.tasks[0]);
  const injection = '"><img src=x onerror=alert(1)>';
  /** @type {[Record<string, unknown>,RegExp][]} */
  const cases = [
    [{ tasks: [{ ...task, project: 'missing_proj' }] }, /valid project, title, and status/],
    [{ projects: [...data.projects, data.projects[0]] }, /malformed or duplicate record/],
    [{ tasks: [{ ...task, id: injection }] }, /malformed or duplicate record/],
    [{ tasks: [{ ...task, key: injection }] }, /valid key/],
    [{ tasks: [{ ...task, priority: 'p0-bogus' }] }, /invalid priority/],
    [{ tasks: [{ ...task, recur: injection }] }, /Invalid recur/],
    [{ files: [{ id: 'f1', project: 'p1', name: 'a.png', type: 'img', size: '1 KB' + injection }] }, /invalid size/],
    [{ events: [{ id: 'e1', project: 'p1', title: 'Sync', date: '2026-12-04', time: '10:00' + injection }] }, /invalid time/],
    [{ ws: { ...data.ws, c: injection } }, /invalid .* color/],
  ];
  for (const key of /** @type {const} */ (['members', 'labels', 'workspaces'])) {
    const [first, ...rest] = data[key];
    cases.push([{ [key]: [{ ...first, c: injection }, ...rest] }, /invalid .* color/]);
  }
  for (const [change, error] of cases) {
    assert.throws(() => validateWorkspaceImport({ ...valid, data: { ...data, ...change } }), error);
  }
});

await test('imported views accept supported sort and grouping choices and clamp column widths', () => {
  const state = createDefaultState();
  /** @param {Record<string,unknown>} view */
  const imported = view => required(validateWorkspaceImport({ ...state, views: { tasks: view } }).views['tasks']);
  assert.throws(() => imported({ colW: { title: '314px"><img src=x>' } }), /invalid column width/);
  assert.throws(() => imported({ filters: 'nope' }), /filters must be an array/);
  const fields = new Set([
    ...VIEW_SORT_OPTIONS.map(([key]) => key),
    'title',
    'status',
    'priority',
    'assignee',
    'due',
    'start',
    'estimate',
    'created',
    'project',
  ]);
  for (const f of fields) {
    const view = imported({ sort: { f, dir: 1 } });
    assert.equal(record(view['sort'])['f'], f);
  }
  for (const [group] of VIEW_GROUP_OPTIONS) {
    assert.equal(imported({ group })['group'], group);
  }
  assert.equal(record(imported({ colW: { title: 6000 } })['colW'])['title'], 4000);
});

await test('workspace import normalizes PR lists and preserves only valid HTTP(S) link destinations', () => {
  const state = createDefaultState();
  /** @type {Array<Record<string, unknown>>} */
  const rawTasks = state.data.tasks.map(t => ({ ...t }));
  assert.ok(rawTasks[0] && rawTasks[1] && rawTasks[2]);
  rawTasks[0]['prs'] = {};
  rawTasks[1]['prs'] = [
    null,
    { repo: { toString: null }, number: 1 },
    { repo: 'owner/repo', number: '2', url: 'https://git.example.com/custom/2' },
    { repo: 'owner/repo', number: 3, url: 'javascript:alert(1)' },
    { repo: 'owner/repo', number: 4, url: 'https://[invalid' },
    { repo: 'owner/repo', number: 5, url: 'http://git.example.com/custom/5' },
  ];
  delete rawTasks[2]['prs'];
  const importPayload = { ...state, data: { ...state.data, tasks: rawTasks } };
  const {
    data: { tasks },
  } = validateWorkspaceImport(importPayload);
  assert.deepEqual(tasks[0]?.prs, []);
  assert.deepEqual(tasks[2]?.prs, []);
  assert.deepEqual(rawTasks[0]['prs'], {});
  assert.deepEqual(
    tasks[1]?.prs?.map(pr => [pr.number, pr.url]),
    [
      [2, 'https://git.example.com/custom/2'],
      [3, 'https://github.com/owner/repo/pull/3'],
      [4, 'https://github.com/owner/repo/pull/4'],
      [5, 'http://git.example.com/custom/5'],
    ],
  );
  for (const url of ['javascript:alert(1)', 'data:text/plain,PR', 'https://[invalid', '//example.com']) {
    assert.equal(isTaskPrUrl(url), false);
  }
});
