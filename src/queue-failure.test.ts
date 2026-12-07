import { describe, expect, it } from "vitest";
import { queueFailureOf } from "./queue-failure";

const base = { mutationName: "wo.updateStatus", rowKey: "WO-1", description: "status of WO-1" };

describe("queueFailureOf", () => {
  it("flags a quota failure, so the app can tell the user the device is full", () => {
    const quota = Object.assign(new Error("the outbox is full"), { name: "QuotaExceededError" });
    expect(queueFailureOf({ ...base, error: quota })).toEqual({
      type: "queue-failed",
      ...base,
      error: "the outbox is full",
      quota: true,
    });
  });

  it("does not flag an ordinary storage failure as a quota failure, and keeps its message", () => {
    expect(queueFailureOf({ ...base, error: new Error("could not save the outbox") })).toEqual({
      type: "queue-failed",
      ...base,
      error: "could not save the outbox",
      quota: false,
    });
  });
});
