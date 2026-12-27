import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createDefaultState } from '../../src/core/domain.js';
import { adoptSyncedState } from '../../src/core/store.js';

// Supply Vite's build-time inputs and skip DOM rendering so Mission Control's
// inbox loader runs against the real store and needs-inbox modules.
globalThis.document = {
  querySelectorAll: () => [],
  querySelector: () => ({ appendChild() {} }),
  createElement: () => ({ setAttribute() {}, querySelector: () => ({}) }),
};
globalThis.location = { hash: '' };
globalThis.localStorage = { getItem: () => 'test-token' };
const hooks = registerHooks({
  load(url, ctx, next) {
    const stub = source => ({ format: 'module', shortCircuit: true, source });
    if (url === 'virtual:icons') return stub('export const ICONS = {};');
    if (url.endsWith('/shell/render.js')) return stub('export function render() {}');
    const loaded = next(url, ctx);
    if (url.endsWith('/features/workspace-api.js')) return stub(`import.meta.env = { VITE_SYNC_URL: '/api' };\n${loaded.source}`);
    return loaded;
  },
});
const { loadNeedsInbox, needsInboxData } = await import('../../src/features/needs-inbox.js');
hooks.deregister();

test('Mission Control pages through older unread blockers', async t => {
  const state = createDefaultState();
  state.data.notifs = [];
  state.data.unreadInboxCount = 201;
  adoptSyncedState(5, state);
  const notifications = Array.from({ length: 201 }, (_, i) => ({ id: `n${i}`, type: 'blocker', read: false }));
  const offsets = [];
  t.mock.method(globalThis, 'fetch', async path => {
    if (path === '/api/config') return Response.json({ token: 'test-token' });
    const params = new URL(path, 'http://localhost').searchParams;
    assert.equal(params.get('type'), 'blocker,mention');
    assert.equal(params.get('unread'), 'true');
    const offset = Number(params.get('offset'));
    offsets.push(offset);
    if (offsets.length === 1) return Response.json({ total: notifications.length, rev: 4, inboxRev: 2, notifications: [{ id: 'outdated' }] });
    return Response.json({ total: notifications.length, rev: 5, inboxRev: 5, notifications: notifications.slice(offset, offset + 200) });
  });
  await loadNeedsInbox();
  assert.deepEqual(offsets, [0, 1, 0, 200]);
  assert.deepEqual(
    needsInboxData().notifs.map(n => n.id),
    notifications.map(n => n.id),
  );
});
