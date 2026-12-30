import { syncAuth } from '../core/sync/auth.js';

// Dialogs that need records outside the recent feed window share sync's bootstrap.
export const workspaceApi = syncAuth.base;

/** @param {AbortSignal} [signal] @returns {Promise<{ authorization: string }>} */
export const workspaceHeaders = signal => syncAuth.headers(signal);

/**
 * @param {string} path
 * @param {import('../core/sync/auth.js').FetchOptions} [options]
 * @returns {Promise<Response>}
 */
export async function requestWorkspace(path, options = {}) {
  const response = await syncAuth.request(path, options);
  options.signal?.throwIfAborted();
  if (!response) {
    throw new Error('Sign in to sync to read the workspace.');
  }
  return response;
}
