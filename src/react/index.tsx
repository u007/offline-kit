/* React bindings. Mounted once inside the signed-in shell. The kit does the work; these hooks only subscribe to it.
 * No UI components and no CSS. Import this entry only in client code that runs after mount. */
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { CollectionMap, OfflineCollections } from "../collections";
import { errorText } from "../errors";
import type { MutationMap, OfflineKit } from "../kit";
import type { OfflineStatus } from "../status";
import type { OutboxSnapshot } from "../outbox-model";
import type { HeldConflict } from "../conflict-plan";

export type OfflineProviderProps<C extends CollectionMap, M extends MutationMap<C>> = {
  kit: OfflineKit<C, M>;
  /** The stable id of the signed-in user (or user and tenant). The kit uses it to decide whether waiting changes may replay. */
  ownerId: string;
  /** The signed-in account, remembered for offline use. Pass a stable object (memoise it): a new object re-runs the effect. */
  account: object;
  /** How often the pending count and the outbox are re-read. Defaults to 2000 ms. */
  pollMs?: number;
};

/** Starts the kit, remembers the account, and polls the outbox while mounted. Renders nothing. */
export function OfflineProvider<C extends CollectionMap, M extends MutationMap<C>>({
  kit,
  ownerId,
  account,
  pollMs = 2000,
}: OfflineProviderProps<C, M>): null {
  useEffect(() => {
    kit.rememberAccount(account);
    kit.start({ ownerId }).catch((err: unknown) => {
      // The kit has already emitted "start-failed" to onEvent; the app decides what to show.
      console.error("offline sync did not start", { app: kit.appId, error: errorText(err) });
    });
    const timer = window.setInterval(() => kit.outbox.refresh(), pollMs);
    return () => window.clearInterval(timer);
  }, [kit, ownerId, account, pollMs]);
  return null;
}

/** The persisted collections once start() has finished, or null before that and after clearLocalData(). */
export function useOfflineCollections<C extends CollectionMap, M extends MutationMap<C>>(
  kit: OfflineKit<C, M>,
): OfflineCollections<C> | null {
  return useSyncExternalStore(
    kit.status.subscribe,
    () => kit.collections,
    () => null,
  );
}

/** The queued and discarded changes. Re-renders whenever the outbox is re-read. */
export function useOutbox<C extends CollectionMap, M extends MutationMap<C>>(kit: OfflineKit<C, M>): OutboxSnapshot {
  return useSyncExternalStore(kit.outbox.subscribe, kit.outbox.snapshot, kit.outbox.snapshot);
}

/** Per-collection row keys that have a change waiting. A row shows "queued" when its key is in the set. */
export function usePendingRows<C extends CollectionMap, M extends MutationMap<C>>(
  kit: OfflineKit<C, M>,
): Record<keyof C & string, Set<string>> {
  const snapshot = useOutbox(kit);
  return useMemo(() => kit.pendingRowKeys(snapshot), [kit, snapshot]);
}

/** The status: whether the server answered the last refresh, the pending count, the last sync time, and started. */
export function useOfflineStatus<C extends CollectionMap, M extends MutationMap<C>>(kit: OfflineKit<C, M>): OfflineStatus {
  return useSyncExternalStore(kit.status.subscribe, kit.status.get, kit.status.get);
}

/** The held conflicts, oldest first. Re-renders when a conflict is held or resolved. */
export function useConflicts<C extends CollectionMap, M extends MutationMap<C>>(kit: OfflineKit<C, M>): HeldConflict[] {
  return useSyncExternalStore(kit.conflicts.subscribe, kit.conflicts.snapshot, kit.conflicts.snapshot);
}

/** Per-collection row keys with an open conflict. A row shows "conflict" when its key is in the set. */
export function useConflictRows<C extends CollectionMap, M extends MutationMap<C>>(
  kit: OfflineKit<C, M>,
): Record<keyof C & string, Set<string>> {
  const conflicts = useConflicts(kit);
  return useMemo(() => kit.conflicts.rowKeys(conflicts), [kit, conflicts]);
}
