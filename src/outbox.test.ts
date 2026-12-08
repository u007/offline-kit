import { NonRetriableError } from "@tanstack/offline-transactions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDiscardedList } from "./discarded-list";
import { memoryConflictDatabase } from "./conflict-store";
import { memoryStore } from "./memory-store";
import { createSendGate } from "./pause";
import { sendChange, type ChangeRecord, type OfflineEvent, type OutboxContext } from "./outbox";
import { TransientSendError } from "./retry";
import { createStore } from "./store";

const record = (overrides: Partial<ChangeRecord> = {}): ChangeRecord => ({
  id: "tx-1",
  description: "QR IN on WO-1",
  mutationName: "qr.checkIn",
  collection: "workOrders",
  rowKey: "WO-1",
  type: "update",
  changes: { status: "In" },
  modified: { woNo: "WO-1", status: "In" },
  ...overrides,
});

async function fakeContext(overrides: Partial<OutboxContext> = {}) {
  const events: OfflineEvent[] = [];
  const database = memoryConflictDatabase();
  const discarded = createDiscardedList(50);
  await discarded.attach(database.discarded);
  const ctx: OutboxContext = {
    mutations: {},
    registry: { collectionNames: [], collectionNameById: new Map(), mutationNames: [] },
    discarded,
    snapshot: createStore({ pending: [], discarded: [] }),
    emit: (event) => events.push(event),
    setLastSyncAt: vi.fn(),
    isSessionExpired: (err) => err instanceof Error && err.message === "Not signed in.",
    isAccountRefused: () => null,
    setAccountRefused: vi.fn(),
    ownerId: "owner-1",
    onSessionExpired: vi.fn(),
    gate: createSendGate(() => undefined),
    isAbandoned: () => false,
    refreshCollection: vi.fn(),
    ...overrides,
  };
  return { ctx, events, database, store: memoryStore() };
}

async function outcomeOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => "resolved",
    (err: unknown) => err,
  );
}

/** Waits until the gate reports the given state. The send is held there, so the test polls for it. */
async function untilGate(ctx: OutboxContext, state: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (ctx.gate.state() === state) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`the gate never reached ${state}`);
}

