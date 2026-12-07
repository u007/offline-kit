import { describe, expect, it } from "vitest";
import { ConflictError, assertExpectedVersion, defaultIsConflict } from "./conflict";
import { conflictFromPayload } from "./conflict-payload";

describe("ConflictError payload", () => {
  it("round-trips through JSON with its fields", () => {
    const err = new ConflictError({ reason: "changed", serverRow: { id: "WO-1", status: "Closed" }, serverVersion: "2026-12-01T10:00:00.000Z" });
    const json: unknown = JSON.parse(JSON.stringify(err.toConflictPayload()));
    expect(conflictFromPayload(json)).toEqual({
      reason: "changed",
      serverRow: { id: "WO-1", status: "Closed" },
      serverVersion: "2026-12-01T10:00:00.000Z",
    });
  });

  it("leaves unset fields out of the payload", () => {
    const payload = new ConflictError({ reason: "deleted" }).toConflictPayload();
    expect(Object.keys(payload).sort()).toEqual(["code", "message", "reason"]);
    expect(payload.code).toBe("OFFLINE_CONFLICT");
  });

  it("carries the lock holder for a locked row", () => {
    const err = new ConflictError({ reason: "locked", lockedBy: "Aisha", serverVersion: 7 });
    expect(err.message).toBe("the row is locked by Aisha");
    expect(conflictFromPayload(err.toConflictPayload())).toEqual({ reason: "locked", lockedBy: "Aisha", serverVersion: 7 });
  });

  it("returns null for a value that is not a conflict payload", () => {
    expect(conflictFromPayload({ message: "already scanned" })).toBeNull();
    expect(conflictFromPayload("OFFLINE_CONFLICT")).toBeNull();
  });

  it("throws for a payload that has the code but a malformed body", () => {
    expect(() => conflictFromPayload({ code: "OFFLINE_CONFLICT", reason: "exploded" })).toThrow(/unknown reason/);
    expect(() => conflictFromPayload({ code: "OFFLINE_CONFLICT", reason: "changed", serverVersion: true })).toThrow(/serverVersion/);
  });
});

describe("assertExpectedVersion", () => {
  it("passes when no version is expected (an insert, or an unversioned collection)", () => {
    expect(() => assertExpectedVersion("v1", undefined, { id: "a" })).not.toThrow();
  });

  it("passes when the versions match", () => {
    expect(() => assertExpectedVersion("v1", "v1", { id: "a" })).not.toThrow();
    expect(() => assertExpectedVersion(4, 4, { id: "a" })).not.toThrow();
  });

  it("throws a changed conflict with the server's row and version when they differ", () => {
    const row = { id: "a", updatedAt: "v2" };
    try {
      assertExpectedVersion("v2", "v1", row);
      expect.unreachable("a differing version must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictError);
      expect(conflictFromPayload((err as ConflictError).toConflictPayload())).toEqual({ reason: "changed", serverRow: row, serverVersion: "v2" });
    }
  });

  it("throws a deleted conflict when the row is gone", () => {
    expect(() => assertExpectedVersion(undefined, "v1", undefined)).toThrow(ConflictError);
  });
});

describe("defaultIsConflict", () => {
  it("recognises a ConflictError", () => {
    expect(defaultIsConflict(new ConflictError({ reason: "changed", serverVersion: "v3" }))).toEqual({ reason: "changed", serverVersion: "v3" });
  });

  it("recognises an object that carries the payload's code at the top level", () => {
    expect(defaultIsConflict({ code: "OFFLINE_CONFLICT", reason: "locked", lockedBy: "Ravi" })).toEqual({ reason: "locked", lockedBy: "Ravi" });
  });

  it("returns null for any other error, which is then a refusal", () => {
    expect(defaultIsConflict(new Error("Work order is closed."))).toBeNull();
    expect(defaultIsConflict(null)).toBeNull();
  });
});
