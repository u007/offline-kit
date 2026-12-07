import { describe, expect, it, vi } from "vitest";
import { createAccountMemory } from "./remembered-account";
import { memoryStore } from "./memory-store";

type Account = { id: number; name: string; permissions: string[] };

/** A parser the way an app would write one: a complete current account, or null. */
const parseAccount = (raw: unknown): Account | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const a = raw as Record<string, unknown>;
  return typeof a.id === "number" && typeof a.name === "string" && Array.isArray(a.permissions) ? (a as Account) : null;
};

const account: Account = { id: 7, name: "Ahmad", permissions: ["orders:write"] };

describe("createAccountMemory", () => {
  it("remembers and recalls a parsed account", () => {
    const memory = createAccountMemory(memoryStore(), "k");
    memory.remember(account);
    expect(memory.recall(parseAccount)).toEqual(account);
  });

  it("returns null when nothing is stored", () => {
    expect(createAccountMemory(memoryStore(), "k").recall(parseAccount)).toBeNull();
  });

  it("forgets an account the app's parser rejects, such as one saved before a field existed", () => {
    const store = memoryStore();
    const memory = createAccountMemory(store, "k");
    memory.remember({ id: 7, name: "Ahmad" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(memory.recall(parseAccount)).toBeNull();
      expect(store.map.has("k")).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("forgets text that is not JSON", () => {
    const store = memoryStore();
    store.map.set("k", "{oops");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(createAccountMemory(store, "k").recall(parseAccount)).toBeNull();
      expect(store.map.has("k")).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("forget removes the stored account", () => {
    const store = memoryStore();
    const memory = createAccountMemory(store, "k");
    memory.remember(account);
    memory.forget();
    expect(memory.recall(parseAccount)).toBeNull();
  });
});
