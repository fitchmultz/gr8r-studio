// A single transaction stores the current workspace and its offline edit base together.
let opening, memorySnapshot;
function database() {
  return (opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('gr8r-cache-v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('workspace');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(() => null));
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
