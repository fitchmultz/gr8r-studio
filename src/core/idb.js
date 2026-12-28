// A single transaction stores the current workspace and its offline edit base together.
let opening, memorySnapshot;
function database() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (opening) return opening;
  const attempt = new Promise((resolve, reject) => {
    let abandoned = false;
    let request;
    try {
      request = indexedDB.open('gr8r-cache-v1', 1);
    } catch (err) {
      reject(err);
      return;
    }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('workspace')) request.result.createObjectStore('workspace');
    };
    request.onblocked = () => {
      abandoned = true;
      reject(new Error('IndexedDB open blocked'));
    };
    request.onerror = () => {
      abandoned = true;
      reject(request.error ?? new Error('IndexedDB open failed'));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (abandoned) {
        db.close();
        return;
      }
      db.onversionchange = () => {
        db.close();
        if (opening === attempt) opening = undefined;
      };
      resolve(db);
    };
  }).catch(() => {
    if (opening === attempt) opening = undefined;
    return null;
  });
  opening = attempt;
  return attempt;
}

export async function readCache() {
  const db = await database();
  if (!db) return structuredClone(memorySnapshot);
  return new Promise((resolve, reject) => {
    const req = db.transaction('workspace').objectStore('workspace').get('snapshot');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function writeCache(value) {
  const db = await database();
  if (!db) {
    memorySnapshot = structuredClone(value);
    return false;
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction('workspace', 'readwrite');
    tx.objectStore('workspace').put(value, 'snapshot');
    tx.oncomplete = () => resolve(true);
    tx.onabort = () => reject(tx.error);
  });
}
