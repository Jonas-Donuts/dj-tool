// Tiny promise wrapper around IndexedDB. No dependencies.

const DB_NAME = "djtool-library";
const DB_VERSION = 1;
export type StoreName = "tracks" | "folders" | "crates" | "history" | "meta";

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export class LibraryDb {
  private db: IDBDatabase | null = null;

  async open(name = DB_NAME): Promise<void> {
    if (this.db) return;
    const r = indexedDB.open(name, DB_VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains("tracks")) db.createObjectStore("tracks", { keyPath: "id" });
      if (!db.objectStoreNames.contains("folders")) db.createObjectStore("folders", { keyPath: "id" });
      if (!db.objectStoreNames.contains("crates")) db.createObjectStore("crates", { keyPath: "id" });
      if (!db.objectStoreNames.contains("history")) db.createObjectStore("history", { keyPath: "id" });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
    };
    this.db = await req(r);
  }

  private store(name: StoreName, mode: IDBTransactionMode): IDBObjectStore {
    if (!this.db) throw new Error("Library database is not open");
    return this.db.transaction(name, mode).objectStore(name);
  }

  all<T>(name: StoreName): Promise<T[]> { return req(this.store(name, "readonly").getAll()) as Promise<T[]>; }
  get<T>(name: StoreName, key: string): Promise<T | undefined> { return req(this.store(name, "readonly").get(key)) as Promise<T | undefined>; }
  async put<T>(name: StoreName, value: T): Promise<void> { await req(this.store(name, "readwrite").put(value)); }
  async del(name: StoreName, key: string): Promise<void> { await req(this.store(name, "readwrite").delete(key)); }

  /** Write many records in one transaction (used by folder scans and backup restore). */
  putMany<T>(name: StoreName, values: T[]): Promise<void> {
    if (!this.db) return Promise.reject(new Error("Library database is not open"));
    const tx = this.db.transaction(name, "readwrite");
    const st = tx.objectStore(name);
    for (const v of values) st.put(v);
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
}
