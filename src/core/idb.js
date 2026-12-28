/**
 * @typedef {{
 *   addEventListener?: (type: string, listener: () => void, options?: { once?: boolean }) => void;
 * }} EventTargetLike
 * @typedef {EventTargetLike & {
 *   result: unknown;
 *   error: Error | null;
 *   onsuccess: (() => void) | null;
 *   onerror: (() => void) | null;
 * }} IdbGetRequestLike
 * @typedef {{
 *   get: (key: string) => IdbGetRequestLike;
 *   put: (value: unknown, key: string) => unknown;
 * }} IdbStoreLike
 * @typedef {EventTargetLike & {
 *   error: Error | null;
 *   objectStore: (name: string) => IdbStoreLike;
 *   oncomplete: (() => void) | null;
 *   onabort: (() => void) | null;
 * }} IdbTransactionLike
 * @typedef {EventTargetLike & {
 *   objectStoreNames: { contains: (name: string) => boolean };
 *   createObjectStore: (name: string) => unknown;
 *   close: () => void;
 *   transaction: (name: string, mode?: 'readonly' | 'readwrite') => IdbTransactionLike;
 *   onversionchange: (() => void) | null;
 * }} IdbDatabaseLike
 * @typedef {EventTargetLike & {
 *   result: IdbDatabaseLike;
 *   error: Error | null;
 *   onupgradeneeded: (() => void) | null;
 *   onblocked: (() => void) | null;
 *   onerror: (() => void) | null;
 *   onsuccess: (() => void) | null;
 * }} IdbOpenRequestLike
 * @typedef {{ open: (name: string, version: number) => IdbOpenRequestLike }} IdbFactoryLike
 */

/**
 * @param {unknown} value
 * @returns {value is IdbFactoryLike}
 */
function isIdbFactory(value) {
  return typeof value === 'object' && value !== null && 'open' in value && typeof value.open === 'function';
}

/**
 * @param {unknown} root
 * @returns {IdbFactoryLike | null}
 */
function readIndexedDb(root) {
  try {
    if (typeof root === 'object' && root !== null && 'indexedDB' in root && isIdbFactory(root.indexedDB)) {
      return root.indexedDB;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * @param {EventTargetLike} target
 * @param {string} eventName
 * @param {() => void} handler
 */
function listenOnce(target, eventName, handler) {
  if (typeof target.addEventListener === 'function') {
    target.addEventListener(eventName, handler, { once: true });
    return;
  }
  Reflect.set(target, `on${eventName}`, handler);
}

// A single transaction stores the current workspace and its offline edit base together.
/** @type {Promise<IdbDatabaseLike | null> | undefined} */
let opening;
/** @type {unknown} */
let memorySnapshot;
let readFailed = false;

export function clearReadFailure() {
  readFailed = false;
}

/** @returns {Promise<IdbDatabaseLike | null>} */
function database() {
  const idb = readIndexedDb(globalThis);
  if (!idb) {
    return Promise.resolve(null);
  }
  if (opening) {
    return opening;
  }
  /** @type {Promise<IdbDatabaseLike>} */
  const opened = new Promise((resolve, reject) => {
    let abandoned = false;
    /** @type {IdbOpenRequestLike} */
    let request;
    try {
      request = idb.open('gr8r-cache-v1', 1);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    listenOnce(request, 'upgradeneeded', () => {
      if (!request.result.objectStoreNames.contains('workspace')) {
        request.result.createObjectStore('workspace');
      }
    });
    listenOnce(request, 'blocked', () => {
      abandoned = true;
      reject(new Error('IndexedDB open blocked'));
    });
    listenOnce(request, 'error', () => {
      abandoned = true;
      reject(request.error ?? new Error('IndexedDB open failed'));
    });
    listenOnce(request, 'success', () => {
      const db = request.result;
      if (abandoned) {
        db.close();
        return;
      }
      listenOnce(db, 'versionchange', () => {
        db.close();
        if (opening === attempt) {
          opening = undefined;
        }
      });
      resolve(db);
    });
  });
  /** @type {Promise<IdbDatabaseLike | null>} */
  const attempt = opened.catch(() => {
    if (opening === attempt) {
      opening = undefined;
    }
    return null;
  });
  opening = attempt;
  return attempt;
}

/** @returns {Promise<unknown>} */
export async function readCache() {
  if (!readIndexedDb(globalThis)) {
    return structuredClone(memorySnapshot);
  }
  try {
    const db = await database();
    if (!db) {
      throw new Error('Offline cache storage is unavailable.');
    }
    /** @type {Promise<unknown>} */
    const pending = new Promise((resolve, reject) => {
      const req = db.transaction('workspace').objectStore('workspace').get('snapshot');
      listenOnce(req, 'success', () => {
        resolve(req.result);
      });
      listenOnce(req, 'error', () => {
        reject(req.error ?? new Error('IndexedDB read failed'));
      });
    });
    const value = await pending;
    readFailed = false;
    return value;
  } catch (err) {
    readFailed = true;
    throw err;
  }
}

/**
 * @param {unknown} value
 * @returns {Promise<boolean>}
 */
export async function writeCache(value) {
  if (readFailed) {
    return false;
  }
  const db = await database();
  if (!db) {
    memorySnapshot = structuredClone(value);
    return false;
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction('workspace', 'readwrite');
    tx.objectStore('workspace').put(value, 'snapshot');
    listenOnce(tx, 'complete', () => {
      resolve(true);
    });
    listenOnce(tx, 'abort', () => {
      reject(tx.error ?? new Error('IndexedDB write aborted'));
    });
  });
}
