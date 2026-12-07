import { describe, expect, it } from "vitest";
import { createDiscardedList } from "./discarded-list";
import { memoryConflictDatabase } from "./conflict-store";
import type { DiscardedChange } from "./outbox-model";

const entry = (id: string): DiscardedChange => ({
  id,
  description: `change ${id}`,
  reason: "refused",
  discardedAt: "2026-11-04T00:00:00.000Z",
  mutationName: "wo.setStatus",
  collection: "workOrders",
  rowKey: "WO-1",
  type: "update",
  changes: { status: "Closed" },
  modified: { woNo: "WO-1", status: "Closed" },
});

async function attached(limit: number) {
  const database = memoryConflictDatabase();
  const list = createDiscardedList(limit);
  await list.attach(database.discarded);
  return { list, database };
}

describe("createDiscardedList", () => {
  it("records newest first and keeps only the limit, removing the evicted entries from the store", async () => {
    const { list, database } = await attached(2);
    await list.record([entry("1")]);
    await list.record([entry("2")]);
    await list.record([entry("3")]);
    expect(list.read().map((d) => d.id)).toEqual(["3", "2"]);
    expect((await database.discarded.list()).map((d) => d.id).sort()).toEqual(["2", "3"]);
  });

  it("keeps a whole batch larger than the limit: a discard must not drop a change the user needs to see", async () => {
    const { list } = await attached(2);
    await list.record([entry("a"), entry("b"), entry("c")]);
    expect(list.read().map((d) => d.id)).toEqual(["a", "b", "c"]);
  });

  it("keeps the values of each entry, so the app can offer to copy them", async () => {
    const { list } = await attached(5);
    await list.record([entry("1")]);
    expect(list.read()[0]).toEqual(expect.objectContaining({ changes: { status: "Closed" }, modified: { woNo: "WO-1", status: "Closed" } }));
  });

  it("reads an empty list before attach, and refuses to record before attach", async () => {
    const list = createDiscardedList(5);
    expect(list.read()).toEqual([]);
    await expect(list.record([entry("1")])).rejects.toThrow(/not loaded/);
  });

  it("loads the stored entries on attach", async () => {
    const { database } = await attached(5);
    await database.discarded.put([entry("old")]);
    const later = createDiscardedList(5);
    await later.attach(database.discarded);
    expect(later.read().map((d) => d.id)).toEqual(["old"]);
  });

  it("clears the cache and the store", async () => {
    const { list, database } = await attached(5);
    await list.record([entry("1")]);
    await list.clear();
    expect(list.read()).toEqual([]);
    expect(await database.discarded.list()).toEqual([]);
  });

  it("notifies subscribers when entries are recorded", async () => {
    const { list } = await attached(5);
    let calls = 0;
    list.entries.subscribe(() => {
      calls += 1;
    });
    await list.record([entry("1")]);
    expect(calls).toBe(1);
  });
});
