import { NonRetriableError, type OfflineConfig } from "@tanstack/offline-transactions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictError, defaultIsConflict, type RowVersion } from "./conflict";
import { planResolution } from "./conflict-plan";
import { createConflictHolds } from "./conflict-hold";
import { memoryConflictDatabase } from "./conflict-store";
import { defineMutation, type SendParams } from "./define";
import { createDiscardedList } from "./discarded-list";
import { createSendGate } from "./pause";
import { memoryStore } from "./memory-store";
import { createMutationFns, type OfflineEvent, type OutboxContext } from "./outbox";
import { createRowVersions } from "./row-versions";
import { createStore } from "./store";

type FnParams = Parameters<OfflineConfig["mutationFns"][string]>[0];

type Row = { woNo: string; status: string; updatedAt: string };
type Attendance = { id: string; at: string };

const WO_DEVICE_AT = "2026-12-01T08:00:00.000Z";

/** A queued transaction as the outbox hands it to a mutationFn. The kit's own stored shape is the library's; the fixture
 *  only fills the fields the kit reads. */
function queued(
  id: string,
  mutationFnName: string,
  collectionId: string,
  key: string,
  type: "insert" | "update" | "delete",
  changes: object,
  metadata: Record<string, unknown> = {},
): FnParams["transaction"] {
  const mutation = {
    key,
    type,
    changes,
    modified: { ...changes, woNo: key },
    original: { woNo: key },
    collection: { id: collectionId },
  };
  return { id, mutationFnName, mutations: [mutation], metadata: { deviceAt: WO_DEVICE_AT, ...metadata } } as unknown as FnParams["transaction"];
}

function run(fns: ReturnType<typeof createMutationFns>, name: string, transaction: FnParams["transaction"]): Promise<unknown> {
  const fn = fns[name];
  if (fn === undefined) throw new Error(`no mutation named ${name}`);
  return fn({ transaction, idempotencyKey: `key-${transaction.id}` } as unknown as FnParams);
}

function outcome(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => "resolved",
    (err: unknown) => err,
  );
}

type SendCall = SendParams<object>;

async function harness(sendWo: (params: SendCall) => Promise<{ version: RowVersion | null }>) {
  const calls: SendCall[] = [];
  const writeWo = defineMutation<"workOrders", Row, true>({
    collection: "workOrders",
    describe: (m) => `status of ${String(m.key)}`,
    send: async (params) => {
      calls.push(params);
      return sendWo(params);
    },
  });
  const attendanceCalls: SendCall[] = [];
  const writeAttendance = defineMutation<"attendance", Attendance>({
    collection: "attendance",
    describe: (m) => `check-in ${String(m.key)}`,
    send: async (params) => {
      attendanceCalls.push(params);
      throw new ConflictError({ reason: "changed", serverVersion: "x" });
    },
  });
  const holds = createConflictHolds();
  const database = memoryConflictDatabase();
  await holds.attach(database.conflicts);
  const store = memoryStore();
  const versions = createRowVersions(store, "versions");
  const events: OfflineEvent[] = [];
  const invalidate = vi.fn<(collection: string) => void>();
  const discarded = createDiscardedList(50);
  await discarded.attach(database.discarded);
  const ctx: OutboxContext = {
    mutations: { "wo.setStatus": writeWo, "attendance.record": writeAttendance },
    registry: {
      collectionNames: ["workOrders", "attendance"],
      collectionNameById: new Map([
        ["work-orders", "workOrders"],
        ["attendance", "attendance"],
      ]),
      mutationNames: ["wo.setStatus", "attendance.record"],
    },
    discarded,
    snapshot: createStore({ pending: [], discarded: [] }),
    emit: (event) => events.push(event),
    setLastSyncAt: vi.fn(),
    isSessionExpired: () => false,
    isAccountRefused: () => null,
    setAccountRefused: vi.fn(),
    ownerId: "owner-1",
    onSessionExpired: vi.fn(),
    gate: createSendGate(() => undefined),
    isAbandoned: () => false,
    refreshCollection: invalidate,
    versioning: { versionedCollections: new Set(["workOrders"]), versions, holds, isConflict: defaultIsConflict },
  };
  return { fns: createMutationFns(ctx), ctx, holds, versions, events, calls, attendanceCalls, store, database };
}

