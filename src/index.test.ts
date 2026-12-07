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
