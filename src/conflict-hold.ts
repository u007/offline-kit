/* The hold rule for held conflicts. Replay checks a row here before it sends a versioned change:
 * - no conflict open for the row: the change is sent.
 * - a conflict is open for the row: the change joins it as a step, in order, and nothing is sent on top of the unresolved record.
 *   A conflict being resolved (its `resolving` mark is set) is not held against: its re-queued changes must be sent.
 * - a conflict is opened for a refused change: it is stored before the change leaves the outbox, so a crash in between replays
 *   the change and finds it already held (`hold` and `append` are idempotent by transaction id).
 *
 * The cache is what replay reads, so the check is synchronous. Writes go to the ConflictStore and update the cache. Pure apart
 * from the store it is given, so it is unit-tested with memoryConflictDatabase (conflict-hold.test.ts). */
import { createStore, type Store } from "./store";
import type { ConflictStore } from "./conflict-store";
import type { HeldConflict, HeldStep } from "./conflict-plan";

export type ConflictHolds = {
  /** Connects to the store and loads the conflicts it holds. Call once per start, before replay. */
  attach(store: ConflictStore): Promise<void>;
  /** Drops the cache. Nothing is deleted from the store. */
  detach(): void;
  get(id: string): HeldConflict | undefined;
  /** The open conflict for a row, if any, that is not being resolved. Synchronous: replay calls it before every versioned send. */
  heldFor(collection: string, rowKey: string): HeldConflict | undefined;
  list(): HeldConflict[];
  /** Stores a new conflict. A conflict whose id is already held (a replay after a crash) is a no-op. A conflict that is being
   *  resolved for the same row is superseded: its re-queued change was refused again. Any other open conflict for the row is
   *  an error, because replay would then have appended to it instead. */
  hold(conflict: HeldConflict): Promise<void>;
  /** Adds a step to an open conflict. A step whose transaction is already in the conflict is a no-op. */
  append(conflictId: string, step: HeldStep): Promise<void>;
  /** Replaces a held conflict (used to set and clear its `resolving` mark). Cache first, then the store. */
  replace(conflict: HeldConflict): Promise<void>;
  /** Removes a conflict from the cache at once, then from the store. */
  remove(id: string): Promise<void>;
  /** The conflicts as a subscribable store, for the React hooks. */
  readonly conflicts: Store<HeldConflict[]>;
};

export function createConflictHolds(): ConflictHolds {
  const cache = createStore<HeldConflict[]>([]);
  let store: ConflictStore | null = null;

  const connected = (): ConflictStore => {
    if (store === null) throw new Error("held conflicts are not loaded: start() has not opened the conflict store");
    return store;
  };

  const replaceAll = (next: HeldConflict[]) => cache.set(next);

  return {
    async attach(next) {
      store = next;
      replaceAll(await next.list());
    },
    detach() {
      store = null;
      replaceAll([]);
    },
    get(id) {
      return cache.get().find((c) => c.id === id);
    },
    heldFor(collection, rowKey) {
      return cache.get().find((c) => c.collection === collection && c.rowKey === rowKey && c.resolving === null);
    },
    list() {
      return cache.get();
    },
    async hold(conflict) {
      const target = connected();
      const current = cache.get();
      if (current.some((c) => c.id === conflict.id)) return;
      const other = current.find((c) => c.collection === conflict.collection && c.rowKey === conflict.rowKey);
      if (other !== undefined && other.resolving === null) {
        throw new Error(`row ${conflict.rowKey} in ${conflict.collection} already has an open conflict (${other.id})`);
      }
      const kept = other === undefined ? current : current.filter((c) => c.id !== other.id);
      if (other !== undefined) await target.remove(other.id);
      replaceAll([...kept, conflict]);
      await target.put(conflict);
    },
    async append(conflictId, step) {
      const target = connected();
      const current = cache.get().find((c) => c.id === conflictId);
      if (current === undefined) throw new Error(`no held conflict ${conflictId} to add a change to`);
      if (current.steps.some((s) => s.txId === step.txId)) return;
      const updated: HeldConflict = { ...current, steps: [...current.steps, step] };
      replaceAll(cache.get().map((c) => (c.id === conflictId ? updated : c)));
      await target.put(updated);
    },
    async replace(conflict) {
      const target = connected();
      if (!cache.get().some((c) => c.id === conflict.id)) throw new Error(`no held conflict ${conflict.id} to replace`);
      replaceAll(cache.get().map((c) => (c.id === conflict.id ? conflict : c)));
      await target.put(conflict);
    },
    remove(id) {
      const target = connected();
      replaceAll(cache.get().filter((c) => c.id !== id));
      return target.remove(id);
    },
    conflicts: cache,
  };
}
