/* Pure outbox logic: ordering queued changes for replay, the per-row markers, and the discarded-change list's trim rule.
 * No browser or server imports, so it is unit-tested directly (outbox-model.test.ts). */

/** A queued change as a status page shows it. `collection` is the registry key the app gave the collection, and
 *  `rowKey` ties the change to one row in that collection. */
export type PendingChange = {
  id: string;
  mutationFnName: string;
  description: string;
  collection: string;
  rowKey: string;
  deviceAt: string;
  createdAt: string;
  state: "queued" | "retrying";
  lastError: string | null;
};

/** Prefix of every outbox row. The library's OutboxManager writes `tx:<id>`; the kit counts rows by it for the owner check. */
export const OUTBOX_TRANSACTION_PREFIX = "tx:";

/** A change that will not be sent: the server refused it, or the app discarded it. `changes` and `modified` keep the values the
 *  change had, so the app can offer "copy my values". A discarded change without values (from a kit that stored none) has nulls. */
export type DiscardedChange = {
  id: string;
  description: string;
  reason: string;
  discardedAt: string;
  mutationName: string | null;
  collection: string | null;
  rowKey: string | null;
  type: "insert" | "update" | "delete" | null;
  changes: object | null;
  modified: object | null;
};

export type OutboxSnapshot = { pending: PendingChange[]; discarded: DiscardedChange[] };

/** Replay order: oldest first, then by change id so equal timestamps stay deterministic. Returns a sorted copy. */
export function sortOutbox<T extends { createdAt: string; id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** Per-collection sets of row keys that have a change waiting. Every name in `collectionNames` gets a set, even an
 *  empty one, so a screen can read any collection without a missing-key check. Throws on a change for a collection
 *  the registry does not know, because that would otherwise be silently unmarked. */
export function pendingRowKeys<N extends string>(
  pending: readonly PendingChange[],
  collectionNames: readonly N[],
): Record<N, Set<string>> {
  const result = {} as Record<N, Set<string>>;
  for (const name of collectionNames) result[name] = new Set<string>();
  for (const change of pending) {
    const set = Object.hasOwn(result, change.collection) ? result[change.collection as N] : undefined;
    if (set === undefined) throw new Error(`queued change ${change.id} names unknown collection ${change.collection}`);
    set.add(change.rowKey);
  }
  return result;
}

/** Adds a batch to the newest-first list. Keeps the newest `limit` entries, or the whole batch when the batch is larger, and
 *  returns the entries evicted by the trim so the store can drop them. Pure. */
export function prependDiscarded(
  list: readonly DiscardedChange[],
  batch: readonly DiscardedChange[],
  limit: number,
): { kept: DiscardedChange[]; evicted: DiscardedChange[] } {
  const merged = [...batch, ...list];
  const keep = Math.max(limit, batch.length);
  return { kept: merged.slice(0, keep), evicted: merged.slice(keep) };
}
