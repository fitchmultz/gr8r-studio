/** @typedef {import('../../types/vite-env.js').ViteImportMetaEnv} ViteImportMetaEnv */
/** @typedef {import('../../types/fork-domain.js').WorkspaceDelta} WorkspaceDelta */
/** @typedef {import('../../types/fork-domain.js').WorkspaceState} WorkspaceState */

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

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);

const WORKSPACE_RECORD_LIST_KEYS = /** @type {const} */ ([
  'projects',
  'tasks',
  'comments',
  'activity',
  'notifs',
  'files',
  'docs',
  'members',
  'events',
  'savedViews',
]);
const WORKSPACE_STRING_LIST_KEYS = /** @type {const} */ (['projOrder', 'recentSearches']);

/** @param {unknown} value @returns {boolean} */
const isStringArray = value => Array.isArray(value) && value.every(item => typeof item === 'string');
/** @param {unknown} value @returns {boolean} */
const isRecordArray = value => Array.isArray(value) && value.every(isRecord);
/** @param {unknown} value @returns {boolean} */
const isPositionTuple = value => Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'number';

/**
 * @param {unknown} value
 * @returns {value is WorkspaceState}
 */
export function isWorkspaceState(value) {
  if (!isRecord(value) || !isRecord(value.data)) {
    return false;
  }
  const { data, prefs, views, collapsed } = value;
  if (
    (data.ws !== undefined && !isRecord(data.ws)) ||
    (data.me !== undefined && typeof data.me !== 'string') ||
    !WORKSPACE_RECORD_LIST_KEYS.every(key => data[key] === undefined || isRecordArray(data[key])) ||
    !WORKSPACE_STRING_LIST_KEYS.every(key => data[key] === undefined || isStringArray(data[key]))
  ) {
    return false;
  }
  if ((prefs !== undefined && !isRecord(prefs)) || (views !== undefined && !isRecord(views))) {
    return false;
  }
  return collapsed === undefined || typeof collapsed === 'boolean';
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isDeltaCollections(value) {
  if (!isRecord(value)) {
    return false;
  }
  if (value.upserts !== undefined) {
    if (!isRecord(value.upserts) || !Object.values(value.upserts).every(rows => isRecordArray(rows))) {
      return false;
    }
  }
  if (value.deletes !== undefined) {
    if (!isRecord(value.deletes) || !Object.values(value.deletes).every(isStringArray)) {
      return false;
    }
  }
  if (value.positions !== undefined) {
    if (!isRecord(value.positions) || !Object.values(value.positions).every(entries => Array.isArray(entries) && entries.every(isPositionTuple))) {
      return false;
    }
  }
  return true;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isMetaPatched(value) {
  if (!isRecord(value)) {
    return false;
  }
  return Object.values(value).every(
    entry => isRecord(entry) && (entry.set === undefined || isRecord(entry.set)) && (entry.unset === undefined || isStringArray(entry.unset)),
  );
}

/**
 * @param {unknown} value
 * @returns {value is WorkspaceDelta}
 */
export function isWorkspaceDelta(value) {
  if (!isRecord(value) || !isDeltaCollections(value)) {
    return false;
  }
  if (value.metaChanged !== undefined && !isRecord(value.metaChanged)) {
    return false;
  }
  if (value.metaPatched !== undefined && !isMetaPatched(value.metaPatched)) {
    return false;
  }
  if (value.metaDeleted !== undefined && !isStringArray(value.metaDeleted)) {
    return false;
  }
  return value.liteFeeds === undefined || isDeltaCollections(value.liteFeeds);
}

/** @returns {Promise<{ authorization: string }>} */
export async function workspaceHeaders() {
  const saved = readSavedToken();
  let config;
  try {
    config = await fetch(`${workspaceApi}/config`, { headers: saved.length > 0 ? { authorization: `Bearer ${saved}` } : {} });
  } catch {
    throw new Error('Cannot connect to the workspace.');
  }
  if (!config.ok) {
    throw new Error('Cannot connect to the workspace.');
  }
  /** @type {unknown} */
  const body = await config.json();
  const bodyToken = typeof body === 'object' && body !== null && 'token' in body && typeof body.token === 'string' ? body.token : '';
  const authRequired = typeof body === 'object' && body !== null && 'authRequired' in body && body.authRequired === true;
  if (authRequired && bodyToken.length === 0) {
    writeSavedToken('');
    throw new Error('Sign in to sync to read the workspace.');
  }
  const token = bodyToken.length > 0 ? bodyToken : saved;
  if (token.length === 0) {
    throw new Error('Sign in to sync to read the workspace.');
  }
  return { authorization: `Bearer ${token}` };
}
