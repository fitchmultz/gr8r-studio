import { D, S, getRev } from '../core/store.js';
import { workspaceApi, workspaceHeaders } from './workspace-api.js';
import { render } from '../shell/render.js';

let revision,
  loading = false,
  failed = false,
  older = [];
export const partialInbox = () => workspaceApi && D().unreadInboxCount > D().notifs.filter(n => !n.read).length;
export function needsInboxData() {
  if (!partialInbox()) return D();
  const recent = new Set(D().notifs.map(n => n.id));
  return { ...D(), notifs: [...D().notifs, ...older.filter(n => !recent.has(n.id))] };
}
export function inboxCoverage() {
  if (!partialInbox()) return '';
  if (failed) return 'Showing recent inbox items';
  return revision !== getRev() || loading ? 'Checking older inbox items…' : '';
}
export async function loadNeedsInbox() {
  if (S.ui.route !== 'home' || !partialInbox() || loading || revision === getRev()) return;
  const targetRev = getRev();
  loading = true;
  failed = false;
  try {
    const r = await fetch(workspaceApi + '/inbox?type=blocker,mention&unread=true', { headers: await workspaceHeaders() });
    if (!r.ok) throw new Error('Cannot load older inbox items.');
    older = (await r.json()).notifications;
    revision = targetRev;
  } catch {
    failed = true;
  } finally {
    loading = false;
    if (S.ui.route === 'home') render();
  }
}
export async function dismissOlder(id) {
  const r = await fetch(workspaceApi + '/inbox/' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: { ...(await workspaceHeaders()), 'content-type': 'application/json' },
    body: JSON.stringify({ read: true }),
  });
  if (!r.ok) throw new Error('Could not dismiss this inbox item.');
  older = older.filter(n => n.id !== id);
  render();
}
