/* Локальное хранилище: IndexedDB (журнал звонков и контакты). */

const DB_NAME = "sipdesk";
const DB_VERSION = 1;
let db = null;

export function init() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains("history")) {
        const store = database.createObjectStore("history", { keyPath: "id" });
        store.createIndex("startedAt", "startedAt");
        store.createIndex("direction", "direction");
        store.createIndex("status", "status");
      }
      if (!database.objectStoreNames.contains("contacts")) {
        const store = database.createObjectStore("contacts", { keyPath: "id" });
        store.createIndex("name", "name");
      }
      if (!database.objectStoreNames.contains("meta")) {
        database.createObjectStore("meta", { keyPath: "key" });
      }
    };
    request.onsuccess = () => {
      db = request.result;
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
}

function store(name, mode) {
  return db.transaction(name, mode).objectStore(name);
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function getAll(name) {
  return wrap(store(name, "readonly").getAll());
}

export function get(name, key) {
  return wrap(store(name, "readonly").get(key));
}

export function put(name, value) {
  return wrap(store(name, "readwrite").put(value));
}

export function bulkPut(name, values) {
  const transaction = db.transaction(name, "readwrite");
  const objectStore = transaction.objectStore(name);
  for (const value of values) objectStore.put(value);
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

export function remove(name, key) {
  return wrap(store(name, "readwrite").delete(key));
}

export function clear(name) {
  return wrap(store(name, "readwrite").clear());
}

export async function getMeta(key, fallback = null) {
  const record = await get("meta", key);
  return record ? record.value : fallback;
}

export function setMeta(key, value) {
  return put("meta", { key, value });
}
