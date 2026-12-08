import { describe, expect, it } from "vitest";
import * as core from "./index";
import * as server from "./server/index";

describe("the conflict payload reader", () => {
  it("is importable from the core entry, and is the same function the server entry exports", () => {
    expect(core.conflictFromPayload).toBe(server.conflictFromPayload);
    expect(core.CONFLICT_CODE).toBe("OFFLINE_CONFLICT");
    expect(core.CONFLICT_CODE).toBe(server.CONFLICT_CODE);
  });

  it("reads a payload in the browser without any server import", () => {
    const payload = { code: core.CONFLICT_CODE, reason: "changed", serverVersion: 3, message: "row changed" };
    expect(core.conflictFromPayload(payload)).toEqual({ reason: "changed", serverVersion: 3 });
    expect(core.conflictFromPayload({ message: "already scanned" })).toBeNull();
  });
});

describe("the storage and clear entry points", () => {
  it("exports isQuotaError, which recognises a full device and nothing else", () => {
    expect(core.isQuotaError(new DOMException("full", "QuotaExceededError"))).toBe(true);
    expect(core.isQuotaError({ name: "NS_ERROR_DOM_QUOTA_REACHED" })).toBe(true);
    expect(core.isQuotaError({ code: 22 })).toBe(true);
    expect(core.isQuotaError(new Error("network down"))).toBe(false);
    expect(core.isQuotaError(null)).toBe(false);
  });

  it("exports clearOfflineData as a function that needs no kit", () => {
    expect(typeof core.clearOfflineData).toBe("function");
  });
});
