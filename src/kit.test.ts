import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineCollection, defineMutation } from "./define";
import { createOfflineKit, type OfflineEvent } from "./kit";
import { memoryStore } from "./memory-store";

type Row = { id: string; status: string };

const collections = {
  workOrders: defineCollection<Row>({ id: "work-orders", getKey: (r) => r.id, load: async () => [] }),
  attendance: defineCollection<Row>({ id: "attendance", getKey: (r) => r.id, load: async () => [] }),
};

const mutations = {
  "wo.updateStatus": defineMutation<"workOrders", Row>({
    collection: "workOrders",
    describe: (m) => `status of ${String(m.key)}`,
    send: async () => undefined,
  }),
  "attendance.record": defineMutation<"attendance", Row>({
    collection: "attendance",
    describe: () => "check-in",
    send: async () => undefined,
  }),
};

const baseConfig = () => ({
  appId: "demo-app",
  schemaVersion: 1,
  queryClient: new QueryClient(),
  collections,
  mutations,
});

describe("createOfflineKit configuration", () => {
  it("rejects an invalid app id before anything else is built", () => {
    expect(() => createOfflineKit({ ...baseConfig(), appId: "Demo App" })).toThrow(/appId/);
  });

  it("rejects an invalid schema version", () => {
    expect(() => createOfflineKit({ ...baseConfig(), schemaVersion: 0 })).toThrow(/schemaVersion/);
  });

  it("rejects a mutation that points at an unregistered collection", () => {
    const bad = {
      ...baseConfig(),
      mutations: {
        stray: defineMutation<"nope", Row>({ collection: "nope", describe: () => "x", send: async () => undefined }),
      },
    };
    // The compile-time check rejects this too; the runtime check is for callers that skip the types.
    expect(() => createOfflineKit(bad as unknown as ReturnType<typeof baseConfig>)).toThrow(/unknown collection "nope"/);
  });

  it("derives every device-side name from the app id", () => {
    const kit = createOfflineKit(baseConfig());
    expect(kit.names.database).toBe("demo-app-offline.sqlite");
    expect(kit.names.outboxDatabase).toBe("demo-app-outbox");
    expect(kit.names.pageCache).toBe("demo-app-pages");
  });

  it("has no collections and is not started until start() runs", () => {
    const kit = createOfflineKit(baseConfig());
    expect(kit.collections).toBeNull();
    expect(kit.status.get()).toEqual(
      expect.objectContaining({ serverReachable: true, pendingCount: 0, lastSyncAt: null, started: false, conflictCount: 0, paused: null }),
    );
  });

  it("reports no account refusal before any start", () => {
    const kit = createOfflineKit(baseConfig());
    expect(kit.status.get().accountRefused).toBeNull();
  });
});

describe("snapshots before start", () => {
  it("returns the same value on every call, as useSyncExternalStore requires", () => {
    const kit = createOfflineKit(baseConfig());
    expect(kit.conflicts.snapshot()).toBe(kit.conflicts.snapshot());
    expect(kit.outbox.snapshot()).toBe(kit.outbox.snapshot());
    expect(kit.status.get()).toBe(kit.status.get());
  });
});

describe("queueChange before start", () => {
  it("refuses a change until the outbox is running", () => {
    const kit = createOfflineKit(baseConfig());
    expect(() => kit.queueChange("wo.updateStatus", () => undefined)).toThrow(/not running/);
  });
});

