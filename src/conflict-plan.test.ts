import { describe, expect, it } from "vitest";
import { planResolution, conflictRowKeys, type HeldConflict, type HeldStep } from "./conflict-plan";

function step(txId: string, rowKey: string, deviceAt: string, changes: object = { status: "In Progress" }): HeldStep {
  return {
    txId,
    mutationName: "wo.updateStatus",
    collection: "workOrders",
    rowKey,
    key: rowKey,
    type: "update",
    changes,
    modified: { woNo: rowKey, ...changes },
    original: { woNo: rowKey, status: "Open" },
    description: `status of ${rowKey}`,
    deviceAt,
  };
}

function conflict(overrides: Partial<HeldConflict> = {}): HeldConflict {
  const first = step("tx-1", "WO-1", "2026-12-01T08:00:00.000Z");
  return {
    id: "tx-1",
    mutationName: "wo.updateStatus",
    collection: "workOrders",
    rowKey: "WO-1",
    description: "status of WO-1",
    deviceAt: "2026-12-01T08:00:00.000Z",
    baseVersion: "v1",
    mine: { changes: first.changes, modified: first.modified },
    theirs: { row: { woNo: "WO-1", status: "Closed" }, version: "v9" },
    reason: "changed",
    lockedBy: null,
    heldAt: "2026-12-01T08:05:00.000Z",
    steps: [first],
    resolving: null,
    ...overrides,
  };
}

describe("planResolution: keep mine", () => {
  it("writes over the server's version and re-queues the steps in order", () => {
    const second = step("tx-2", "WO-1", "2026-12-01T08:02:00.000Z", { status: "Closed" });
    const plan = planResolution(conflict({ steps: [step("tx-1", "WO-1", "2026-12-01T08:00:00.000Z"), second] }), { keep: "mine" });
    expect(plan.version).toEqual({ set: "v9" });
    expect(plan.changes.map((c) => (c.body.kind === "step" ? c.body.step.txId : "merged"))).toEqual(["tx-1", "tx-2"]);
  });

  it("keeps each change's original device time", () => {
    const plan = planResolution(conflict(), { keep: "mine" });
    expect(plan.changes.map((c) => c.deviceAt)).toEqual(["2026-12-01T08:00:00.000Z"]);
  });

  it("records the resolution on the first change only, with the conflict id", () => {
    const second = step("tx-2", "WO-1", "2026-12-01T08:02:00.000Z");
    const plan = planResolution(conflict({ steps: [step("tx-1", "WO-1", "2026-12-01T08:00:00.000Z"), second] }), { keep: "mine" });
    expect(plan.changes[0]?.resolution).toEqual({ conflictId: "tx-1", kind: "mine" });
    expect(plan.changes[1]?.resolution).toBeUndefined();
  });

  it("refuses when the server gave no version to write over", () => {
    expect(() => planResolution(conflict({ theirs: { row: null, version: null } }), { keep: "mine" })).toThrow(/did not say which version/);
  });

  it("refuses for a row the server deleted, because there is no version to write over", () => {
    expect(() => planResolution(conflict({ theirs: null, reason: "deleted" }), { keep: "mine" })).toThrow(/deleted on the server/);
  });
});

describe("planResolution: keep theirs", () => {
  it("drops the held steps and records the server's version for later edits", () => {
    const plan = planResolution(conflict(), { keep: "theirs" });
    expect(plan.changes).toEqual([]);
    expect(plan.version).toEqual({ set: "v9" });
  });

  it("forgets the row's version when the server deleted it", () => {
    expect(planResolution(conflict({ theirs: null, reason: "deleted" }), { keep: "theirs" })).toEqual({ version: { remove: true }, changes: [] });
  });
});

describe("planResolution: retry", () => {
  it("re-queues a locked conflict's steps unchanged, with their device times and no resolution", () => {
    const locked = conflict({ reason: "locked", lockedBy: "Ravi", theirs: { row: null, version: null } });
    const plan = planResolution(locked, { retry: true });
    expect(plan.version).toBeNull();
    expect(plan.changes.map((c) => c.deviceAt)).toEqual(["2026-12-01T08:00:00.000Z"]);
    expect(plan.changes[0]?.resolution).toBeUndefined();
  });

  it("refuses a changed or deleted conflict, which a retry would only hold again", () => {
    expect(() => planResolution(conflict(), { retry: true })).toThrow(/cannot be retried unchanged/);
  });
});

describe("planResolution: merged", () => {
  it("makes one change, against the server's version, that keeps the first device time", () => {
    const merge = (theirs: unknown) => {
      void theirs;
    };
    const plan = planResolution(conflict({ steps: [step("tx-1", "WO-1", "2026-12-01T08:00:00.000Z"), step("tx-2", "WO-1", "2026-12-01T08:02:00.000Z")] }), { merged: merge });
    expect(plan.version).toEqual({ set: "v9" });
    expect(plan.changes).toHaveLength(1);
    const change = plan.changes[0];
    if (change === undefined) throw new Error("no change planned");
    expect(change.deviceAt).toBe("2026-12-01T08:00:00.000Z");
    expect(change.mutationName).toBe("wo.updateStatus");
    expect(change.body).toEqual({ kind: "merged", theirs: { woNo: "WO-1", status: "Closed" }, merge });
    expect(change.resolution).toEqual({ conflictId: "tx-1", kind: "merged" });
  });

  it("refuses when the server did not send the current row", () => {
    expect(() => planResolution(conflict({ theirs: { row: null, version: "v9" } }), { merged: () => undefined })).toThrow(/cannot be merged/);
  });
});

describe("conflictRowKeys", () => {
  it("gives every collection a set, and marks the rows with an open conflict", () => {
    const keys = conflictRowKeys([conflict()], ["workOrders", "attendance"]);
    expect([...keys.workOrders]).toEqual(["WO-1"]);
    expect([...keys.attendance]).toEqual([]);
  });

  it("throws for a conflict on a collection the registry does not know", () => {
    expect(() => conflictRowKeys([conflict({ collection: "ghosts" })], ["workOrders"])).toThrow(/unknown collection ghosts/);
  });
});
