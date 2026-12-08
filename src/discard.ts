/* The discard plan: which waiting changes and held conflicts a discard removes, and the discarded-list entries that keep their
 * values. Pure (the kit performs the removals), so it is unit-tested with plain values. A held conflict contributes one entry per
 * change it holds: the list must show every refused change. */
import type { HeldConflict } from "./conflict-plan";
import type { ChangeRecord } from "./outbox";
import { discardedEntryOf } from "./outbox";
import type { DiscardedChange } from "./outbox-model";

export type DiscardInput = {
  /** The owner the discarded changes belonged to. */
  ownerId: string;
  waiting: readonly ChangeRecord[];
  conflicts: readonly HeldConflict[];
  reason: string;
  at: string;
};

export type DiscardPlan = {
  entries: DiscardedChange[];
  /** Collections whose optimistic rows change, so they are refreshed. */
  collections: string[];
  waitingCount: number;
  conflictCount: number;
};

export function planDiscard(input: DiscardInput): DiscardPlan {
  const entries: DiscardedChange[] = [];
  const collections = new Set<string>();
  for (const change of input.waiting) {
    entries.push(discardedEntryOf(change, input.reason, input.at, input.ownerId));
    collections.add(change.collection);
  }
  for (const conflict of input.conflicts) {
    for (const step of conflict.steps) {
      entries.push(
        discardedEntryOf(
          {
            id: step.txId,
            description: step.description,
            mutationName: step.mutationName,
            collection: step.collection,
            rowKey: step.rowKey,
            type: step.type,
            changes: step.changes,
            modified: step.modified,
          },
          input.reason,
          input.at,
          input.ownerId,
        ),
      );
      collections.add(step.collection);
    }
  }
  return { entries, collections: [...collections], waitingCount: input.waiting.length, conflictCount: input.conflicts.length };
}
