import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isNetworkFailure, loadOrOffline } from "./network";

describe("isNetworkFailure", () => {
  it("is false on the server, where there is no window", () => {
    expect(isNetworkFailure(new TypeError("Failed to fetch"))).toBe(false);
  });

  describe("in a browser", () => {
    beforeEach(() => {
      vi.stubGlobal("window", {});
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("recognises the failed-request message of each browser family", () => {
      expect(isNetworkFailure(new TypeError("Failed to fetch"))).toBe(true);
      expect(isNetworkFailure(new TypeError("NetworkError when attempting to fetch resource."))).toBe(true);
      expect(isNetworkFailure(new TypeError("Load failed"))).toBe(true);
    });

    it("does not treat a server refusal, a plain error or a bug's TypeError as a network failure", () => {
      expect(isNetworkFailure(new Error("Failed to fetch"))).toBe(false);
      expect(isNetworkFailure(new TypeError("Cannot read properties of undefined"))).toBe(false);
      expect(isNetworkFailure("Failed to fetch")).toBe(false);
    });
  });
});

describe("loadOrOffline", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns the data when the call answers", async () => {
    await expect(loadOrOffline("orders", async () => 3)).resolves.toEqual({ offline: false, data: 3 });
  });

  it("returns an offline marker for a network failure, and logs what it was loading", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await loadOrOffline("orders", async () => {
        throw new TypeError("Failed to fetch");
      });
      expect(result).toEqual({ offline: true, data: null });
      expect(warn).toHaveBeenCalledWith("orders: server unreachable, showing saved data", { error: "Failed to fetch" });
    } finally {
      warn.mockRestore();
    }
  });

  it("rethrows every other error", async () => {
    await expect(
      loadOrOffline("orders", async () => {
        throw new Error("Not signed in.");
      }),
    ).rejects.toThrow("Not signed in.");
  });
});
