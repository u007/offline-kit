import { describe, expect, it } from "vitest";
import { planDiscard } from "./discard";
import type { HeldConflict } from "./conflict-plan";
import type { ChangeRecord } from "./outbox";

const at = "2026-12-01T10:00:00.000Z";

const waitingChange = (id: string, collection = "workOrders"): ChangeRecord => ({
  id,
  description: `status of ${id}`,
  mutationName: "wo.updateStatus",
  collection,
  rowKey: id,
  type: "update",
  changes: { status: "Closed" },
  modified: { woNo: id, status: "Closed" },
});

const conflictWithSteps = (id: string, stepIds: string[]): HeldConflict => ({
  id,
  mutationName: "wo.updateStatus",
  collection: "workOrders",
  rowKey: "WO-9",
  description: "status of WO-9",
  deviceAt: "2026-12-01T08:00:00.000Z",
  baseVersion: "v1",
  mine: { changes: {}, modified: {} },
  theirs: { row: { woNo: "WO-9" }, version: "v9" },
  reason: "changed",
  lockedBy: null,
  heldAt: "2026-12-01T08:05:00.000Z",
  steps: stepIds.map((txId) => ({
    txId,
    mutationName: "wo.updateStatus",
    collection: "workOrders",
    rowKey: "WO-9",
    key: "WO-9",
    type: "update" as const,
    changes: { status: "Open" },
    modified: { woNo: "WO-9", status: "Open" },
    original: { woNo: "WO-9" },
    description: `held ${txId}`,
    deviceAt: "2026-12-01T08:00:00.000Z",
  })),
  resolving: null,
});

describe("planDiscard", () => {
  it("lists every waiting change and every held change with the reason and its values", () => {
    const plan = planDiscard({
      ownerId: "owner-1",
      waiting: [waitingChange("WO-1"), waitingChange("WO-2")],
      conflicts: [conflictWithSteps("c-1", ["c-1", "c-2"])],
      reason: "account deactivated",
      at,
    });
    expect(plan.entries.map((e) => e.id)).toEqual(["WO-1", "WO-2", "c-1", "c-2"]);
    expect(plan.entries.every((e) => e.reason === "account deactivated" && e.discardedAt === at)).toBe(true);
    expect(plan.entries[0]).toEqual(expect.objectContaining({ changes: { status: "Closed" }, modified: { woNo: "WO-1", status: "Closed" } }));
    expect(plan.waitingCount).toBe(2);
    expect(plan.conflictCount).toBe(1);
  });

  it("names each collection it touches once", () => {
    const plan = planDiscard({
      ownerId: "owner-1",
      waiting: [waitingChange("WO-1"), waitingChange("WO-2", "attendance")],
      conflicts: [conflictWithSteps("c-1", ["c-1"])],
      reason: "discarded",
      at,
    });
    expect(plan.collections.sort()).toEqual(["attendance", "workOrders"]);
  });

  it("discards nothing when nothing is waiting", () => {
    expect(planDiscard({ ownerId: "owner-1", waiting: [], conflicts: [], reason: "x", at })).toEqual({
      entries: [],
      collections: [],
      waitingCount: 0,
      conflictCount: 0,
    });
  });
});
