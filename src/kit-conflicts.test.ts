import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { defineCollection, defineMutation } from "./define";
import { createOfflineKit } from "./kit";

type Row = { id: string; status: string; updatedAt: string };

const kitWithVersionedRows = () =>
  createOfflineKit({
    appId: "demo-app",
    schemaVersion: 1,
    queryClient: new QueryClient(),
    collections: {
      rows: defineCollection<Row>({ id: "rows", getKey: (r) => r.id, versionOf: (r) => r.updatedAt, load: async () => [] }),
      notes: defineCollection<Row>({ id: "notes", getKey: (r) => r.id, load: async () => [] }),
    },
    mutations: {
      "rows.write": defineMutation<"rows", Row, true>({
        collection: "rows",
        describe: () => "write",
        send: async () => ({ version: "v2" }),
      }),
      "notes.write": defineMutation<"notes", Row>({
        collection: "notes",
        describe: () => "note",
        send: async () => undefined,
      }),
    },
  });

describe("conflicts before start", () => {
  it("has no held conflicts, no conflict rows, and a zero conflict count", () => {
    const kit = kitWithVersionedRows();
    expect(kit.conflicts.snapshot()).toEqual([]);
    expect(kit.status.get().conflictCount).toBe(0);
    const rows = kit.conflicts.rowKeys();
    expect([...rows.rows]).toEqual([]);
    expect([...rows.notes]).toEqual([]);
  });

  it("refuses to resolve a conflict until the kit is running", async () => {
    const kit = kitWithVersionedRows();
    await expect(kit.conflicts.resolve("tx-1", { keep: "mine" })).rejects.toThrow(/not running/);
  });

  it("notifies a conflict subscriber through the returned unsubscribe", () => {
    const kit = kitWithVersionedRows();
    let calls = 0;
    const unsubscribe = kit.conflicts.subscribe(() => {
      calls += 1;
    });
    unsubscribe();
    expect(calls).toBe(0);
  });
});
