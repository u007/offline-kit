import { describe, expect, it } from "vitest";
import { newChangeStamp } from "./stamp";

describe("newChangeStamp", () => {
  it("gives a fresh UUID key and an ISO device time", () => {
    const a = newChangeStamp();
    const b = newChangeStamp();
    expect(a.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.idempotencyKey).not.toBe(b.idempotencyKey);
    expect(new Date(a.deviceAt).toISOString()).toBe(a.deviceAt);
  });

  it("omits expectedUpdatedAt unless the caller passes one", () => {
    expect("expectedUpdatedAt" in newChangeStamp()).toBe(false);
    expect(newChangeStamp("2026-11-04T00:00:00.000Z").expectedUpdatedAt).toBe("2026-11-04T00:00:00.000Z");
  });
});
