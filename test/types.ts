/* Compile-time checks. `pnpm typecheck` fails if an @ts-expect-error line stops being an error, so these prove that the
 * constraints of createOfflineKit reject bad names and accept good ones. Nothing here runs. */
import { QueryClient } from "@tanstack/react-query";
import { createOfflineKit, defineCollection, defineMutation } from "../src/index";

type WorkOrder = { woNo: string; status: string; updatedAt: string };
type Attendance = { id: string; type: "IN" | "OUT" };

const kit = createOfflineKit({
  appId: "demo",
  schemaVersion: 1,
  queryClient: new QueryClient(),
  collections: {
    workOrders: defineCollection<WorkOrder>({ id: "work-orders", getKey: (r) => r.woNo, load: async () => [] }),
    attendance: defineCollection<Attendance>({ id: "attendance", getKey: (r) => r.id, load: async () => [] }),
  },
  mutations: {
    "wo.updateStatus": defineMutation<"workOrders", WorkOrder>({
      collection: "workOrders",
      describe: (m) => `status of ${String(m.key)} to ${String(m.changes.status)}`,
      send: async ({ mutation, idempotencyKey, deviceAt }) => ({ woNo: String(mutation.key), idempotencyKey, deviceAt }),
    }),
  },
});

// The row type flows from defineCollection into the collection.
const status: string | undefined = kit.collections?.workOrders.get("WO-1")?.status;
void status;

// A known mutation name is accepted.
kit.queueChange("wo.updateStatus", () => undefined);

// An unknown mutation name is rejected.
// @ts-expect-error "wo.delete" is not a mutation in this kit
kit.queueChange("wo.delete", () => undefined);

// A mutation that names a collection the kit does not have is rejected at the definition.
const misnamed = defineMutation<"workorders", WorkOrder>({
  collection: "workorders",
  describe: () => "x",
  send: async () => undefined,
});
createOfflineKit({
  appId: "demo",
  schemaVersion: 1,
  queryClient: new QueryClient(),
  collections: {
    workOrders: defineCollection<WorkOrder>({ id: "work-orders", getKey: (r) => r.woNo, load: async () => [] }),
  },
  // @ts-expect-error "workorders" is not a key of collections
  mutations: { "wo.misnamed": misnamed },
});

// The pending row keys are typed by collection name.
const pending: Set<string> = kit.pendingRowKeys().workOrders;
void pending;

// Versioned collections: a mutation on one must be declared with `true` and its send must return { version }.
type Versioned = { woNo: string; status: string; updatedAt: string };
const versionedWorkOrders = defineCollection<Versioned>({
  id: "versioned-work-orders",
  getKey: (r) => r.woNo,
  versionOf: (r) => r.updatedAt,
  load: async () => [],
});
const versionedKit = {
  appId: "demo",
  schemaVersion: 1,
  queryClient: new QueryClient(),
  collections: { versionedWorkOrders },
};

// A versioned mutation that returns { version } is accepted.
createOfflineKit({
  ...versionedKit,
  mutations: {
    "wo.versioned": defineMutation<"versionedWorkOrders", Versioned, true>({
      collection: "versionedWorkOrders",
      describe: () => "status",
      send: async () => ({ version: "2026-12-01T10:00:00.000Z" }),
    }),
  },
});

// A versioned mutation that returns nothing is a compile error (reported on its send).
createOfflineKit({
  ...versionedKit,
  mutations: {
    "wo.noVersion": defineMutation<"versionedWorkOrders", Versioned, true>({
      collection: "versionedWorkOrders",
      describe: () => "status",
      // @ts-expect-error a versioned mutation must return { version }
      send: async () => undefined,
    }),
  },
});

// A versioned collection's mutation declared without `true` is a compile error.
createOfflineKit({
  ...versionedKit,
  mutations: {
    // @ts-expect-error a mutation on a versioned collection must be declared with true
    "wo.undeclared": defineMutation<"versionedWorkOrders", Versioned>({
      collection: "versionedWorkOrders",
      describe: () => "status",
      send: async () => ({ version: 1 }),
    }),
  },
});

// An unversioned collection's mutation may return void.
createOfflineKit({
  ...versionedKit,
  mutations: {
    "wo.unversioned": defineMutation<"workOrders", Versioned>({
      collection: "workOrders",
      describe: () => "status",
      send: async () => undefined,
    }),
  },
  collections: {
    versionedWorkOrders,
    workOrders: defineCollection<Versioned>({ id: "work-orders", getKey: (r) => r.woNo, load: async () => [] }),
  },
});

// start() needs an owner id: a call without one is a compile error.
// @ts-expect-error start() requires { ownerId }
void kit.start();
void kit.start({ ownerId: "user-1" });

// queueChange returns a promise the caller may ignore or await; the result is typed.
const queued: Promise<void> = kit.queueChange("wo.updateStatus", () => undefined);
void queued;

// isAccountRefused returns the reason string or null, and nothing else.
const refusedKit = createOfflineKit({
  appId: "demo",
  schemaVersion: 1,
  queryClient: new QueryClient(),
  collections: { workOrders: defineCollection<WorkOrder>({ id: "work-orders", getKey: (r) => r.woNo, load: async () => [] }) },
  mutations: {},
  isAccountRefused: (err) => (err instanceof Error && err.message.includes("inactive") ? "account deactivated" : null),
});
void refusedKit;
const badRefusal = createOfflineKit({
  appId: "demo",
  schemaVersion: 1,
  queryClient: new QueryClient(),
  collections: { workOrders: defineCollection<WorkOrder>({ id: "work-orders", getKey: (r) => r.woNo, load: async () => [] }) },
  mutations: {},
  // @ts-expect-error isAccountRefused must return a string or null
  isAccountRefused: () => 42,
});
void badRefusal;

// The status carries the pause, the owner check and the per-collection load times.
const paused: "session-expired" | "account-refused" | null = kit.status.get().paused;
const loaded: string | null | undefined = kit.status.get().collections.workOrders?.lastLoadedAt;
void paused;
void loaded;

// discardWaiting resolves with the counts.
const discardCounts: Promise<{ changes: number; conflicts: number }> = kit.discardWaiting("discarded");
void discardCounts;
