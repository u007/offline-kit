/* Offline encryption round-trip tests. Pure client-side crypto: no browser storage, no server. */
import { describe, expect, it, vi } from "vitest";
import { clearCryptoCache, encryptValue, decryptValue } from "./crypto";

const PASSPHRASE = "test-passphrase-do-not-use-in-production";

describe("encryptValue / decryptValue round-trip", () => {
  it("encrypts and decrypts a simple string", async () => {
    const plaintext = "hello offline world";
    const encrypted = await encryptValue(plaintext, PASSPHRASE);
    expect(encrypted).not.toBe(plaintext);
    const decrypted = await decryptValue(encrypted, PASSPHRASE);
    expect(decrypted).toBe(plaintext);
  });

  it("produces different ciphertext for the same plaintext (random salt + IV)", async () => {
    const plaintext = "same plaintext twice";
    const a = await encryptValue(plaintext, PASSPHRASE);
    const b = await encryptValue(plaintext, PASSPHRASE);
    expect(a).not.toBe(b);
    expect(await decryptValue(a, PASSPHRASE)).toBe(plaintext);
    expect(await decryptValue(b, PASSPHRASE)).toBe(plaintext);
  });

  it("fails to decrypt with the wrong passphrase", async () => {
    const encrypted = await encryptValue("secret", PASSPHRASE);
    await expect(decryptValue(encrypted, "wrong-passphrase")).rejects.toThrow();
  });

  it("fails to decrypt tampered ciphertext", async () => {
    const encrypted = await encryptValue("tamper me", PASSPHRASE);
    const tampered = encrypted.slice(0, -1) + (encrypted.charCodeAt(encrypted.length - 1) === 97 ? "b" : "a");
    await expect(decryptValue(tampered, PASSPHRASE)).rejects.toThrow();
  });

  it("handles empty string", async () => {
    const encrypted = await encryptValue("", PASSPHRASE);
    expect(await decryptValue(encrypted, PASSPHRASE)).toBe("");
  });

  it("derives the key once per passphrase and salt, and re-derives after clearCryptoCache", async () => {
    clearCryptoCache();
    const spy = vi.spyOn(crypto.subtle, "deriveKey");
    try {
      const a = await encryptValue("one", "cache-passphrase");
      const b = await encryptValue("two", "cache-passphrase");
      expect(await decryptValue(a, "cache-passphrase")).toBe("one");
      expect(await decryptValue(b, "cache-passphrase")).toBe("two");
      expect(spy).toHaveBeenCalledTimes(1);

      clearCryptoCache();
      const c = await encryptValue("three", "cache-passphrase");
      expect(await decryptValue(c, "cache-passphrase")).toBe("three");
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("handles unicode", async () => {
    const plaintext = "Northport මගේ ප්‍රතිපත්ති 🇲🇾";
    const encrypted = await encryptValue(plaintext, PASSPHRASE);
    expect(await decryptValue(encrypted, PASSPHRASE)).toBe(plaintext);
  });
});
