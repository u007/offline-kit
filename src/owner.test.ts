import { describe, expect, it } from "vitest";
import { createOwnerRecord, decideOwner, validateOwnerId } from "./owner";
import { memoryStore } from "./memory-store";

describe("decideOwner", () => {
  it("replays for the same owner, with or without waiting changes", () => {
    expect(decideOwner({ recorded: "u1", requested: "u1", waiting: 3, conflicts: 1 })).toEqual({
      kind: "proceed",
      setOwner: false,
      clearReadCopy: false,
    });
    expect(decideOwner({ recorded: "u1", requested: "u1", waiting: 0, conflicts: 0 })).toEqual({
      kind: "proceed",
      setOwner: false,
      clearReadCopy: false,
    });
  });

  it("holds for a different owner while changes are waiting", () => {
    expect(decideOwner({ recorded: "u1", requested: "u2", waiting: 2, conflicts: 0 })).toEqual({ kind: "mismatch", waiting: 2, conflicts: 0 });
  });

  it("holds for a different owner while a conflict is held", () => {
    expect(decideOwner({ recorded: "u1", requested: "u2", waiting: 0, conflicts: 1 })).toEqual({ kind: "mismatch", waiting: 0, conflicts: 1 });
  });

  it("treats waiting data with no recorded owner (an upgrade from 0.2) as a mismatch, never a guess", () => {
    expect(decideOwner({ recorded: null, requested: "u1", waiting: 1, conflicts: 0 })).toEqual({ kind: "mismatch", waiting: 1, conflicts: 0 });
  });

  it("takes over an empty device: records the owner and clears any read copy that is not theirs", () => {
    expect(decideOwner({ recorded: "u1", requested: "u2", waiting: 0, conflicts: 0 })).toEqual({
      kind: "proceed",
      setOwner: true,
      clearReadCopy: true,
    });
    expect(decideOwner({ recorded: null, requested: "u1", waiting: 0, conflicts: 0 })).toEqual({
      kind: "proceed",
      setOwner: true,
      clearReadCopy: true,
    });
  });
});

describe("createOwnerRecord", () => {
  it("stores, reads and clears the owner under its key", () => {
    const storage = memoryStore();
    const record = createOwnerRecord(storage, "app.owner");
    expect(record.get()).toBeNull();
    record.set("u1");
    expect(storage.map.get("app.owner")).toBe("u1");
    expect(record.get()).toBe("u1");
    record.clear();
    expect(record.get()).toBeNull();
  });

  it("throws when the storage fails, rather than reporting no owner", () => {
    const broken = { getItem: () => {
      throw new Error("blocked");
    }, setItem: () => undefined, removeItem: () => undefined };
    expect(() => createOwnerRecord(broken, "k").get()).toThrow(/blocked/);
  });
});

describe("validateOwnerId", () => {
  it("refuses an empty or blank owner", () => {
    expect(() => validateOwnerId("")).toThrow(/ownerId/);
    expect(() => validateOwnerId("   ")).toThrow(/ownerId/);
    expect(() => validateOwnerId("user-7")).not.toThrow();
  });
});
