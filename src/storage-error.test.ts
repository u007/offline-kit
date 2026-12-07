import { describe, expect, it } from "vitest";
import { isQuotaError } from "./storage-error";

describe("isQuotaError", () => {
  it("recognises the quota failures of IndexedDB, Firefox and the legacy code", () => {
    expect(isQuotaError({ name: "QuotaExceededError" })).toBe(true);
    expect(isQuotaError({ name: "NS_ERROR_DOM_QUOTA_REACHED" })).toBe(true);
    expect(isQuotaError({ code: 22 })).toBe(true);
    expect(isQuotaError({ code: 1014 })).toBe(true);
  });

  it("does not treat other storage failures as a quota failure", () => {
    expect(isQuotaError(new Error("boom"))).toBe(false);
    expect(isQuotaError({ name: "AbortError" })).toBe(false);
    expect(isQuotaError("QuotaExceededError")).toBe(false);
    expect(isQuotaError(null)).toBe(false);
  });
});
