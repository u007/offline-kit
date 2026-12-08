import type { OfflineExecutor } from "@tanstack/offline-transactions";
import { NonRetriableError } from "@tanstack/offline-transactions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDiscardedList, type DiscardedList } from "./discarded-list";
import { memoryConflictDatabase } from "./conflict-store";
import { memoryStore } from "./memory-store";
import { createSendGate } from "./pause";
import { publishOutbox, sendChange, type ChangeRecord, type OfflineEvent, type OutboxContext } from "./outbox";
import type { DiscardedChange } from "./outbox-model";
import { createStore } from "./store";

const record = (id: string): ChangeRecord => ({
  id,
  description: `QR IN on ${id}`,
  mutationName: "qr.checkIn",
  collection: "workOrders",
  rowKey: id,
  type: "update",
  changes: { status: "In" },
  modified: { woNo: id, status: "In" },
});

const legacyEntry = (id: string): DiscardedChange => ({
  id,
  ownerId: null,
  description: `old ${id}`,
  reason: "refused",
  discardedAt: "2026-11-01T00:00:00.000Z",
  mutationName: "qr.checkIn",
  collection: "workOrders",
  rowKey: id,
  type: "update",
  changes: { status: "In" },
  modified: { woNo: id, status: "In" },
});

async function contextFor(ownerId: string, discarded: DiscardedList, overrides: Partial<OutboxContext> = {}) {
  const events: OfflineEvent[] = [];
  const ctx: OutboxContext = {
    mutations: {},
    registry: { collectionNames: [], collectionNameById: new Map(), mutationNames: [] },
    discarded,
    snapshot: createStore({ pending: [], discarded: [] }),
    emit: (event) => events.push(event),
    ownerId,
    setLastSyncAt: vi.fn(),
    setAccountRefused: vi.fn(),
    isSessionExpired: () => false,
    isAccountRefused: () => null,
    onSessionExpired: vi.fn(),
    gate: createSendGate(() => undefined),
    isAbandoned: () => false,
    refreshCollection: vi.fn(),
    ...overrides,
  };
  return { ctx, events, store: memoryStore() };
}

async function attachedList(): Promise<DiscardedList> {
  const database = memoryConflictDatabase();
  const list = createDiscardedList(50);
  await list.attach(database.discarded);
  return list;
}

/** Waits until the gate reports the given state. The send is held there, so the test polls for it. */
async function untilGate(gate: { state(): string }, state: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (gate.state() === state) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`the gate never reached ${state}`);
}

describe("a refused change belongs to the owner it was queued for", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("records the owner of the session on each refused change", async () => {
    const discarded = await attachedList();
    const { ctx } = await contextFor("owner-a", discarded);
    const outcome = await sendChange(ctx, record("WO-1"), async () => Promise.reject(new Error("already scanned"))).catch(
      (err: unknown) => err,
    );
    expect(outcome).toBeInstanceOf(NonRetriableError);
    expect(discarded.read()).toEqual([expect.objectContaining({ id: "WO-1", ownerId: "owner-a", reason: "already scanned" })]);
  });

  it("shows the snapshot only the entries of the owner the kit started for", async () => {
    const discarded = await attachedList();
    await discarded.record([legacyEntry("old-1")]);
    const { ctx: ctxA } = await contextFor("owner-a", discarded);
    const { ctx: ctxB } = await contextFor("owner-b", discarded);
    const refuse = async (ctx: OutboxContext, id: string) =>
      sendChange(ctx, record(id), async () => Promise.reject(new Error(`refused ${id}`))).catch(() => undefined);
    await refuse(ctxA, "A-1");
    await refuse(ctxB, "B-1");

    const executor = { peekOutbox: async () => [] } as unknown as OfflineExecutor;
    await publishOutbox(ctxB, executor);
    expect(ctxB.snapshot.get().discarded.map((entry) => entry.id)).toEqual(["B-1"]);
    await publishOutbox(ctxA, executor);
    expect(ctxA.snapshot.get().discarded.map((entry) => entry.id)).toEqual(["A-1"]);
    // Owner B's entries are still stored for owner B, and the entry with no recorded owner is never shown.
    expect(discarded.read().map((entry) => entry.id)).toEqual(["B-1", "A-1", "old-1"]);
  });
});

describe("an account refusal records its reason for status", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("hands the app's reason to setAccountRefused, pauses without discarding, and sends after the gate opens", async () => {
    const discarded = await attachedList();
    const events: OfflineEvent[] = [];
    const setAccountRefused = vi.fn();
    const { ctx } = await contextFor("owner-a", discarded, {
      isAccountRefused: () => "account deactivated",
      setAccountRefused,
      emit: (event) => events.push(event),
    });
    let calls = 0;
    const send = async () => {
      calls += 1;
      if (calls === 1) throw new Error("Account is deactivated.");
      return { ok: true };
    };
    const done = sendChange(ctx, record("WO-1"), send);
    await untilGate(ctx.gate, "account-refused");
    expect(setAccountRefused).toHaveBeenCalledWith("account deactivated");
    expect(events).toEqual([{ type: "account-refused", reason: "account deactivated" }]);
    expect(discarded.read()).toEqual([]);

    ctx.gate.open();
    await done;
    expect(calls).toBe(2);
    expect(discarded.read()).toEqual([]);
  });
});