describe("sendChange", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reports a synced change and stamps the last sync time", async () => {
    const { ctx, events } = await fakeContext();
    await sendChange(ctx, record(), async () => ({ ok: true }));
    expect(events).toEqual([{ type: "synced", description: "QR IN on WO-1" }]);
    expect(ctx.setLastSyncAt).toHaveBeenCalledTimes(1);
  });

  it("rethrows a network failure so the outbox retries it, and records nothing", async () => {
    const { ctx, events, database } = await fakeContext();
    const err = new TypeError("Failed to fetch");
    await expect(sendChange(ctx, record(), async () => Promise.reject(err))).rejects.toBe(err);
    expect(events).toEqual([]);
    expect(await database.discarded.list()).toEqual([]);
  });

  it("treats a server refusal as final: records it with the reason and its values, and stops retries", async () => {
    const { ctx, events } = await fakeContext();
    const outcome = await outcomeOf(sendChange(ctx, record(), async () => Promise.reject(new Error("already scanned"))));
    expect(outcome).toBeInstanceOf(NonRetriableError);
    expect(events).toEqual([{ type: "discarded", description: "QR IN on WO-1", reason: "already scanned" }]);
    expect(ctx.discarded.read()).toEqual([
      expect.objectContaining({
        id: "tx-1",
        description: "QR IN on WO-1",
        reason: "already scanned",
        collection: "workOrders",
        rowKey: "WO-1",
        changes: { status: "In" },
        modified: { woNo: "WO-1", status: "In" },
      }),
    ]);
  });

  it("on an expired session, pauses: the change waits unsent, the event fires once, and resume sends it again", async () => {
    const onSessionExpired = vi.fn();
    const { ctx, events, store } = await fakeContext({ onSessionExpired });
    let calls = 0;
    const send = async () => {
      calls += 1;
      if (calls === 1) throw new Error("Not signed in.");
      return { ok: true };
    };
    const sent = sendChange(ctx, record(), send);
    await untilGate(ctx, "session-expired");
    expect(calls).toBe(1);
    expect(events).toEqual([{ type: "session-expired" }]);
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(ctx.discarded.read()).toEqual([]);
    expect(store.map.size).toBe(0);
    ctx.gate.open();
    await sent;
    expect(calls).toBe(2);
    expect(events.map((e) => e.type)).toEqual(["session-expired", "synced"]);
  });

  it("uses the app's session predicate, not the message text alone", async () => {
    const { ctx, events } = await fakeContext({ isSessionExpired: () => false });
    await outcomeOf(sendChange(ctx, record(), async () => Promise.reject(new Error("Not signed in."))));
    expect(events.map((e) => e.type)).toEqual(["discarded"]);
  });

  it("on an account the server refuses, pauses without discarding; the app decides", async () => {
    const { ctx, events } = await fakeContext({ isAccountRefused: () => "account deactivated" });
    const sent = sendChange(ctx, record(), async () => Promise.reject(new Error("account is inactive")));
    await untilGate(ctx, "account-refused");
    expect(events).toEqual([{ type: "account-refused", reason: "account deactivated" }]);
    expect(ctx.discarded.read()).toEqual([]);
    // The app discards it: the held send never reaches the server again.
    ctx.isAbandoned = () => true;
    ctx.gate.open();
    const outcome = await outcomeOf(sent);
    expect(outcome).toBeInstanceOf(NonRetriableError);
    expect(events.map((e) => e.type)).toEqual(["account-refused"]);
  });

  it("does not send a change that was discarded while it waited", async () => {
    const send = vi.fn(async () => ({ ok: true }));
    const { ctx } = await fakeContext({ isAbandoned: () => true });
    const outcome = await outcomeOf(sendChange(ctx, record(), send));
    expect(outcome).toBeInstanceOf(NonRetriableError);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("sendChange failure classification", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** An error as the app's API client throws it for an HTTP answer: an Error that carries the status. */
  const httpError = (status: number, message = `request failed with status ${status}`, field: "status" | "statusCode" = "status") =>
    Object.assign(new Error(message), { [field]: status });

  const send = (err: unknown) => async () => Promise.reject(err);

  it("isRetryable true: a transient failure stays queued, as TransientSendError with the server's message, and is not recorded", async () => {
    const { ctx, events, database } = await fakeContext({ isRetryable: () => true });
    const outcome = await outcomeOf(sendChange(ctx, record(), send(new Error("Gateway Timeout"))));
    expect(outcome).toBeInstanceOf(TransientSendError);
    expect((outcome as Error).message).toBe("Gateway Timeout");
    expect(events).toEqual([]);
    expect(ctx.discarded.read()).toEqual([]);
    expect(await database.discarded.list()).toEqual([]);
  });

  it("isRetryable false for a 500: a refusal, discarded with the reason", async () => {
    const { ctx, events } = await fakeContext({ isRetryable: () => false });
    const outcome = await outcomeOf(sendChange(ctx, record(), send(httpError(500, "Internal error"))));
    expect(outcome).toBeInstanceOf(NonRetriableError);
    expect(events).toEqual([{ type: "discarded", description: "QR IN on WO-1", reason: "Internal error" }]);
    expect(ctx.discarded.read()).toHaveLength(1);
  });

  it("isRetryable is checked before the session predicate, so a transient failure is never a session pause", async () => {
    const { ctx, events } = await fakeContext({ isRetryable: () => true, isSessionExpired: () => true });
    const outcome = await outcomeOf(sendChange(ctx, record(), send(new Error("Not signed in."))));
    expect(outcome).toBeInstanceOf(TransientSendError);
    expect(events).toEqual([]);
  });

  it("isRetryable false, then the session predicate: the kit pauses, the change is not discarded", async () => {
    const onSessionExpired = vi.fn();
    const { ctx, events } = await fakeContext({ isRetryable: () => false, onSessionExpired });
    const sent = sendChange(ctx, record(), send(new Error("Not signed in.")));
    await untilGate(ctx, "session-expired");
    expect(events).toEqual([{ type: "session-expired" }]);
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(ctx.discarded.read()).toEqual([]);
    ctx.isAbandoned = () => true;
    ctx.gate.open();
    await outcomeOf(sent);
  });

  it("isRetryable false, then the account predicate: the kit pauses on the account refusal, the change is not discarded", async () => {
    const { ctx, events } = await fakeContext({ isRetryable: () => false, isAccountRefused: () => "account deactivated" });
    const sent = sendChange(ctx, record(), send(new Error("account is inactive")));
    await untilGate(ctx, "account-refused");
    expect(events).toEqual([{ type: "account-refused", reason: "account deactivated" }]);
    expect(ctx.discarded.read()).toEqual([]);
    ctx.isAbandoned = () => true;
    ctx.gate.open();
    await outcomeOf(sent);
  });

  it("isRetryable false, then a conflict: the change is held, not discarded", async () => {
    const { ctx, events } = await fakeContext({ isRetryable: () => false });
    const hold = vi.fn(async () => undefined);
    const outcome = await outcomeOf(
      sendChange(ctx, record(), send(new Error("row changed")), { classify: () => ({ reason: "changed" }), hold }),
    );
    expect(hold).toHaveBeenCalledWith({ reason: "changed" });
    expect(outcome).toBeInstanceOf(NonRetriableError);
    expect(events).toEqual([]);
    expect(ctx.discarded.read()).toEqual([]);
  });

  it("isRetryable that throws keeps the change: it is retried, the predicate's error is logged, nothing is discarded", async () => {
    const { ctx, events } = await fakeContext({
      isRetryable: () => {
        throw new Error("predicate bug");
      },
    });
    const outcome = await outcomeOf(sendChange(ctx, record(), send(httpError(400, "bad input"))));
    expect(outcome).toBeInstanceOf(TransientSendError);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("isRetryable threw"), expect.objectContaining({ error: "predicate bug" }));
    expect(events).toEqual([]);
  });

  it("default rule: a numeric status of 503 is transient when isRetryable is not configured", async () => {
    const { ctx, events } = await fakeContext();
    const outcome = await outcomeOf(sendChange(ctx, record(), send(httpError(503, "Service Unavailable"))));
    expect(outcome).toBeInstanceOf(TransientSendError);
    expect(events).toEqual([]);
    expect(ctx.discarded.read()).toEqual([]);
  });

  it("default rule: a numeric statusCode of 500 is transient too", async () => {
    const { ctx } = await fakeContext();
    const outcome = await outcomeOf(sendChange(ctx, record(), send(httpError(500, "boom", "statusCode"))));
    expect(outcome).toBeInstanceOf(TransientSendError);
  });

  it("default rule: a status below 500 is a refusal, so a 404 is discarded", async () => {
    const { ctx, events } = await fakeContext();
    const outcome = await outcomeOf(sendChange(ctx, record(), send(httpError(404, "Work order not found"))));
    expect(outcome).toBeInstanceOf(NonRetriableError);
    expect(events).toEqual([{ type: "discarded", description: "QR IN on WO-1", reason: "Work order not found" }]);
  });

  it("default rule: 408 and 429 are not transient unless isRetryable says so", async () => {
    for (const status of [408, 429]) {
      const { ctx } = await fakeContext();
      const outcome = await outcomeOf(sendChange(ctx, record(), send(httpError(status))));
      expect(outcome).toBeInstanceOf(NonRetriableError);
    }
  });

  it("default rule: an error with no numeric status is a refusal", async () => {
    const { ctx } = await fakeContext();
    const outcome = await outcomeOf(sendChange(ctx, record(), send(new Error("Internal error"))));
    expect(outcome).toBeInstanceOf(NonRetriableError);
    const stringStatus = await fakeContext();
    const second = await outcomeOf(sendChange(stringStatus.ctx, record(), send(Object.assign(new Error("odd"), { status: "503" }))));
    expect(second).toBeInstanceOf(NonRetriableError);
  });

  it("default rule runs after the session predicate: a 500 that means an expired session pauses instead", async () => {
    const { ctx, events } = await fakeContext({ isSessionExpired: () => true });
    const sent = sendChange(ctx, record(), send(httpError(500, "Not signed in.")));
    await untilGate(ctx, "session-expired");
    expect(events).toEqual([{ type: "session-expired" }]);
    ctx.isAbandoned = () => true;
    ctx.gate.open();
    await outcomeOf(sent);
  });

  it("default rule runs after the conflict predicate: a 500 that is a conflict is held", async () => {
    const { ctx } = await fakeContext();
    const hold = vi.fn(async () => undefined);
    const outcome = await outcomeOf(sendChange(ctx, record(), send(httpError(500, "conflict")), { classify: () => ({ reason: "locked" }), hold }));
    expect(hold).toHaveBeenCalledTimes(1);
    expect(outcome).toBeInstanceOf(NonRetriableError);
  });

  it("a network failure is rethrown unchanged, with or without isRetryable", async () => {
    const err = new TypeError("Failed to fetch");
    const { ctx } = await fakeContext({ isRetryable: () => false });
    await expect(sendChange(ctx, record(), send(err))).rejects.toBe(err);
  });
});
