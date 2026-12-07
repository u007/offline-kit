import { describe, expect, it, vi, afterEach } from "vitest";
import { createRowVersions } from "./row-versions";
import { memoryStore } from "./memory-store";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("row versions", () => {
  it("records a version from a send and reads it back", () => {
    const versions = createRowVersions(memoryStore(), "k");
    versions.set("workOrders", "WO-1", "v1");
    expect(versions.get("workOrders", "WO-1")).toBe("v1");
    expect(versions.get("workOrders", "WO-2")).toBeUndefined();
  });

  it("keys by collection as well as row key", () => {
    const versions = createRowVersions(memoryStore(), "k");
    versions.set("workOrders", "1", "a");
    versions.set("attendance", "1", "b");
    expect(versions.get("workOrders", "1")).toBe("a");
    expect(versions.get("attendance", "1")).toBe("b");
  });

  it("is kept on the device and read again by a new instance", () => {
    const storage = memoryStore();
    createRowVersions(storage, "k").set("workOrders", "WO-1", 7);
    expect(createRowVersions(storage, "k").get("workOrders", "WO-1")).toBe(7);
  });

  it("absorbs a refresh, and keeps a version a send set after the refresh started", () => {
    const versions = createRowVersions(memoryStore(), "k");
    versions.set("workOrders", "WO-1", "v1");
    const mark = versions.mark();
    versions.set("workOrders", "WO-1", "v2"); // a send finished while the refresh was in flight
    versions.absorb("workOrders", [{ rowKey: "WO-1", version: "v1" }, { rowKey: "WO-2", version: "v9" }], mark);
    expect(versions.get("workOrders", "WO-1")).toBe("v2");
    expect(versions.get("workOrders", "WO-2")).toBe("v9");
  });

  it("absorbs a row the server returned when no send touched it since the refresh started", () => {
    const versions = createRowVersions(memoryStore(), "k");
    versions.set("workOrders", "WO-1", "v1");
    const mark = versions.mark();
    versions.absorb("workOrders", [{ rowKey: "WO-1", version: "v5" }], mark);
    expect(versions.get("workOrders", "WO-1")).toBe("v5");
  });

  it("forgets a row on remove, and wipes everything and the stored copy on clear", () => {
    const storage = memoryStore();
    const versions = createRowVersions(storage, "k");
    versions.set("workOrders", "WO-1", "v1");
    versions.set("workOrders", "WO-2", "v1");
    versions.remove("workOrders", "WO-1");
    expect(versions.get("workOrders", "WO-1")).toBeUndefined();
    versions.clear();
    expect(versions.get("workOrders", "WO-2")).toBeUndefined();
    expect(storage.map.has("k")).toBe(false);
  });

  it("drops a stored entry with the wrong shape and keeps the valid ones", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = memoryStore();
    storage.setItem(
      "k",
      JSON.stringify([
        { collection: "workOrders", rowKey: "WO-1", version: "v1", seq: 1 },
        { collection: "workOrders", rowKey: "WO-2", version: true, seq: 2 },
      ]),
    );
    const versions = createRowVersions(storage, "k");
    expect(versions.get("workOrders", "WO-1")).toBe("v1");
    expect(versions.get("workOrders", "WO-2")).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it("does not read storage until it is first used", () => {
    const storage = memoryStore();
    const getItem = vi.spyOn(storage, "getItem");
    const versions = createRowVersions(storage, "k");
    expect(getItem).not.toHaveBeenCalled();
    versions.get("workOrders", "WO-1");
    expect(getItem).toHaveBeenCalledTimes(1);
  });
});
