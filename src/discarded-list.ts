/* The discarded-change list: changes the server refused, or that the app discarded, kept on the device so the status page can
 * show them with the reason and offer "copy my values" (each entry keeps the change's values). Stored in IndexedDB with the held
 * conflicts, never in localStorage, because the values can be large.
 *
 * The list is cached in memory so the status snapshot can read it synchronously. Writes update the cache at once and then the
 * store; `record` resolves when the store has the entries. The limit is counted per owner, and a batch larger than the limit is
 * kept whole: a discard must never drop a change the user needs to see. Each owner sees only its own entries (readFor). Attached
 * on start(); detached when the kit stops. */
import { createStore, type Store } from "./store";
import { ownerKeyOf, prependDiscarded, type DiscardedChange } from "./outbox-model";

/** The durable side. The IndexedDB implementation is in conflict-store.ts; the tests use memoryDiscardedStore(). */
export type DiscardedStore = {
  list(): Promise<DiscardedChange[]>;
  put(entries: readonly DiscardedChange[]): Promise<void>;
  remove(ids: readonly string[]): Promise<void>;
  clear(): Promise<void>;
};

export type DiscardedList = {
  /** Loads the stored entries into the cache. Call once per start, before anything is recorded. */
  attach(store: DiscardedStore): Promise<void>;
  detach(): void;
  /** Every cached entry, of every owner, newest first. Empty until attach() has run. The app never sees this: see readFor(). */
  read(): DiscardedChange[];
  /** The cached entries that belong to `ownerId`, newest first. Entries with no recorded owner match no owner. */
  readFor(ownerId: string): DiscardedChange[];
  /** Adds entries (a batch keeps its order). Each owner keeps its newest `limit` entries, or the batch when it is larger. */
  record(entries: readonly DiscardedChange[]): Promise<void>;
  /** Removes every entry. */
  clear(): Promise<void>;
  readonly entries: Store<DiscardedChange[]>;
};

export function createDiscardedList(limit: number): DiscardedList {
  const cache = createStore<DiscardedChange[]>([]);
  let store: DiscardedStore | null = null;

  const connected = (): DiscardedStore => {
    if (store === null) throw new Error("the discarded-change list is not loaded: start() has not opened the store");
    return store;
  };

  return {
    async attach(next) {
      store = next;
      cache.set(await next.list());
    },
    detach() {
      store = null;
      cache.set([]);
    },
    read: () => cache.get(),
    readFor: (ownerId) => cache.get().filter((entry) => ownerKeyOf(entry) === ownerId),
    async record(entries) {
      const target = connected();
      if (entries.length === 0) return;
      const { kept, evicted } = prependDiscarded(cache.get(), entries, limit);
      cache.set(kept);
      await target.put(entries);
      if (evicted.length > 0) await target.remove(evicted.map((entry) => entry.id));
    },
    async clear() {
      const target = connected();
      cache.set([]);
      await target.clear();
    },
    entries: cache,
  };
}
