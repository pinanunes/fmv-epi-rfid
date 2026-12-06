// Tiny IndexedDB wrapper. Stores mirror the future PostgreSQL tables.
const NAME = 'fmv-ppe', VERSION = 1;
let dbp;

function open() {
  dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open(NAME, VERSION);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('items', { keyPath: 'code' });
      const t = d.createObjectStore('tags', { keyPath: 'tid' });
      t.createIndex('item', 'item');
      t.createIndex('epc', 'epc');
      const e = d.createObjectStore('events', { keyPath: 'id', autoIncrement: true });
      e.createIndex('item', 'item');
      d.createObjectStore('photos', { keyPath: 'id' });
      d.createObjectStore('settings', { keyPath: 'k' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

async function store(name, mode = 'readonly') {
  return (await open()).transaction(name, mode).objectStore(name);
}

export const db = {
  get: async (s, k) => wrap((await store(s)).get(k)),
  all: async (s) => wrap((await store(s)).getAll()),
  byIndex: async (s, idx, v) => wrap((await store(s)).index(idx).getAll(v)),
  put: async (s, v) => wrap((await store(s, 'readwrite')).put(v)),
  del: async (s, k) => wrap((await store(s, 'readwrite')).delete(k)),
  clear: async (s) => wrap((await store(s, 'readwrite')).clear()),
};

export async function getSetting(k, dflt) {
  const r = await db.get('settings', k);
  return r ? r.v : dflt;
}
export const setSetting = (k, v) => db.put('settings', { k, v });
