import { describe, expect, it, vi } from "vitest";
import { initialStatus, patchStatus } from "./status";
import { createStore } from "./store";

describe("createStore", () => {
  it("notifies subscribers when the value changes, and only then", () => {
    const store = createStore({ n: 1 });
    const listener = vi.fn();
    store.subscribe(listener);
    store.set({ n: 1 });
    expect(listener).toHaveBeenCalledTimes(1);
    const same = store.get();
    store.set(same);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("stops notifying after unsubscribe", () => {
    const store = createStore(0);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.set(1);
    unsubscribe();
    store.set(2);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get()).toBe(2);
  });
});

describe("patchStatus", () => {
  it("starts with the server assumed reachable, nothing pending, and no collection loaded", () => {
    expect(initialStatus(["rows"])).toEqual({
      serverReachable: true,
      pendingCount: 0,
      lastSyncAt: null,
      started: false,
      conflictCount: 0,
      paused: null,
      accountRefused: null,
      ownerMismatch: null,
      collections: { rows: { lastLoadedAt: null } },
    });
  });

  it("merges a patch and notifies once", () => {
    const store = createStore(initialStatus([]));
    const listener = vi.fn();
    store.subscribe(listener);
    patchStatus(store, { pendingCount: 2, serverReachable: false });
    expect(store.get()).toEqual({ ...initialStatus([]), pendingCount: 2, serverReachable: false });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("does not notify when every patched field already has that value", () => {
    const store = createStore(initialStatus([]));
    const listener = vi.fn();
    store.subscribe(listener);
    const before = store.get();
    patchStatus(store, { pendingCount: 0, started: false });
    expect(listener).not.toHaveBeenCalled();
    expect(store.get()).toBe(before);
  });
});
