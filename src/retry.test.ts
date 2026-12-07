import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultIsRetryable, retryDecision, TransientSendError } from "./retry";

describe("defaultIsRetryable", () => {
  it("is true for a numeric status or statusCode of 500 or more", () => {
    expect(defaultIsRetryable(Object.assign(new Error("x"), { status: 500 }))).toBe(true);
    expect(defaultIsRetryable(Object.assign(new Error("x"), { status: 503 }))).toBe(true);
    expect(defaultIsRetryable({ statusCode: 504 })).toBe(true);
  });

  it("is false below 500, for 408 and 429, for a string status, and for values with no status", () => {
    expect(defaultIsRetryable(Object.assign(new Error("x"), { status: 499 }))).toBe(false);
    expect(defaultIsRetryable(Object.assign(new Error("x"), { status: 408 }))).toBe(false);
    expect(defaultIsRetryable(Object.assign(new Error("x"), { status: 429 }))).toBe(false);
    expect(defaultIsRetryable(Object.assign(new Error("x"), { status: "503" }))).toBe(false);
    expect(defaultIsRetryable(new Error("Internal error"))).toBe(false);
    expect(defaultIsRetryable("503")).toBe(false);
    expect(defaultIsRetryable(null)).toBe(false);
  });
});

describe("retryDecision (the library's shouldRetry hook)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("retries a transient failure even when its message contains a status the library would refuse", () => {
    expect(retryDecision(new TransientSendError("503 Service Unavailable, request 4031"))).toBe(true);
  });

  it("retries a network failure in the browser", () => {
    vi.stubGlobal("window", {});
    expect(retryDecision(new TypeError("Failed to fetch"))).toBe(true);
  });

  it("leaves every other error to the library's default policy", () => {
    vi.stubGlobal("window", {});
    expect(retryDecision(new Error("code 403 request denied"))).toBeUndefined();
    expect(retryDecision(new TypeError("Cannot read properties of undefined"))).toBeUndefined();
  });
});

describe("TransientSendError", () => {
  it("keeps the message and names itself", () => {
    const err = new TransientSendError("Gateway Timeout");
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("Gateway Timeout");
    expect(err.name).toBe("TransientSendError");
  });
});
