/* Durable storage for held conflicts and the discarded-change list. A conflict holds the device's values (`mine` can be large), so
 * both live in one IndexedDB database, not localStorage. The IndexedDB store is browser only; the in-memory stores are for tests
 * and need nothing from the browser. The database is closable so clearLocalData() can release it before it deletes the database. */
import { errorText } from "./errors";
import type { HeldConflict } from "./conflict-plan";
import type { DiscardedStore } from "./discarded-list";
import type { DiscardedChange } from "./outbox-model";

export interface ConflictStore {
  list(): Promise<HeldConflict[]>;
  put(conflict: HeldConflict): Promise<void>;
  remove(id: string): Promise<void>;
}

/** Both stores of the conflict database, and the close that releases the connection. */
export type ConflictDatabase = {
  conflicts: ConflictStore;
  discarded: DiscardedStore;
  /** Releases the connection. Further calls on either store reject. */
  close(): void;
};

/** In-memory stores for the tests. Nothing is persisted. */
export function memoryConflictDatabase(): ConflictDatabase {
  const held = new Map<string, HeldConflict>();
  const discarded = new Map<string, DiscardedChange>();
  let closed = false;
  const check = () => {
    if (closed) throw new Error("the conflict database was closed");
  };
  return {
    conflicts: {
      async list() {
        check();
        return [...held.values()];
      },
      async put(conflict) {
        check();
        held.set(conflict.id, conflict);
      },
      async remove(id) {
        check();
        held.delete(id);
      },
    },
    discarded: {
      async list() {
        check();
        return [...discarded.values()];
      },
      async put(entries) {
        check();
        for (const entry of entries) discarded.set(entry.id, entry);
      },
      async remove(ids) {
        check();
        for (const id of ids) discarded.delete(id);
      },
      async clear() {
        check();
        discarded.clear();
      },
    },
    close() {
      closed = true;
    },
  };
}

const HELD_STORE = "held";
const DISCARDED_STORE = "discarded";
const DATABASE_VERSION = 2;

/** The structural check for a stored record. A record that fails it is a corrupt store, so reading it throws rather than
 *  being used as a conflict. */
function isHeldConflict(value: unknown): value is HeldConflict {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "collection" in value &&
    typeof value.collection === "string" &&
    "rowKey" in value &&
    typeof value.rowKey === "string" &&
    "steps" in value &&
    Array.isArray(value.steps)
  );
}

/** Opens (or creates) the IndexedDB database that holds the held conflicts and the discarded changes. Browser only. Version 1
 *  (0.2) held only conflicts; version 2 adds the discarded store. */
export async function openConflictDatabase(dbName: string): Promise<ConflictDatabase> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      for (const name of [HELD_STORE, DISCARDED_STORE]) {
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name, { keyPath: "id" });
      }
    };
    request.onerror = () => reject(new Error(`could not open IndexedDB ${dbName}: ${errorText(request.error)}`));
    request.onsuccess = () => resolve(request.result);
  });
  // Another tab deleting the database (a wipe) must not be blocked by this tab's open connection.
  db.onversionchange = () => {
    console.warn("another tab is clearing the held conflicts; this tab releases them", { database: dbName });
    db.close();
  };

  /** Runs one request in a transaction and resolves only when the transaction has committed, so a write is durable
   *  before the caller goes on. */
  function transact<T>(
    storeName: string,
    mode: IDBTransactionMode,
    what: string,
    run: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const request = run(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(new Error(`${what}: ${errorText(transaction.error)}`));
    });
  }

  const conflicts: ConflictStore = {
    async list() {
      const rows = await transact(HELD_STORE, "readonly", "could not read held conflicts", (store) => store.getAll());
      return rows.map((row: unknown) => {
        if (!isHeldConflict(row)) throw new Error("held conflicts: a stored record has an unexpected shape");
        return row;
      });
    },
    async put(conflict) {
      await transact(HELD_STORE, "readwrite", "could not save a held conflict", (store) => store.put(conflict));
    },
    async remove(id) {
      await transact(HELD_STORE, "readwrite", "could not remove a held conflict", (store) => store.delete(id));
    },
  };

  const discarded: DiscardedStore = {
    async list() {
      const rows = await transact(DISCARDED_STORE, "readonly", "could not read discarded changes", (store) => store.getAll());
      return rows.map((row: unknown) => {
        if (!isDiscardedChange(row)) throw new Error("discarded changes: a stored record has an unexpected shape");
        return row;
      });
    },
    async put(entries) {
      for (const entry of entries) {
        await transact(DISCARDED_STORE, "readwrite", "could not save a discarded change", (store) => store.put(entry));
      }
    },
    async remove(ids) {
      for (const id of ids) {
        await transact(DISCARDED_STORE, "readwrite", "could not remove a discarded change", (store) => store.delete(id));
      }
    },
    async clear() {
      await transact(DISCARDED_STORE, "readwrite", "could not clear discarded changes", (store) => store.clear());
    },
  };

  return {
    conflicts,
    discarded,
    close() {
      db.close();
    },
  };
}

function isDiscardedChange(value: unknown): value is DiscardedChange {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "reason" in value &&
    typeof value.reason === "string" &&
    "discardedAt" in value &&
    typeof value.discardedAt === "string"
  );
}
