import { describe, expect, it } from "vitest";
import {
  pendingRowKeys,
  prependDiscarded,
  sortOutbox,
  type DiscardedChange,
  type PendingChange,
} from "./outbox-model";

describe("sortOutbox", () => {
  it("replays oldest first and breaks ties by id", () => {
    const items = [
      { id: "c", createdAt: "2026-11-04T01:00:00.000Z" },
      { id: "b", createdAt: "2026-11-04T00:00:00.000Z" },
      { id: "a", createdAt: "2026-11-04T01:00:00.000Z" },
    ];
    expect(sortOutbox(items).map((i) => i.id)).toEqual(["b", "a", "c"]);
  });

  it("does not reorder the input", () => {
    const items = [
      { id: "x", createdAt: "2026-11-04T02:00:00.000Z" },
      { id: "y", createdAt: "2026-11-04T01:00:00.000Z" },
    ];
    sortOutbox(items);
    expect(items.map((i) => i.id)).toEqual(["x", "y"]);
  });

  it("gives the same order whatever order the input arrives in", () => {
    const a = { id: "a", createdAt: "2026-11-04T00:00:00.000Z" };
    const b = { id: "b", createdAt: "2026-11-04T00:00:00.000Z" };
    const c = { id: "c", createdAt: "2026-11-03T23:00:00.000Z" };
    const forward = sortOutbox([a, b, c]).map((i) => i.id);
    const reverse = sortOutbox([c, b, a]).map((i) => i.id);
    expect(forward).toEqual(["c", "a", "b"]);
    expect(reverse).toEqual(forward);
  });
});

describe("prependDiscarded", () => {
  const entry: DiscardedChange = {
    id: "t1",
    ownerId: "owner-1",
    description: "QR IN on WO-1",
    reason: "already scanned",
    discardedAt: "2026-11-04T01:00:00.000Z",
    mutationName: null,
    collection: null,
    rowKey: null,
    type: null,
    changes: null,
    modified: null,
  };

  it("keeps the newest entries up to the limit and returns the evicted ones", () => {
    const older: DiscardedChange = { ...entry, id: "old" };
    const newer: DiscardedChange = { ...entry, id: "new" };
    expect(prependDiscarded([older], [newer], 1)).toEqual({ kept: [newer], evicted: [older] });
    expect(prependDiscarded([older], [newer], 5)).toEqual({ kept: [newer, older], evicted: [] });
  });

  it("keeps a batch larger than the limit whole", () => {
    const batch = [entry, { ...entry, id: "t2" }, { ...entry, id: "t3" }];
    expect(prependDiscarded([], batch, 1).kept.map((d) => d.id)).toEqual(["t1", "t2", "t3"]);
  });

  it("counts the limit per owner, and leaves the entries of other owners and of no owner alone", () => {
    const own = (id: string, ownerId: string | null): DiscardedChange => ({ ...entry, id, ownerId });
    const legacy: DiscardedChange = { ...entry, id: "legacy", ownerId: undefined as unknown as null };
    const list = [own("a-old", "owner-a"), own("b-old", "owner-b"), legacy];
    const result = prependDiscarded(list, [own("a-new", "owner-a")], 1);
    expect(result.kept.map((d) => d.id)).toEqual(["a-new", "b-old", "legacy"]);
    expect(result.evicted.map((d) => d.id)).toEqual(["a-old"]);
  });

  it("keeps a batch larger than the limit whole for its own owner", () => {
    const own = (id: string): DiscardedChange => ({ ...entry, id, ownerId: "owner-a" });
    const other = { ...entry, id: "b-1", ownerId: "owner-b" };
    const result = prependDiscarded([other], [own("a-1"), own("a-2"), own("a-3")], 1);
    expect(result.kept.map((d) => d.id)).toEqual(["a-1", "a-2", "a-3", "b-1"]);
    expect(result.evicted).toEqual([]);
  });
});

describe("pendingRowKeys", () => {
  const change = (over: Partial<PendingChange>): PendingChange => ({
    id: "t",
    mutationFnName: "wo.qrIn",
    description: "",
    collection: "workOrders",
    rowKey: "WO-1",
    deviceAt: "2026-11-04T00:00:00.000Z",
    createdAt: "2026-11-04T00:00:00.000Z",
    state: "queued",
    lastError: null,
    ...over,
  });

  it("marks each queued row in its own collection", () => {
    const keys = pendingRowKeys(
      [
        change({ id: "1", rowKey: "WO-1" }),
        change({ id: "2", rowKey: "WO-1", mutationFnName: "wo.updateStatus" }),
        change({ id: "3", rowKey: "att-9", collection: "attendance", mutationFnName: "attendance.record" }),
      ],
      ["workOrders", "attendance"],
    );
    expect([...keys.workOrders]).toEqual(["WO-1"]);
    expect([...keys.attendance]).toEqual(["att-9"]);
  });

  it("returns an empty set for every collection when nothing is queued", () => {
    const keys = pendingRowKeys([], ["workOrders", "attendance"]);
    expect(keys.workOrders.size).toBe(0);
    expect(keys.attendance.size).toBe(0);
  });

  it("throws on a change for a collection the registry does not know", () => {
    expect(() => pendingRowKeys([change({ id: "x", collection: "requests" })], ["workOrders"])).toThrow(
      /unknown collection requests/,
    );
  });
});
