/* The device's copy of each versioned row's server version, keyed by collection and row key. A queued change is sent with the
 * version the server last gave this device for its row, so a change made on a stale copy is refused instead of overwriting
 * newer data.
 *
 * Two sources write it, and each entry records a sequence number so the newer write wins:
 * - a successful send: the version the server returned for the change (`set`).
 * - a collection refresh: the versions of the rows the server just returned (`absorb`). A refresh started before a send
 *   finished must not overwrite that send's version, so `absorb` skips any row set after the refresh's `mark()`.
 *
 * It is device state, kept in the same key-value store as the discarded-change list and wiped with it. Pure apart from that
 * store, so it is unit-tested with an in-memory store (row-versions.test.ts). */
import { errorText } from "./errors";
import type { RowVersion } from "./conflict";
import type { KeyValueStore } from "./local-store";

export type RowVersions = {
  get(collection: string, rowKey: string): RowVersion | undefined;
  /** Records the version a successful send returned for a row. */
  set(collection: string, rowKey: string, version: RowVersion): void;
  /** Forgets a row's version (the server returned none for a delete). */
  remove(collection: string, rowKey: string): void;
  /** A point in the sequence. Take it before a server read starts, and pass it to `absorb` when the read returns. */
  mark(): number;
  /** Applies the versions of rows a server read returned. A row whose version was set after `mark` is kept as it is. */
  absorb(collection: string, rows: readonly { rowKey: string; version: RowVersion }[], mark: number): void;
  /** Forgets every version and removes the stored copy. */
  clear(): void;
};

type Entry = { collection: string; rowKey: string; version: RowVersion; seq: number };

function entryId(collection: string, rowKey: string): string {
  return JSON.stringify([collection, rowKey]);
}

/** Reads the stored entries. An entry that does not have the expected shape is logged and dropped, so its row has no version
 *  and a change to it is refused with a reason rather than sent without one. */
function readEntries(storage: KeyValueStore, key: string): Entry[] {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch (err) {
    console.warn("could not read the row versions; changes to versioned rows will be refused until they are loaded again", {
      key,
      error: errorText(err),
    });
    return [];
  }
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn("row versions are not valid JSON; ignoring them", { key, error: errorText(err) });
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.warn("row versions have an unexpected shape; ignoring them", { key });
    return [];
  }
  const entries: Entry[] = [];
  for (const item of parsed) {
    if (isEntry(item)) {
      entries.push(item);
    } else {
      console.warn("dropped a stored row version with an unexpected shape", { key });
    }
  }
  return entries;
}

function isEntry(value: unknown): value is Entry {
  return (
    typeof value === "object" &&
    value !== null &&
    "collection" in value &&
    typeof value.collection === "string" &&
    "rowKey" in value &&
    typeof value.rowKey === "string" &&
    "version" in value &&
    (typeof value.version === "string" || typeof value.version === "number") &&
    "seq" in value &&
    typeof value.seq === "number"
  );
}

export function createRowVersions(storage: KeyValueStore, key: string): RowVersions {
  // The stored copy is read on first use, not when the kit is created, so a kit built where storage is unavailable (a test,
  // or the server) does not log a read failure it never needed.
  let entries: Map<string, Entry> | null = null;
  let sequence = 0;
  const loaded = (): Map<string, Entry> => {
    if (entries === null) {
      entries = new Map<string, Entry>();
      for (const entry of readEntries(storage, key)) {
        entries.set(entryId(entry.collection, entry.rowKey), entry);
        sequence = Math.max(sequence, entry.seq);
      }
    }
    return entries;
  };

  const save = () => {
    try {
      storage.setItem(key, JSON.stringify([...loaded().values()]));
    } catch (err) {
      console.warn("could not save the row versions; they will be lost on reload", { key, error: errorText(err) });
    }
  };

  const put = (collection: string, rowKey: string, version: RowVersion) => {
    sequence += 1;
    loaded().set(entryId(collection, rowKey), { collection, rowKey, version, seq: sequence });
  };

  return {
    get(collection, rowKey) {
      return loaded().get(entryId(collection, rowKey))?.version;
    },
    set(collection, rowKey, version) {
      put(collection, rowKey, version);
      save();
    },
    remove(collection, rowKey) {
      loaded().delete(entryId(collection, rowKey));
      save();
    },
    mark() {
      loaded();
      return sequence;
    },
    absorb(collection, rows, mark) {
      let changed = false;
      for (const row of rows) {
        const current = loaded().get(entryId(collection, row.rowKey));
        if (current !== undefined && current.seq > mark) continue;
        put(collection, row.rowKey, row.version);
        changed = true;
      }
      if (changed) save();
    },
    clear() {
      loaded().clear();
      storage.removeItem(key);
    },
  };
}
