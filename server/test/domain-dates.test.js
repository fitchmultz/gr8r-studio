import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TIME_ZONE, formatDateWith, iso, timeZoneId, todayDate } from '../../src/core/dates.js';
import { createDefaultState } from '../../src/core/domain/base.js';
import { createProject } from '../../src/core/domain/projects.js';
import { formatProjectForApi, queryTasks } from '../../src/core/domain/query.js';
import { createTask } from '../../src/core/domain/tasks.js';
import { FIXED_NOW } from './domain-helpers.js';
import { required } from './json-helpers.js';

await test('Boise changes calendar day at midnight Mountain time in winter and summer', () => {
  /** @type {readonly [string, string][]} */
  const boundaries = [
    ['2026-01-02T07:00Z', '2026-01-01'],
    ['2026-07-02T06:00Z', '2026-07-01'],
  ];
  for (const [midnight, due] of boundaries) {
    const state = createDefaultState(FIXED_NOW);
    const tz = 'America/Boise';
    state.prefs.tz = tz;
    const now = Date.parse(midnight);
    const p = createProject(state.data, { name: 'Boise' }, { now: now - 1, tz });
    assert.equal(p.start, due);
    const t = createTask(state.data, { title: 'Due today', project: p.id, due }, { now: now - 1 });
    assert.deepEqual(queryTasks(state.data, { project: p.id, due: 'today' }, { now: now - 1, tz }), [t]);
    assert.equal(formatProjectForApi(state, p, now - 1).overdueCount, 0);
    assert.deepEqual(queryTasks(state.data, { project: p.id, due: 'overdue' }, { now, tz }), [t]);
    assert.equal(formatProjectForApi(state, p, now).overdueCount, 1);
  }
});

await test('timeZoneId resolves presets, legacy labels, custom IANA zones, LRU eviction, and invalid fallbacks', () => {
  assert.equal(timeZoneId('America/Denver'), 'America/Denver');
  assert.equal(iso(todayDate(Date.parse('2026-01-02T07:30Z'), 'America/Denver')), '2026-01-02');
  assert.equal(timeZoneId('US/Mountain'), 'US/Mountain');
  assert.equal(timeZoneId('Eastern Time'), 'America/New_York');
  assert.equal(iso(todayDate(Date.parse('2026-01-02T05:30Z'), 'Eastern Time')), '2026-01-02');
  assert.equal(timeZoneId('(GMT+01:00) Berlin'), 'Europe/Berlin');
  assert.equal(timeZoneId('Invalid/Region'), DEFAULT_TIME_ZONE);
  assert.equal(iso(todayDate(Date.parse('2026-01-02T07:30Z'), 'Invalid/Region')), '2026-01-01');

  // Exceed the 64-entry custom zone LRU cache and verify evicted entries still resolve.
  const zones = Intl.supportedValuesOf('timeZone').slice(0, 70);
  for (const zone of zones) {
    assert.equal(timeZoneId(zone), zone);
  }
  const firstZone = required(zones[0]);
  assert.equal(timeZoneId(firstZone), firstZone);
});

await test('formatDateWith rejects invalid dates', () => {
  assert.equal(formatDateWith('not-a-date'), '');
  assert.equal(formatDateWith(new Date('invalid')), '');
  assert.equal(formatDateWith('2026-99'), '');
});
