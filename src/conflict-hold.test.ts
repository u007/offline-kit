import { describe, expect, it } from "vitest";
import { createConflictHolds } from "./conflict-hold";
import { memoryConflictDatabase } from "./conflict-store";
import type { HeldConflict, HeldStep } from "./conflict-plan";

function step(txId: string, rowKey: string): HeldStep {
  return {
    txId,
    mutationName: "wo.updateStatus",
    collection: "workOrders",
    rowKey,
    key: rowKey,
    type: "update",
    changes: { status: "In Progress" },
    modified: { woNo: rowKey, status: "In Progress" },
    original: { woNo: rowKey, status: "Open" },
    description: `status of ${rowKey}`,
    deviceAt: "2026-12-01T08:00:00.000Z",
  };
}

function conflictFor(id: string, rowKey: string): HeldConflict {
  const first = step(id, rowKey);
  return {
    id,
    mutationName: "wo.updateStatus",
    collection: "workOrders",
    rowKey,
    description: first.description,
    deviceAt: first.deviceAt,
    baseVersion: "v1",
    mine: { changes: first.changes, modified: first.modified },
    theirs: { row: { woNo: rowKey }, version: "v9" },
    reason: "changed",
    lockedBy: null,
    heldAt: "2026-12-01T08:05:00.000Z",
    steps: [first],
    resolving: null,
  };
}

async function attached() {
  const holds = createConflictHolds();
  const database = memoryConflictDatabase();
  await holds.attach(database.conflicts);
  return { holds, store: database.conflicts };
}

describe("conflict holds", () => {
  it("refuses to hold before the store is attached", async () => {
    const holds = createConflictHolds();
    await expect(holds.hold(conflictFor("tx-1", "WO-1"))).rejects.toThrow(/not loaded/);
  });

  it("finds an open conflict by row, synchronously", async () => {
    const { holds } = await attached();
    await holds.hold(conflictFor("tx-1", "WO-1"));
    expect(holds.heldFor("workOrders", "WO-1")?.id).toBe("tx-1");
    expect(holds.heldFor("workOrders", "WO-2")).toBeUndefined();
    expect(holds.heldFor("attendance", "WO-1")).toBeUndefined();
  });

  it("is idempotent for the same conflict id (a replay after a crash)", async () => {
    const { holds } = await attached();
    await holds.hold(conflictFor("tx-1", "WO-1"));
    await holds.hold(conflictFor("tx-1", "WO-1"));
    expect(holds.list()).toHaveLength(1);
  });

  it("refuses a second conflict for the same row", async () => {
    const { holds } = await attached();
    await holds.hold(conflictFor("tx-1", "WO-1"));
    await expect(holds.hold(conflictFor("tx-2", "WO-1"))).rejects.toThrow(/already has an open conflict/);
  });

  it("appends a later change for the row as a step, in order", async () => {
    const { holds } = await attached();
    await holds.hold(conflictFor("tx-1", "WO-1"));
    await holds.append("tx-1", step("tx-2", "WO-1"));
    await holds.append("tx-1", step("tx-3", "WO-1"));
    expect(holds.get("tx-1")?.steps.map((s) => s.txId)).toEqual(["tx-1", "tx-2", "tx-3"]);
  });

  it("does not append a step twice when its transaction replays", async () => {
    const { holds } = await attached();
    await holds.hold(conflictFor("tx-1", "WO-1"));
    await holds.append("tx-1", step("tx-1", "WO-1"));
    expect(holds.get("tx-1")?.steps).toHaveLength(1);
  });

  it("refuses to append to a conflict that is not open", async () => {
    const { holds } = await attached();
    await expect(holds.append("nope", step("tx-2", "WO-1"))).rejects.toThrow(/no held conflict nope/);
  });

  it("removes a conflict from the cache at once, before the store finishes, and from the store", async () => {
    const { holds, store } = await attached();
    await holds.hold(conflictFor("tx-1", "WO-1"));
    const removed = holds.remove("tx-1");
    expect(holds.heldFor("workOrders", "WO-1")).toBeUndefined();
    await removed;
    expect(await store.list()).toEqual([]);
  });

  it("persists conflicts and loads them again on attach", async () => {
    const { holds, store } = await attached();
    await holds.hold(conflictFor("tx-1", "WO-1"));
    const later = createConflictHolds();
    await later.attach(store);
    expect(later.heldFor("workOrders", "WO-1")?.id).toBe("tx-1");
  });

  it("drops the cache and closes the store on detach", async () => {
    const { holds } = await attached();
    await holds.hold(conflictFor("tx-1", "WO-1"));
    holds.detach();
    expect(holds.list()).toEqual([]);
    await expect(holds.hold(conflictFor("tx-2", "WO-2"))).rejects.toThrow(/not loaded/);
  });

  it("notifies subscribers when the conflicts change", async () => {
    const { holds } = await attached();
    let calls = 0;
    holds.conflicts.subscribe(() => {
      calls += 1;
    });
    await holds.hold(conflictFor("tx-1", "WO-1"));
    await holds.remove("tx-1");
    expect(calls).toBe(2);
  });

  it("does not hold a change against a conflict that is being resolved, so its re-queued change can be sent", async () => {
    const { holds } = await attached();
    await holds.hold(conflictFor("tx-1", "WO-1"));
    const current = holds.get("tx-1");
    if (current === undefined) throw new Error("held");
    await holds.replace({ ...current, resolving: { at: "2026-12-01T09:00:00.000Z", resolution: "mine", planned: 1 } });
    expect(holds.heldFor("workOrders", "WO-1")).toBeUndefined();
    expect(holds.get("tx-1")?.resolving?.planned).toBe(1);
  });

  it("supersedes a conflict that is being resolved when its re-queued change is refused again", async () => {
    const { holds, store } = await attached();
    await holds.hold(conflictFor("tx-1", "WO-1"));
    const current = holds.get("tx-1");
    if (current === undefined) throw new Error("held");
    await holds.replace({ ...current, resolving: { at: "2026-12-01T09:00:00.000Z", resolution: "mine", planned: 1 } });
    await holds.hold(conflictFor("tx-9", "WO-1"));
    expect(holds.list().map((c) => c.id)).toEqual(["tx-9"]);
    expect((await store.list()).map((c) => c.id)).toEqual(["tx-9"]);
  });

  it("replaces a held conflict in the cache and the store, and refuses one that is not held", async () => {
    const { holds, store } = await attached();
    await holds.hold(conflictFor("tx-1", "WO-1"));
    const current = holds.get("tx-1");
    if (current === undefined) throw new Error("held");
    await holds.replace({ ...current, reason: "locked" });
    expect((await store.list())[0]?.reason).toBe("locked");
    await expect(holds.replace(conflictFor("tx-404", "WO-9"))).rejects.toThrow(/no held conflict tx-404/);
  });
});
