// Hands a screenshot from the service worker to the preview page via IndexedDB.
const open = () => new Promise((resolve, reject) => {
  const req = indexedDB.open('shots', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('shots');
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const tx = async (fn) => {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction('shots', 'readwrite');
    const result = fn(t.objectStore('shots'));
    t.oncomplete = () => { db.close(); resolve(result.result); };
    t.onerror = () => { db.close(); reject(t.error); };
  });
};

// record: { blob, hostname, takenAt }
export async function saveShot(record) {
  const id = crypto.randomUUID();
  await tx(store => store.put(record, id));
  return id;
}

// Reads and deletes in one transaction, so a record is only ever shown once.
export async function takeShot(id) {
  return tx(store => {
    const req = store.get(id);
    store.delete(id);
    return req;
  });
}
