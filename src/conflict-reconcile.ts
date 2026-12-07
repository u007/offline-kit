/* Start-up reconcile for a conflict whose resolution was interrupted by a crash. A resolution (1) marks the conflict `resolving`
 * with the number of changes it will re-queue, (2) re-queues them, each carrying the conflict id, and (3) deletes the conflict.
 * On start, for each marked conflict:
 * - every planned change is in the outbox: step 3 was lost, so the conflict is deleted.
 * - fewer are in the outbox (including none): step 2 was not finished, so the re-queued changes that exist are removed again
 *   and the mark is cleared. The person resolves again.
 * Pure: it decides; the kit performs the removals. Unit-tested in conflict-reconcile.test.ts. */
import type { HeldConflict } from "./conflict-plan";

export type ReconcileAction =
  | { kind: "delete"; conflictId: string }
  | { kind: "clear-mark"; conflictId: string; queued: number };

/** `queuedByConflict` counts the outbox changes that carry each conflict id. */
export function reconcileResolving(conflicts: readonly HeldConflict[], queuedByConflict: ReadonlyMap<string, number>): ReconcileAction[] {
  const actions: ReconcileAction[] = [];
  for (const conflict of conflicts) {
    if (conflict.resolving === null) continue;
    const queued = queuedByConflict.get(conflict.id) ?? 0;
    if (queued >= conflict.resolving.planned) {
      actions.push({ kind: "delete", conflictId: conflict.id });
    } else {
      actions.push({ kind: "clear-mark", conflictId: conflict.id, queued });
    }
  }
  return actions;
}
