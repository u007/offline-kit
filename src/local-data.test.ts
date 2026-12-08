import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearOfflineData } from "./local-data";
import { defineCollection, defineMutation } from "./define";
import { createOfflineKit } from "./kit";
import { memoryStore } from "./memory-store";

const baseConfig = () => ({
  appId: "demo-app",
  schemaVersion: 1,
  queryClient: new QueryClient(),
  collections: { rows: defineCollection<{ id: string }>({ id: "rows", getKey: (r) => r.id, load: async () => [] }) },
  mutations: {
    "rows.touch": defineMutation<"rows", { id: string }>({ collection: "rows", describe: () => "touch", send: async () => undefined }),
  },
});

/** Node has no IndexedDB, OPFS or Cache Storage, so each of those removals fails on its own; the local-storage keys are removed. */
const KIT_KEYS = ["demo-app.rowVersions", "demo-app.lastAccount", "demo-app.loadedAt", "demo-app.owner", "demo-app.discardedChanges"];

async function failureOf(run: () => Promise<void>): Promise<string | null> {
  return run().then(
    () => null,
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );
}

/** The store names a failure message lists, in order. */
function storesIn(message: string | null): string[] {
  if (message === null) return [];
  const body = message.slice(message.indexOf(": ") + 2);
  return body.split("; ").map((part) => part.slice(0, part.indexOf(" (")));
}

describe("clearOfflineData", () => {
  let local: ReturnType<typeof memoryStore>;

  beforeEach(() => {
    local = memoryStore();
    vi.stubGlobal("window", { localStorage: local });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("removes the kit's local-storage keys for the app, with no kit running", async () => {
    for (const key of KIT_KEYS) local.setItem(key, "x");
    local.setItem("other-app.owner", "keep");
    await clearOfflineData("demo-app").catch(() => undefined);
    for (const key of KIT_KEYS) expect(local.getItem(key)).toBeNull();
    expect(local.getItem("other-app.owner")).toBe("keep");
  });

  it("names each store it could not clear, and runs the rest", async () => {
    const message = await failureOf(() => clearOfflineData("demo-app"));
    expect(message).toMatch(/^local data not cleared: /);
    expect(message).toContain("outbox (");
    expect(message).toContain("offline database file (");
    expect(message).toContain("held and discarded changes (");
  });

  it("removes the same stores as the kit's clearLocalData, in the same order", async () => {
    const standalone = storesIn(await failureOf(() => clearOfflineData("demo-app")));
    const kit = createOfflineKit(baseConfig());
    const fromKit = storesIn(await failureOf(() => kit.clearLocalData()));
    // The kit also disconnects its own database handle and tells the other tabs; neither is a store that can fail here.
    expect(fromKit).toEqual(standalone);
    // Only the browser-only stores fail in Node; the local-storage keys above are removed and so are not listed.
    expect(standalone).toEqual(["outbox", "offline database file", "page cache", "held and discarded changes"]);
  });

  it("refuses an invalid app id before touching any store", async () => {
    await expect(clearOfflineData("Demo App")).rejects.toThrow(/appId/);
  });
});