describe("refreshCollection before start", () => {
  it("does nothing and throws nothing for a registered or unknown name", async () => {
    vi.useFakeTimers();
    try {
      const kit = createOfflineKit(baseConfig());
      expect(() => kit.refreshCollection("workOrders")).not.toThrow();
      expect(() => kit.refreshCollection("nope" as "workOrders")).not.toThrow();
      await vi.advanceTimersByTimeAsync(500);
      expect(kit.status.get().serverReachable).toBe(true);
      expect(kit.collections).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("pendingRowKeys", () => {
  it("returns an empty set for every registered collection when nothing is queued", () => {
    const kit = createOfflineKit(baseConfig());
    const keys = kit.pendingRowKeys();
    expect([...keys.workOrders]).toEqual([]);
    expect([...keys.attendance]).toEqual([]);
  });
});

describe("remembered account", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { localStorage: memoryStore() });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("remembers, recalls and forgets the account under the kit's key", () => {
    const kit = createOfflineKit(baseConfig());
    const parse = (raw: unknown) => (typeof raw === "object" && raw !== null && "id" in raw ? (raw as { id: number }) : null);
    kit.rememberAccount({ id: 7 });
    expect(kit.recallAccount(parse)).toEqual({ id: 7 });
    kit.forgetAccount();
    expect(kit.recallAccount(parse)).toBeNull();
  });
});

describe("start in a non-browser environment", () => {
  it("emits start-failed and rejects, without leaving the status started", async () => {
    const events: OfflineEvent[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const kit = createOfflineKit({ ...baseConfig(), onEvent: (e) => events.push(e) });
      await expect(kit.start({ ownerId: "user-1" })).rejects.toThrow();
      expect(events.map((e) => e.type)).toEqual(["start-failed"]);
      expect(kit.status.get().started).toBe(false);
      expect(kit.collections).toBeNull();
    } finally {
      error.mockRestore();
    }
  });
});

describe("clearLocalData", () => {
  it("attempts every store and names each one that could not be cleared", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("window", { localStorage: memoryStore() });
    try {
      const kit = createOfflineKit(baseConfig());
      // No indexedDB, navigator storage or caches exist in node: each store must fail on its own, and the rest still run.
      const failure = await kit.clearLocalData().then(
        () => null,
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
      expect(failure).toMatch(/^local data not cleared: /);
      expect(failure).toContain("outbox (");
      expect(failure).toContain("offline database file (");
      expect(failure).toContain("page cache (");
      expect(failure).not.toContain("discarded-change list (");
    } finally {
      warn.mockRestore();
      error.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe("the owner, pause, discard and read-copy surface before start", () => {
  it("refuses an empty owner id at start", () => {
    const kit = createOfflineKit(baseConfig());
    expect(() => kit.start({ ownerId: " " })).toThrow(/ownerId/);
  });

  it("refuses resume, discard and a single-change discard until the kit is running", async () => {
    const kit = createOfflineKit(baseConfig());
    expect(() => kit.resume()).toThrow(/not running/);
    await expect(kit.discardWaiting("account deactivated")).rejects.toThrow(/not running/);
    await expect(kit.outbox.discard("tx-1", "gone")).rejects.toThrow(/not running/);
  });

  it("refuses a discard without a reason", async () => {
    const kit = createOfflineKit(baseConfig());
    await expect(kit.discardWaiting("  ")).rejects.toThrow(/reason/);
  });

  it("reports every collection's last-loaded time as unknown until a load", () => {
    const kit = createOfflineKit(baseConfig());
    expect(kit.status.get().collections).toEqual({ workOrders: { lastLoadedAt: null }, attendance: { lastLoadedAt: null } });
  });

  it("names the read copy when a removal fails, and keeps the rest of the state untouched", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("window", { localStorage: memoryStore() });
    try {
      const kit = createOfflineKit(baseConfig());
      const failure = await kit.clearReadCopy().then(
        () => null,
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
      expect(failure).toMatch(/^read copy not cleared: /);
      expect(failure).toContain("offline database file (");
      expect(failure).not.toContain("outbox (");
    } finally {
      error.mockRestore();
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("reports a storage estimate failure clearly where the browser has no StorageManager", async () => {
    vi.stubGlobal("navigator", {});
    try {
      const kit = createOfflineKit(baseConfig());
      await expect(kit.storageEstimate()).rejects.toThrow(/StorageManager/);
      expect(() => kit.requestPersistentStorage()).toThrow(/StorageManager/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
