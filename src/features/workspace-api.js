// Dialogs that need records outside the browser's recent feed window use the
// same config bootstrap as sync. Standalone builds never request these routes.
// Same config bootstrap as sync. Standalone builds never request these routes.
export const workspaceApi = import.meta.env?.VITE_SYNC_URL || '';
export async function workspaceHeaders() {
  const saved = localStorage.getItem('gr8r.token') || import.meta.env.VITE_SYNC_TOKEN || '';
  const config = await fetch(workspaceApi + '/config', { headers: saved ? { authorization: 'Bearer ' + saved } : {} });
  if (!config.ok) throw new Error('Cannot connect to the workspace.');
  const token = (await config.json()).token || saved;
  if (!token) throw new Error('Sign in to sync to read the workspace.');
  return { authorization: 'Bearer ' + token };
}
