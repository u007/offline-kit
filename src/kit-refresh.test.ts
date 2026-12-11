import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineCollection, defineMutation } from "./define";
import { createOfflineKit } from "./kit";
import { memoryStore } from "./memory-store";

// A running kit needs OPFS and IndexedDB, which node does not have. These stand-ins replace only the storage; the kit, the
// collections, the refresher and the status are the real code.
vi.mock("./persistence", () => ({
  openOfflinePersistence: async () => ({
    database: { close: async () => undefined },
    persistence: {},
    persistedCollectionOptions: ({ persistence: _persistence, schemaVersion: _schemaVersion, ...options }: Record<string, unknown>) =>
      options,
  }),
}));

vi.mock("./conflict-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./conflict-store")>();
  return { ...actual, openConflictDatabase: async () => actual.memoryConflictDatabase() };
});

vi.mock("./outbox-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./outbox-storage")>();
  class MemoryOutboxStorage {
    private readonly values = new Map<string, string>();
    async get(key: string): Promise<string | null> {
      return this.values.get(key) ?? null;
    }
    async set(key: string, value: string): Promise<void> {
      this.values.set(key, value);
    }
    async delete(key: string): Promise<void> {
      this.values.delete(key);
    }
    async keys(): Promise<string[]> {
      return [...this.values.keys()];
    }
    async clear(): Promise<void> {
      this.values.clear();
    }
    awaitStored(): Promise<void> {
      return Promise.resolve();
    }
    retire(): void {}
  }
  return { ...actual, OutboxStorage: MemoryOutboxStorage };
});

type Row = { id: string; status: string };

const networkDown = () => new TypeError("Failed to fetch");

describe("refreshCollection on a running kit", () => {
  let serverUp: boolean;
  let rows: Row[];

  const serverLoad = async (): Promise<Row[]> => {
    if (!serverUp) throw networkDown();
    return rows;
  };

  const kitWithWorkOrders = () =>
    createOfflineKit({
      appId: "demo-app",
      schemaVersion: 1,
      queryClient: new QueryClient(),
      collections: {
        workOrders: defineCollection<Row>({ id: "work-orders", getKey: (r) => r.id, load: serverLoad }),
      },
      mutations: {
        "wo.updateStatus": defineMutation<"workOrders", Row>({
          collection: "workOrders",
          describe: () => "status",
          send: async () => undefined,
        }),
      },
    });

  beforeEach(() => {
    serverUp = true;
    rows = [{ id: "wo-1", status: "Open" }];
    // The owner already recorded for this app, so start() proceeds without clearing a read copy (which needs OPFS).
    const storage = memoryStore();
    storage.setItem("demo-app.owner", "user-1");
    // The executor listens for the browser's online and visibility events; nothing is dispatched here.
    vi.stubGlobal("window", {
      localStorage: storage,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      // The executor's leader election schedules its election and heartbeat through window.
      setTimeout: globalThis.setTimeout,
      setInterval: globalThis.setInterval,
    });
    vi.stubGlobal("document", { addEventListener: () => undefined, removeEventListener: () => undefined });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sets serverReachable to false when the reload fails with a network failure, and keeps the saved rows", async () => {
    const kit = kitWithWorkOrders();
    await kit.start({ ownerId: "user-1" });
    const workOrders = kit.collections!.workOrders;
    // A subscriber makes the collection's query active, so a refresh re-runs its server read.
    const subscription = workOrders.subscribeChanges(() => undefined);
    try {
      expect(kit.status.get().serverReachable).toBe(true);
      expect(workOrders.toArray).toMatchObject(rows);

      serverUp = false;
      kit.refreshCollection("workOrders");

      await vi.waitFor(() => expect(kit.status.get().serverReachable).toBe(false));
      expect(workOrders.toArray).toMatchObject([{ id: "wo-1", status: "Open" }]);
    } finally {
      subscription.unsubscribe();
    }
  });

  it("sets serverReachable back to true when a later reload succeeds", async () => {
    const kit = kitWithWorkOrders();
    await kit.start({ ownerId: "user-1" });
    const workOrders = kit.collections!.workOrders;
    const subscription = workOrders.subscribeChanges(() => undefined);
    try {
      serverUp = false;
      kit.refreshCollection("workOrders");
      await vi.waitFor(() => expect(kit.status.get().serverReachable).toBe(false));

      serverUp = true;
      rows = [{ id: "wo-1", status: "Closed" }];
      kit.refreshCollection("workOrders");

      await vi.waitFor(() => expect(kit.status.get().serverReachable).toBe(true));
      await vi.waitFor(() => expect(workOrders.toArray).toMatchObject([{ id: "wo-1", status: "Closed" }]));
    } finally {
      subscription.unsubscribe();
    }
  });
});
