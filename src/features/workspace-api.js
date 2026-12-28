/** @typedef {import('../../types/vite-env.js').ViteImportMetaEnv} ViteImportMetaEnv */

// Dialogs that need records outside the browser's recent feed window use the
// same config bootstrap as sync. Standalone builds never request these routes.
export const TOKEN_KEY = 'gr8r.token';
export const workspaceApi = import.meta.env?.VITE_SYNC_URL ?? '';

/** @returns {string} */
export function readSavedToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

/** @param {string} tok */
export function writeSavedToken(tok) {
  try {
    if (tok.length > 0) {
      localStorage.setItem(TOKEN_KEY, tok);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    /* private browsing or storage blocked */
  }
}

/** @returns {Promise<{ authorization: string }>} */
export async function workspaceHeaders() {
  const saved = readSavedToken();
  const config = await fetch(`${workspaceApi}/config`, { headers: saved.length > 0 ? { authorization: `Bearer ${saved}` } : {} });
  if (!config.ok) {
    throw new Error('Cannot connect to the workspace.');
  }
  /** @type {unknown} */
  const body = await config.json();
  const bodyToken = typeof body === 'object' && body !== null && 'token' in body && typeof body.token === 'string' ? body.token : '';
  const token = bodyToken.length > 0 ? bodyToken : saved;
  if (token.length === 0) {
    throw new Error('Sign in to sync to read the workspace.');
  }
  return { authorization: `Bearer ${token}` };
}
