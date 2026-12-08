/* The status the app reads for its banner and badges. Kept in a tiny store so the React hook can subscribe to it. */
import type { PauseReason } from "./pause";
import type { Store } from "./store";

export type CollectionStatus = { lastLoadedAt: string | null };

export type OfflineStatus = {
  /** False after a collection refresh failed with a network error; true after one reached the server. */
  serverReachable: boolean;
  /** Changes waiting in the outbox, as of the last read. */
  pendingCount: number;
  /** ISO time of the last change the server accepted in this tab, or null. */
  lastSyncAt: string | null;
  /** True once start() has opened the collections and the outbox. */
  started: boolean;
  /** Held conflicts waiting for a person to resolve them. */
  conflictCount: number;
  /** Why sends are held, or null. "session-expired": sign in again and call resume(). "account-refused": the app decides what to
   *  discard, then calls discardWaiting() or resume(). */
  paused: PauseReason | null;
  /** The reason the server gave when it said this account can no longer sync (from `isAccountRefused`), or null. Set with the
   *  "account-refused" pause; cleared when the sends resume, when the waiting changes are discarded, and on start(). */
  accountRefused: string | null;
  /** Set when start() found waiting changes or held conflicts that belong to another owner. Nothing is sent until they are
   *  discarded or the user signs out. Null otherwise. */
  ownerMismatch: { waiting: number; conflicts: number } | null;
  /** Per persisted collection: when its rows were last loaded from the server, kept on the device. */
  collections: Record<string, CollectionStatus>;
};

export function initialStatus(collectionNames: readonly string[]): OfflineStatus {
  const collections: Record<string, CollectionStatus> = {};
  for (const name of collectionNames) collections[name] = { lastLoadedAt: null };
  return {
    serverReachable: true,
    pendingCount: 0,
    lastSyncAt: null,
    started: false,
    conflictCount: 0,
    paused: null,
    accountRefused: null,
    ownerMismatch: null,
    collections,
  };
}

/** Applies a partial update and notifies subscribers only when a field actually changed. */
export function patchStatus(store: Store<OfflineStatus>, patch: Partial<OfflineStatus>): void {
  const current = store.get();
  const changed = (Object.keys(patch) as (keyof OfflineStatus)[]).some((key) => current[key] !== patch[key]);
  if (changed) store.set({ ...current, ...patch });
}
