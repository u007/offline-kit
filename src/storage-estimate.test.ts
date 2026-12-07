import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateStorage, requestPersistentStorage } from "./storage-estimate";

describe("storage estimate", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads usage, quota and persistence from navigator.storage", async () => {
    vi.stubGlobal("navigator", {
      storage: {
        estimate: async () => ({ usage: 1024, quota: 4096 }),
        persisted: async () => true,
        persist: async () => true,
      },
    });
    expect(await estimateStorage()).toEqual({ usage: 1024, quota: 4096, persisted: true });
    expect(await requestPersistentStorage()).toBe(true);
  });

  it("reports null for a figure the browser does not give", async () => {
    vi.stubGlobal("navigator", { storage: { estimate: async () => ({}), persisted: async () => false, persist: async () => false } });
    expect(await estimateStorage()).toEqual({ usage: null, quota: null, persisted: false });
  });

  it("fails clearly where there is no StorageManager", async () => {
    vi.stubGlobal("navigator", {});
    await expect(estimateStorage()).rejects.toThrow(/StorageManager/);
    expect(() => requestPersistentStorage()).toThrow(/StorageManager/);
  });
});
