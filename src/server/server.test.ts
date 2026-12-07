import { describe, expect, it, vi } from "vitest";
import { applyIdempotent, InMemoryIdempotencyStore, validateDeviceAt, type IdempotencyStore, type JsonValue } from "./index";

describe("applyIdempotent", () => {
  it("runs the change the first time and keeps its result for a replay", async () => {
    const store = new InMemoryIdempotencyStore();
    const first = await applyIdempotent(store, { scope: "org-1", key: "k1", action: "wo.updateStatus" }, async () => ({
      woNo: "WO-1",
      status: "In Progress",
    }));
    expect(first).toEqual({ outcome: "applied", result: { woNo: "WO-1", status: "In Progress" } });
    expect(await store.find("org-1", "k1")).toEqual({ action: "wo.updateStatus", result: { woNo: "WO-1", status: "In Progress" } });
  });

  it("returns the stored result for a repeat of the key and runs nothing", async () => {
    const store = new InMemoryIdempotencyStore();
    await applyIdempotent(store, { scope: "org-1", key: "k1", action: "wo.updateStatus" }, async () => ({ ok: true }));
    const run = vi.fn(async () => ({ ok: false }));
    const replay = await applyIdempotent(store, { scope: "org-1", key: "k1", action: "wo.updateStatus" }, run);
    expect(replay).toEqual({ outcome: "replayed", result: { ok: true } });
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a key that was used for a different action", async () => {
    const store = new InMemoryIdempotencyStore();
    await applyIdempotent(store, { scope: "org-1", key: "k1", action: "wo.qrIn" }, async () => ({ ok: true }));
    await expect(
      applyIdempotent(store, { scope: "org-1", key: "k1", action: "wo.qrOut" }, async () => ({ ok: true })),
    ).rejects.toThrow(/already used for wo.qrIn, not wo.qrOut/);
  });

  it("keeps keys apart per scope", async () => {
    const store = new InMemoryIdempotencyStore();
    await applyIdempotent(store, { scope: "org-1", key: "k1", action: "a" }, async () => ({ n: 1 }));
    const other = await applyIdempotent(store, { scope: "org-2", key: "k1", action: "a" }, async () => ({ n: 2 }));
    expect(other).toEqual({ outcome: "applied", result: { n: 2 } });
  });

  it("leaves no key when the change throws inside the transaction, so a retry runs it again", async () => {
    const store = new InMemoryIdempotencyStore();
    await expect(
      store.transaction(() =>
        applyIdempotent(store, { scope: "org-1", key: "k1", action: "a" }, async () => {
          throw new Error("the work order is closed");
        }),
      ),
    ).rejects.toThrow("the work order is closed");
    expect(await store.find("org-1", "k1")).toBeNull();
    const retry = await store.transaction(() => applyIdempotent(store, { scope: "org-1", key: "k1", action: "a" }, async () => ({ ok: 1 })));
    expect(retry.outcome).toBe("applied");
  });

  it("replays the result a concurrent request committed when its own reserve loses the race", async () => {
    // The first find sees nothing; by the time reserve returns false, the other request has completed the key.
    const committed: { action: string; result: JsonValue } = { action: "wo.updateStatus", result: { ok: "from the other request" } };
    let finds = 0;
    const store: IdempotencyStore = {
      find: async () => (finds++ === 0 ? null : committed),
      reserve: async () => false,
      complete: async () => {
        throw new Error("a losing request must not complete the key");
      },
    };
    const run = vi.fn(async () => ({ ok: "this request" }));
    const outcome = await applyIdempotent(store, { scope: "org-1", key: "k1", action: "wo.updateStatus" }, run);
    expect(outcome).toEqual({ outcome: "replayed", result: { ok: "from the other request" } });
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses to pretend a losing reserve has a result when none is committed", async () => {
    const store: IdempotencyStore = {
      find: async () => null,
      reserve: async () => false,
      complete: async () => undefined,
    };
    await expect(applyIdempotent(store, { scope: "org-1", key: "k1", action: "a" }, async () => ({}))).rejects.toThrow(
      /reserved but has no result/,
    );
  });
});

describe("validateDeviceAt", () => {
  const now = new Date("2026-11-04T12:00:00.000Z");
  const bounds = { maxAgeMs: 7 * 24 * 60 * 60 * 1000, maxAheadMs: 5 * 60 * 1000 };

  it("accepts a device time inside the bounds", () => {
    expect(() => validateDeviceAt("2026-11-04T11:59:00.000Z", now, bounds)).not.toThrow();
    expect(() => validateDeviceAt("2026-11-04T12:03:00.000Z", now, bounds)).not.toThrow();
  });

  it("rejects a device time that is not a timestamp", () => {
    expect(() => validateDeviceAt("yesterday", now, bounds)).toThrow(/not a valid timestamp/);
  });

  it("rejects a device time older than the maximum age", () => {
    expect(() => validateDeviceAt("2026-10-20T12:00:00.000Z", now, bounds)).toThrow(/older than/);
  });

  it("rejects a device time further ahead of the server than allowed", () => {
    expect(() => validateDeviceAt("2026-11-04T12:10:00.000Z", now, bounds)).toThrow(/ahead of the server/);
  });
});
