import { describe, expect, it, vi } from "vitest";
import { createLoadTimes } from "./collection-times";
import { memoryStore } from "./memory-store";

describe("createLoadTimes", () => {
  it("records the time each collection was loaded, and keeps the others", () => {
    const storage = memoryStore();
    const times = createLoadTimes(storage, "app.loadedAt");
    expect(times.read()).toEqual({});
    times.mark("workOrders", "2026-12-01T08:00:00.000Z");
    times.mark("attendance", "2026-12-01T08:05:00.000Z");
    times.mark("workOrders", "2026-12-01T09:00:00.000Z");
    expect(times.read()).toEqual({ workOrders: "2026-12-01T09:00:00.000Z", attendance: "2026-12-01T08:05:00.000Z" });
  });

  it("survives a new reader of the same storage: the times persist", () => {
    const storage = memoryStore();
    createLoadTimes(storage, "k").mark("rows", "2026-12-01T08:00:00.000Z");
    expect(createLoadTimes(storage, "k").read()).toEqual({ rows: "2026-12-01T08:00:00.000Z" });
  });

  it("clears every time", () => {
    const storage = memoryStore();
    const times = createLoadTimes(storage, "k");
    times.mark("rows", "2026-12-01T08:00:00.000Z");
    times.clear();
    expect(times.read()).toEqual({});
  });

  it("ignores a stored value that is not an object of times, and logs it", () => {
    const storage = memoryStore();
    storage.map.set("k", JSON.stringify(["x"]));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(createLoadTimes(storage, "k").read()).toEqual({});
      expect(warn).toHaveBeenCalledWith("collection load times have an unexpected shape; ignoring them", { key: "k" });
    } finally {
      warn.mockRestore();
    }
  });
});
