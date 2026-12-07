/* Stored-value classification for the offline outbox. Pure functions only: no IndexedDB, so no browser storage. */
import { describe, expect, it } from "vitest";
import { encryptValue } from "./crypto";
import { OutboxStorage, classifyStoredValue } from "./outbox-storage";

describe("classifyStoredValue", () => {
  it("treats an outbox JSON row as plaintext", () => {
    expect(classifyStoredValue(JSON.stringify({ id: "tx-1", mutationName: "qr.in" }))).toBe("plaintext");
  });

  it("treats an empty string as plaintext", () => {
    expect(classifyStoredValue("")).toBe("plaintext");
  });

  it("treats short base64 text as plaintext", () => {
    expect(classifyStoredValue("aGVsbG8=")).toBe("plaintext");
  });

  it("recognises a legacy crypto.ts envelope", async () => {
    const legacy = await encryptValue("legacy row", "test-passphrase-do-not-use-in-production");
    expect(classifyStoredValue(legacy)).toBe("legacy");
  });

  it("recognises the v2 envelope by its prefix", () => {
    expect(classifyStoredValue("v2:AAAA")).toBe("v2");
  });
});

describe("awaitStored", () => {
  it("rejects a waiter when the write fails, so a change that cannot be saved is reported", async () => {
    // Node has no IndexedDB: the write fails before it reaches the store, which is the failure path the kit must report.
    const storage = new OutboxStorage("test-outbox");
    const waiting = storage.awaitStored("tx:1");
    await expect(storage.set("tx:1", "{}")).rejects.toThrow();
    await expect(waiting).rejects.toThrow();
  });

  it("hands a failure to a caller that asks after the write, once", async () => {
    const storage = new OutboxStorage("test-outbox");
    await expect(storage.set("tx:2", "{}")).rejects.toThrow();
    await expect(storage.awaitStored("tx:2")).rejects.toThrow();
    // The outcome is used once: a second wait for the same key has nothing recorded and waits for a new write.
    let settled = false;
    void storage.awaitStored("tx:2").then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
  });
});
