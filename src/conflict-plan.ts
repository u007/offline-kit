/* Held conflicts: the record the kit keeps for a versioned change the server refused, and the pure planner that turns a person's
 * resolution into the changes to queue again. No browser or database imports, so it is unit-tested directly
 * (conflict-plan.test.ts). The kit does the queueing; this module only decides what to queue and why. */
import type { ConflictReason, RowVersion } from "./conflict";

/** One queued change held inside a conflict. Steps are kept in replay order; the first one is the change that was refused. */
export type HeldStep = {
  /** The offline transaction this change was stored under. A change is held once, so a replay after a crash is a no-op. */
  txId: string;
  mutationName: string;
  /** The registry key of the collection. */
  collection: string;
  rowKey: string;
  key: string | number;
  type: "insert" | "update" | "delete";
  /** The fields the change set, and the row before and after the optimistic change. */
  changes: object;
  modified: object;
  original: object;
  description: string;
  /** The device time the person acted. Kept on re-queue. */
  deviceAt: string;
};

/** Written before a resolution re-queues its changes, so a crash in the middle can be reconciled on the next start. `planned` is the
 *  number of changes the resolution will queue. */
export type ResolvingMark = { at: string; resolution: "mine" | "merged" | "retry"; planned: number };

/** A conflict held for a person to resolve. `id` is the transaction id of the first held change. */
export type HeldConflict = {
  id: string;
  mutationName: string;
  collection: string;
  rowKey: string;
  description: string;
  deviceAt: string;
  /** The version the device had for the row when the change was first sent, if known. Informational. */
  baseVersion: RowVersion | undefined;
  /** The first change's values. */
  mine: { changes: object; modified: object };
  /** The row as the server has it now. Null when the row was deleted. `version` is null when the server did not say. */
  theirs: { row: unknown; version: RowVersion | null } | null;
  reason: ConflictReason;
  lockedBy: string | null;
  heldAt: string;
  /** Every held change for this row, in replay order. */
  steps: HeldStep[];
  /** Set while a resolution is re-queuing this conflict's changes. A conflict in this state is not held against new replays. */
  resolving: ResolvingMark | null;
};

/** What the person chose. `merged` receives the server's row and makes the merged optimistic change itself. */
export type ConflictResolution =
  | { keep: "mine" }
  | { keep: "theirs" }
  | { retry: true }
  | { merged: (theirs: unknown) => void };

/** One change to queue again. `body` is either a held step (replayed as it was) or the app's merge callback. */
export type PlannedChange = {
  mutationName: string;
  collection: string;
  rowKey: string;
  /** The device time of the original change. A re-queued change keeps it; the server audits it. */
  deviceAt: string;
  body: { kind: "step"; step: HeldStep } | { kind: "merged"; theirs: unknown; merge: (theirs: unknown) => void };
  /** Recorded on the change's metadata so the server can log the resolution. Only the first change of a resolution has it. */
  resolution?: { conflictId: string; kind: "mine" | "merged" };
};

/** What to do with the device's version map, and what to queue. `version: null` leaves the map unchanged. */
export type ResolutionPlan = {
  version: { set: RowVersion } | { remove: true } | null;
  changes: PlannedChange[];
};

function stepChange(step: HeldStep): PlannedChange {
  return { mutationName: step.mutationName, collection: step.collection, rowKey: step.rowKey, deviceAt: step.deviceAt, body: { kind: "step", step } };
}

/** Plans a resolution. Throws with the reason when the resolution does not fit the conflict (for example keeping mine for a
 *  row the server deleted, where there is no version to write over). Nothing is queued by this function. */
export function planResolution(conflict: HeldConflict, resolution: ConflictResolution): ResolutionPlan {
  if ("keep" in resolution && resolution.keep === "theirs") {
    if (conflict.theirs === null) return { version: { remove: true }, changes: [] };
    const version = conflict.theirs.version === null ? null : { set: conflict.theirs.version };
    return { version, changes: [] };
  }

  if ("retry" in resolution) {
    if (conflict.reason !== "locked") {
      throw new Error(`a conflict with reason "${conflict.reason}" cannot be retried unchanged; keep mine, merge, or keep theirs`);
    }
    return { version: null, changes: conflict.steps.map(stepChange) };
  }

  // keep mine and merged both write over the server's current version, so both need it.
  if (conflict.theirs === null) {
    throw new Error("the row was deleted on the server; keep theirs drops these changes");
  }
  const theirs = conflict.theirs;
  if (theirs.version === null) {
    throw new Error(`the server did not say which version of the row it has; keep theirs or retry (if locked) instead`);
  }
  const version = { set: theirs.version };
  const conflictId = conflict.id;

  if ("merged" in resolution) {
    if (theirs.row === null) throw new Error("the server did not send the current row, so it cannot be merged by hand");
    const head = conflict.steps[0];
    if (head === undefined) throw new Error("the conflict holds no change to merge");
    return {
      version,
      changes: [
        {
          mutationName: head.mutationName,
          collection: head.collection,
          rowKey: head.rowKey,
          deviceAt: head.deviceAt,
          body: { kind: "merged", theirs: theirs.row, merge: resolution.merged },
          resolution: { conflictId, kind: "merged" },
        },
      ],
    };
  }

  return {
    version,
    changes: conflict.steps.map((step, index) => {
      const planned = stepChange(step);
      return index === 0 ? { ...planned, resolution: { conflictId, kind: "mine" } } : planned;
    }),
  };
}

/** Row keys with an open conflict, per collection. Every collection name gets a set, even an empty one. */
export function conflictRowKeys<N extends string>(conflicts: readonly HeldConflict[], collectionNames: readonly N[]): Record<N, Set<string>> {
  const result = {} as Record<N, Set<string>>;
  for (const name of collectionNames) result[name] = new Set<string>();
  for (const conflict of conflicts) {
    if (!Object.hasOwn(result, conflict.collection)) {
      throw new Error(`held conflict ${conflict.id} names unknown collection ${conflict.collection}`);
    }
    result[conflict.collection as N].add(conflict.rowKey);
  }
  return result;
}
