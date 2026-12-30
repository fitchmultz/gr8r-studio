import { FEED_KINDS, isCount, isWireRecord, isWorkspaceState } from './sync/wire.js';

/** @import { WorkspaceState } from '../../types/fork-domain.js' */
/**
 * @typedef {WorkspaceState & { rev: number; pending?: boolean; base?: WorkspaceState; editBase?: WorkspaceState;
 *   backfilledFeeds?: Array<typeof FEED_KINDS[number]> }} CacheRecord
 * @typedef {{ addEventListener: (event: string, listener: () => void, options?: { once?: boolean }) => void }} CacheEvents
 * @typedef {CacheEvents & { result: unknown; error: Error | null }} GetRequest
 * @typedef {{ get: (key: string) => GetRequest; put: (value: CacheRecord, key: string) => unknown }} CacheStore
 * @typedef {CacheEvents & { error: Error | null; objectStore: (name: string) => CacheStore }} CacheTransaction
 * @typedef {CacheEvents & { objectStoreNames: { contains: (name: string) => boolean };
 *   createObjectStore: (name: string) => unknown; close: () => void;
 *   transaction: (name: string, mode?: 'readonly' | 'readwrite') => CacheTransaction }} CacheDatabase
 * @typedef {CacheEvents & { result: CacheDatabase }} OpenRequest
 * @typedef {{ open: (name: string, version: number) => OpenRequest }} CacheFactory
 * @typedef {{ ready: Promise<CacheDatabase | null>; close: () => void }} CacheConnection
 */

/** @param {unknown} root @returns {CacheFactory | null} */
function readIndexedDb(root) {
  try {
    if (typeof root !== 'object' || root === null || !('indexedDB' in root)) {
      return null;
    }
    const factory = root.indexedDB;
    if (isCacheFactory(factory)) {
      return factory;
    }
  } catch {
    // Storage access may be blocked.
  }
  return null;
}

/** @param {unknown} factory @returns {factory is CacheFactory} */
function isCacheFactory(factory) {
  return typeof factory === 'object' && factory !== null && 'open' in factory && typeof factory.open === 'function';
}

/** @param {unknown} value @returns {value is CacheRecord} */
function isCacheRecord(value) {
  if (!isWireRecord(value) || !isWorkspaceState(value)) {
    return false;
  }
  const { rev, pending, base, editBase, backfilledFeeds } = value;
  return (
    isCount(rev) &&
    (pending === undefined || typeof pending === 'boolean') &&
    (base === undefined || isWorkspaceState(base)) &&
    (editBase === undefined || isWorkspaceState(editBase)) &&
    (backfilledFeeds === undefined || (Array.isArray(backfilledFeeds) && backfilledFeeds.every(kind => FEED_KINDS.some(key => key === kind))))
  );
}

const cache = {
  /** @type {CacheConnection | null} */
  connection: null,
  /** @type {CacheRecord | undefined} */
  snapshot: undefined,
  readFailed: false,
};

export function clearReadFailure() {
  cache.readFailed = false;
}

export function closeCache() {
  const connection = cache.connection;
  cache.connection = null;
  connection?.close();
}

/** @param {OpenRequest} request @returns {CacheConnection} */
function openConnection(request) {
  /** @type {PromiseWithResolvers<CacheDatabase | null>} */
  const { promise: ready, resolve } = Promise.withResolvers();
  /** @type {CacheDatabase | null} */
  let database = null;
  let closed = false;
  /** @type {CacheConnection} */
  const connection = { ready, close };
  function close() {
    if (closed) {
      return;
    }
    closed = true;
    database?.close();
    database = null;
    resolve(null);
    if (cache.connection === connection) {
      cache.connection = null;
    }
  }
  request.addEventListener('blocked', close, { once: true });
  request.addEventListener('error', close, { once: true });
  request.addEventListener(
    'upgradeneeded',
    () => {
      if (!request.result.objectStoreNames.contains('workspace')) {
        request.result.createObjectStore('workspace');
      }
    },
    { once: true },
  );
  request.addEventListener(
    'success',
    () => {
      const db = request.result;
      if (closed) {
        db.close();
        return;
      }
      database = db;
      db.addEventListener('versionchange', close, { once: true });
      resolve(db);
    },
    { once: true },
  );
  return connection;
}

/** @param {CacheFactory} idb @returns {CacheConnection | null} */
function getConnection(idb) {
  try {
    cache.connection ??= openConnection(idb.open('gr8r-cache-v1', 1));
    return cache.connection;
  } catch {
    return null;
  }
}

/** @param {CacheDatabase} db @returns {Promise<unknown>} */
function readSnapshot(db) {
  return new Promise((resolve, reject) => {
    const request = db.transaction('workspace').objectStore('workspace').get('snapshot');
    request.addEventListener(
      'success',
      () => {
        resolve(request.result);
      },
      { once: true },
    );
    request.addEventListener(
      'error',
      () => {
        reject(request.error ?? new Error('IndexedDB read failed'));
      },
      { once: true },
    );
  });
}

/** @returns {Promise<CacheRecord | undefined>} */
export async function readCache() {
  const idb = readIndexedDb(globalThis);
  if (!idb) {
    return structuredClone(cache.snapshot);
  }
  const connection = getConnection(idb);
  try {
    const db = await connection?.ready;
    if (!db || cache.connection !== connection) {
      throw new Error('Offline cache storage is unavailable.');
    }
    const value = await readSnapshot(db);
    if (cache.connection !== connection) {
      throw new Error('Offline cache connection closed.');
    }
    if (value !== undefined && !isCacheRecord(value)) {
      throw new Error('Invalid offline workspace cache.');
    }
    cache.readFailed = false;
    return value;
  } catch (error) {
    cache.readFailed = true;
    throw error;
  }
}

/** @param {CacheConnection | null} connection @returns {boolean} */
function canWrite(connection) {
  return cache.connection === connection && !cache.readFailed;
}

/** @param {CacheRecord} value @returns {Promise<boolean>} */
export async function writeCache(value) {
  if (cache.readFailed) {
    return false;
  }
  const idb = readIndexedDb(globalThis);
  if (!idb) {
    cache.snapshot = structuredClone(value);
    return false;
  }
  const connection = getConnection(idb);
  const db = await connection?.ready;
  if (!db || !canWrite(connection)) {
    return false;
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction('workspace', 'readwrite');
    tx.addEventListener(
      'complete',
      () => {
        resolve(true);
      },
      { once: true },
    );
    tx.addEventListener(
      'abort',
      () => {
        reject(tx.error ?? new Error('IndexedDB write aborted'));
      },
      { once: true },
    );
    tx.objectStore('workspace').put(value, 'snapshot');
  });
}
