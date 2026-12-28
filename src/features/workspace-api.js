// Dialogs that need records outside the browser's recent feed window use the
// same config bootstrap as sync. Standalone builds never request these routes.
export const TOKEN_KEY = 'gr8r.token';
export const workspaceApi = import.meta.env?.VITE_SYNC_URL || '';

export function readSavedToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function writeSavedToken(tok) {
  try {
    if (tok) localStorage.setItem(TOKEN_KEY, tok);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* private browsing or storage blocked */
  }
}

export async function workspaceHeaders() {
  const saved = readSavedToken();
  const config = await fetch(workspaceApi + '/config', { headers: saved ? { authorization: 'Bearer ' + saved } : {} });
  if (!config.ok) throw new Error('Cannot connect to the workspace.');
  const token = (await config.json()).token || saved;
  if (!token) throw new Error('Sign in to sync to read the workspace.');
  return { authorization: 'Bearer ' + token };
}
