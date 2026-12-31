import assert from 'node:assert/strict';
import { seed } from '../../src/data/seed.js';

/** @returns {import('../../types/fork-domain.js').WorkspaceData} */
export function workspace() {
  const data = seed();
  const baseProj = data.projects[0];
  assert.ok(baseProj);
  data.projects = ['ENG', 'FIN', 'IDLE', 'ARCH'].map(key => Object.assign({}, baseProj, { id: key, key, archived: key === 'ARCH' }));
  data.projOrder = data.projects.map(p => p.id);
  /**
   * @param {string} id
   * @param {string} status
   * @param {Partial<import('../../types/fork-domain.js').WorkspaceTask>} [extra]
   * @returns {import('../../types/fork-domain.js').WorkspaceTask}
   */
  const row = (id, status, extra = {}) => ({
    id,
    key: id,
    project: 'ENG',
    title: id,
    status,
    assignee: null,
    priority: 'high',
    labels: [],
    subtasks: [],
    attachments: [],
    deps: [],
    updated: 10,
    ...extra,
  });
  data.tasks = [
    row('old', 'done', { completedAt: 3, updated: 40 }),
    row('recent', 'done', { updated: 15 }),
    row('block', 'progress'),
    row('blocked', 'todo', { deps: ['block'] }),
    row('claim', 'backlog', { claimedBy: 'pi:a', claimExpiresAt: 60 }),
    row('expired', 'todo', { claimedBy: 'pi:b', claimExpiresAt: 40, updated: 20 }),
    row('ready', 'backlog'),
    row('urgent', 'todo', { priority: 'urgent' }),
    row('money', 'todo', { project: 'FIN' }),
    row('archive', 'todo', { project: 'ARCH' }),
  ];
  data.notifs = [
    { id: 'help', type: 'blocker', task: 'block', read: false },
    { id: 'read', type: 'mention', task: 'claim', read: true },
    { id: 'private', type: 'mention', task: 'money', read: false },
  ];
  return data;
}
