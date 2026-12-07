import { describe, expect, it } from "vitest";
import { reconcileResolving } from "./conflict-reconcile";
import type { HeldConflict } from "./conflict-plan";

function held(id: string, planned: number | null): HeldConflict {
  return {
    id,
    mutationName: "wo.updateStatus",
    collection: "workOrders",
    rowKey: "WO-1",
    description: "status of WO-1",
    deviceAt: "2026-12-01T08:00:00.000Z",
    baseVersion: "v1",
    mine: { changes: {}, modified: {} },
    theirs: { row: { woNo: "WO-1" }, version: "v9" },
    reason: "changed",
    lockedBy: null,
    heldAt: "2026-12-01T08:05:00.000Z",
    steps: [],
    resolving: planned === null ? null : { at: "2026-12-01T09:00:00.000Z", resolution: "mine", planned },
  };
}

describe("reconcileResolving", () => {
  it("does nothing for a conflict that is not being resolved", () => {
    expect(reconcileResolving([held("tx-1", null)], new Map())).toEqual([]);
  });

  it("deletes the conflict when every planned change is queued: the crash came after the changes were saved", () => {
    expect(reconcileResolving([held("tx-1", 2)], new Map([["tx-1", 2]]))).toEqual([{ kind: "delete", conflictId: "tx-1" }]);
  });

  it("clears the mark when no change was queued: the crash came before the changes were saved", () => {
    expect(reconcileResolving([held("tx-1", 2)], new Map())).toEqual([{ kind: "clear-mark", conflictId: "tx-1", queued: 0 }]);
  });

  it("clears the mark and removes the partial changes when only some were queued", () => {
    expect(reconcileResolving([held("tx-1", 3)], new Map([["tx-1", 1]]))).toEqual([{ kind: "clear-mark", conflictId: "tx-1", queued: 1 }]);
  });

  it("decides each conflict on its own count", () => {
    const actions = reconcileResolving([held("tx-1", 1), held("tx-2", 1)], new Map([["tx-2", 1]]));
    expect(actions).toEqual([
      { kind: "clear-mark", conflictId: "tx-1", queued: 0 },
      { kind: "delete", conflictId: "tx-2" },
    ]);
  });
});