describe("versioned replay", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends a second change for a row with the version the first change returned", async () => {
    const h = await harness(async (p) => ({ version: p.expectedVersion === "v1" ? "v2" : "v3" }));
    h.versions.set("workOrders", "WO-1", "v1");
    await run(h.fns, "wo.setStatus", queued("tx-a", "wo.setStatus", "work-orders", "WO-1", "update", { status: "In Progress" }));
    await run(h.fns, "wo.setStatus", queued("tx-b", "wo.setStatus", "work-orders", "WO-1", "update", { status: "Closed" }));
    expect(h.calls.map((c) => c.expectedVersion)).toEqual(["v1", "v2"]);
    expect(h.versions.get("workOrders", "WO-1")).toBe("v3");
  });

  it("holds a refused change as a conflict, joins later changes for the row, and still sends another row", async () => {
    const h = await harness(async (p) => {
      if (p.mutation.key === "WO-1") {
        throw new ConflictError({ reason: "changed", serverRow: { woNo: "WO-1", status: "Closed", updatedAt: "v9" }, serverVersion: "v9" });
      }
      return { version: "v2" };
    });
    h.versions.set("workOrders", "WO-1", "v1");
    h.versions.set("workOrders", "WO-2", "v1");

    const first = queued("tx-a", "wo.setStatus", "work-orders", "WO-1", "update", { status: "In Progress" });
    expect(await outcome(run(h.fns, "wo.setStatus", first))).toBeInstanceOf(NonRetriableError);
    const held = h.holds.heldFor("workOrders", "WO-1");
    expect(held?.id).toBe("tx-a");
    expect(held?.theirs).toEqual({ row: { woNo: "WO-1", status: "Closed", updatedAt: "v9" }, version: "v9" });
    expect(held?.baseVersion).toBeUndefined();
    expect(h.events.map((e) => e.type)).toEqual(["conflict"]);

    const second = queued("tx-b", "wo.setStatus", "work-orders", "WO-1", "update", { status: "Closed" });
    expect(await outcome(run(h.fns, "wo.setStatus", second))).toBeInstanceOf(NonRetriableError);
    expect(h.calls.filter((c) => c.mutation.key === "WO-1")).toHaveLength(1);
    expect(h.holds.get("tx-a")?.steps.map((s) => s.txId)).toEqual(["tx-a", "tx-b"]);

    await run(h.fns, "wo.setStatus", queued("tx-c", "wo.setStatus", "work-orders", "WO-2", "update", { status: "Closed" }));
    expect(h.calls.map((c) => c.mutation.key)).toEqual(["WO-1", "WO-2"]);
    expect(h.events.some((e) => e.type === "discarded")).toBe(false);
  });

  it("does not send a held change again when its transaction replays after a crash", async () => {
    const h = await harness(async () => {
      throw new ConflictError({ reason: "changed", serverVersion: "v9" });
    });
    h.versions.set("workOrders", "WO-1", "v1");
    const first = queued("tx-a", "wo.setStatus", "work-orders", "WO-1", "update", { status: "In Progress" });
    await outcome(run(h.fns, "wo.setStatus", first));
    await outcome(run(h.fns, "wo.setStatus", first));
    expect(h.calls).toHaveLength(1);
    expect(h.holds.get("tx-a")?.steps).toHaveLength(1);
  });

  it("keep mine re-queues the held steps in order with the server's version, and records the resolution", async () => {
    let round = 0;
    const h = await harness(async () => {
      round += 1;
      if (round === 1) throw new ConflictError({ reason: "changed", serverVersion: "v9" });
      return { version: round === 2 ? "v10" : "v11" };
    });
    h.versions.set("workOrders", "WO-1", "v1");
    await outcome(run(h.fns, "wo.setStatus", queued("tx-a", "wo.setStatus", "work-orders", "WO-1", "update", { status: "In Progress" })));
    await outcome(run(h.fns, "wo.setStatus", queued("tx-b", "wo.setStatus", "work-orders", "WO-1", "update", { status: "Closed" })));

    const conflict = h.holds.get("tx-a");
    if (conflict === undefined) throw new Error("the conflict should be held");
    const plan = planResolution(conflict, { keep: "mine" });
    h.versions.set("workOrders", "WO-1", "v9");
    h.holds.remove("tx-a");
    for (const change of plan.changes) {
      if (change.body.kind !== "step") throw new Error("keep mine plans steps");
      const step = change.body.step;
      const replay = queued(`re-${step.txId}`, change.mutationName, "work-orders", step.rowKey, step.type, step.changes, {
        deviceAt: change.deviceAt,
        ...(change.resolution === undefined ? {} : { resolution: change.resolution.kind, conflictId: change.resolution.conflictId }),
      });
      await run(h.fns, "wo.setStatus", replay);
    }
    const sent = h.calls.slice(1);
    expect(sent.map((c) => c.expectedVersion)).toEqual(["v9", "v10"]);
    expect(sent[0]?.resolution).toBe("mine");
    expect(sent[0]?.conflictId).toBe("tx-a");
    expect(sent[1]?.resolution).toBeUndefined();
    expect(sent.map((c) => c.deviceAt)).toEqual([WO_DEVICE_AT, WO_DEVICE_AT]);
    expect(h.holds.heldFor("workOrders", "WO-1")).toBeUndefined();
  });

  it("holds the same row again when the row moved on after a resolution", async () => {
    let round = 0;
    const h = await harness(async () => {
      round += 1;
      if (round === 1) throw new ConflictError({ reason: "changed", serverVersion: "v9" });
      if (round === 2) throw new ConflictError({ reason: "changed", serverVersion: "v11" });
      return { version: "v12" };
    });
    h.versions.set("workOrders", "WO-1", "v1");
    await outcome(run(h.fns, "wo.setStatus", queued("tx-a", "wo.setStatus", "work-orders", "WO-1", "update", { status: "In Progress" })));
    const conflict = h.holds.get("tx-a");
    if (conflict === undefined) throw new Error("the conflict should be held");
    const plan = planResolution(conflict, { keep: "mine" });
    h.versions.set("workOrders", "WO-1", "v9");
    h.holds.remove("tx-a");
    const change = plan.changes[0];
    if (change === undefined || change.body.kind !== "step") throw new Error("keep mine plans steps");
    await outcome(
      run(h.fns, "wo.setStatus", queued("re-1", change.mutationName, "work-orders", "WO-1", "update", change.body.step.changes, { deviceAt: change.deviceAt, resolution: "mine", conflictId: "tx-a" })),
    );
    expect(h.holds.heldFor("workOrders", "WO-1")?.id).toBe("re-1");
    expect(h.holds.heldFor("workOrders", "WO-1")?.theirs?.version).toBe("v11");
    expect(h.events.filter((e) => e.type === "discarded")).toEqual([]);
  });

  it("refuses an update to a row with no known version, and records the refusal with its reason", async () => {
    const h = await harness(async () => ({ version: "v2" }));
    const result = await outcome(run(h.fns, "wo.setStatus", queued("tx-a", "wo.setStatus", "work-orders", "WO-9", "update", { status: "Closed" })));
    expect(result).toBeInstanceOf(NonRetriableError);
    expect(h.calls).toHaveLength(0);
    expect(h.events).toEqual([expect.objectContaining({ type: "discarded" })]);
    expect(h.ctx.discarded.read()[0]?.reason).toMatch(/no server version is known for row WO-9/);
  });

  it("sends an insert with no expected version and records the version it returns", async () => {
    const h = await harness(async () => ({ version: "v1" }));
    await run(h.fns, "wo.setStatus", queued("tx-a", "wo.setStatus", "work-orders", "WO-7", "insert", { status: "Open" }));
    expect(h.calls[0]?.expectedVersion).toBeUndefined();
    expect(h.versions.get("workOrders", "WO-7")).toBe("v1");
  });

  it("removes a row's version when a delete returns null", async () => {
    const h = await harness(async () => ({ version: null }));
    h.versions.set("workOrders", "WO-1", "v1");
    await run(h.fns, "wo.setStatus", queued("tx-a", "wo.setStatus", "work-orders", "WO-1", "delete", {}));
    expect(h.versions.get("workOrders", "WO-1")).toBeUndefined();
  });

  it("stops a versioned send that returns no version, because the server applied it and would replay the same answer", async () => {
    const h = await harness(async () => ({ version: "v2" }));
    h.versions.set("workOrders", "WO-1", "v1");
    const sendReturnsNothing = defineMutation<"workOrders", Row, true>({
      collection: "workOrders",
      describe: () => "bad",
      send: async () => undefined as unknown as { version: RowVersion | null },
    });
    h.ctx.mutations["wo.bad"] = sendReturnsNothing;
    const fns = createMutationFns(h.ctx);
    const result = await outcome(run(fns, "wo.bad", queued("tx-a", "wo.bad", "work-orders", "WO-1", "update", { status: "x" })));
    expect(result).toBeInstanceOf(NonRetriableError);
    expect(h.versions.get("workOrders", "WO-1")).toBe("v1");
  });

  it("leaves an unversioned collection alone: no version is sent and a conflict-shaped error is a refusal", async () => {
    const h = await harness(async () => ({ version: "v2" }));
    await outcome(run(h.fns, "attendance.record", queued("tx-z", "attendance.record", "attendance", "att-1", "insert", { at: "08:00" })));
    expect(h.attendanceCalls[0]?.expectedVersion).toBeUndefined();
    expect(h.holds.list()).toEqual([]);
    expect(h.events.map((e) => e.type)).toEqual(["discarded"]);
  });
});
