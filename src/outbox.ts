/* The outbox's replay logic: what each queued change does when it is sent, how a failure is classified, and how the
 * status snapshot is built from the stored transactions. Browser only in practice (it calls the kit's browser-side
 * helpers through the context), but nothing here touches a browser global directly. */
import type { OfflineConfig, OfflineExecutor, OfflineTransaction } from "@tanstack/offline-transactions";
import { NonRetriableError } from "@tanstack/offline-transactions";
import type { ConflictInfo } from "./conflict";
import type { HeldConflict, HeldStep } from "./conflict-plan";
import type { ConflictHolds } from "./conflict-hold";
import type { MutationDef, MutationView } from "./define";
import type { DiscardedList } from "./discarded-list";
import { errorText } from "./errors";
import { isNetworkFailure } from "./network";
import type { PauseReason, SendGate } from "./pause";
import { defaultIsRetryable, TransientSendError } from "./retry";
import { sortOutbox, type DiscardedChange, type OutboxSnapshot, type PendingChange } from "./outbox-model";
import type { Registry } from "./registry";
import type { RowVersions } from "./row-versions";
import type { RowVersion } from "./conflict";
import type { Store } from "./store";

type OfflineMutationFn = OfflineConfig["mutationFns"][string];
type MutationParams = Parameters<OfflineMutationFn>[0];
type OutboxTransaction = MutationParams["transaction"];

/** What the app's event handler receives. The app decides what to show. */
export type OfflineEvent =
  | { type: "synced"; description: string }
  | { type: "discarded"; description: string; reason: string }
  | { type: "conflict"; conflict: HeldConflict }
  | { type: "session-expired" }
  | { type: "account-refused"; reason: string }
  | { type: "owner-mismatch"; requestedOwner: string; waiting: number; conflicts: number }
  | { type: "queue-failed"; mutationName: string; rowKey: string; description: string; error: string; quota: boolean }
  | { type: "start-failed"; message: string }
  | { type: "storage-warning"; message: string };

/** What a send needs to know about the change, so a refusal can be recorded with its values. */
export type ChangeRecord = {
  id: string;
  description: string;
  mutationName: string;
  collection: string;
  rowKey: string;
  type: "insert" | "update" | "delete";
  changes: object;
  modified: object;
};

/** The conflict machinery for versioned collections. Present only when the kit has at least one versioned collection's
 *  state; an unversioned kit runs the original replay path. */
export type Versioning = {
  versionedCollections: ReadonlySet<string>;
  versions: RowVersions;
  holds: ConflictHolds;
  /** Recognises the server's conflict answer. Null for any other error, which is then a refusal. */
  isConflict(err: unknown): ConflictInfo | null;
};

/** The state one executor session shares with its sends. Built per start(), so a restart gets a fresh gate. */
export type OutboxContext = {
  mutations: Record<string, MutationDef<string, object, boolean>>;
  registry: Registry;
  discarded: DiscardedList;
  snapshot: Store<OutboxSnapshot>;
  emit(event: OfflineEvent): void;
  setLastSyncAt(at: string): void;
  isSessionExpired(err: unknown): boolean;
  /** The app's reason when a refused change means the account can no longer sync (for example "account deactivated"), or null. */
  isAccountRefused(err: unknown): string | null;
  /** Records the account-refused reason for status (null clears it). Called before the gate closes on a refusal. */
  setAccountRefused(reason: string | null): void;
  /** The owner this executor session belongs to. Every change discarded here is recorded for this owner. */
  ownerId: string;
  /** Called when a send finds the session expired. The kit has already paused; the app signs in and calls resume(). */
  onSessionExpired(): void;
  /** Holds sends. A send that finds the gate closed waits here and is sent again when it opens. */
  gate: SendGate;
  /** True for a change discarded while it was waiting. Such a change is never sent. */
  isAbandoned(transactionId: string): boolean;
  /** Schedules a refresh of one persisted collection (the kit debounces it). */
  refreshCollection(collection: string): void;
  /** The app's transient-failure predicate (`isRetryable` in the kit config). Undefined when the app did not configure one, and
   *  then the default rule (a numeric status of 500 or more) applies. */
  isRetryable?: (err: unknown) => boolean;
  versioning?: Versioning;
};

/** One mutation per offline transaction. A transaction with several changes cannot be replayed one change at a time
 *  with its own idempotency key, so it is refused as a bug rather than replayed partly. */
function onlyMutation(tx: OutboxTransaction) {
  const mutation = tx.mutations[0];
  if (tx.mutations.length !== 1 || mutation === undefined) {
    throw new NonRetriableError(`expected one change per offline transaction, got ${tx.mutations.length}`);
  }
  return mutation;
}

/** The device time stamped by queueChange. A change without one cannot be audited, so it is not sent. */
function deviceAtOf(tx: OutboxTransaction): string {
  const deviceAt = tx.metadata?.deviceAt;
  if (typeof deviceAt !== "string") throw new NonRetriableError("offline change has no device time");
  return deviceAt;
}

/** How a versioned change reacts to a conflict answer. `classify` reads the answer; `hold` stores the conflict. */
export type ConflictHandling = {
  classify(err: unknown): ConflictInfo | null;
  hold(info: ConflictInfo): Promise<void>;
};

/** Records a refused change: the list keeps its values, so the app can offer "copy my values". The entry belongs to `ownerId`. */
export function discardedEntryOf(record: ChangeRecord, reason: string, at: string, ownerId: string): DiscardedChange {
  return {
    id: record.id,
    ownerId,
    description: record.description,
    reason,
    discardedAt: at,
    mutationName: record.mutationName,
    collection: record.collection,
    rowKey: record.rowKey,
    type: record.type,
    changes: record.changes,
    modified: record.modified,
  };
}

/** Holds the executor at this change. The session-expired and account-refused pauses are reported once, here. */
async function holdAt(ctx: OutboxContext, reason: PauseReason, detail: string): Promise<void> {
  const newlyPaused = ctx.gate.close(reason);
  if (newlyPaused && reason === "session-expired") {
    console.warn("offline sync paused: session expired; changes stay in the outbox", { change: detail });
    ctx.emit({ type: "session-expired" });
    ctx.onSessionExpired();
  }
  if (newlyPaused && reason === "account-refused") {
    console.warn("offline sync paused: account refused; the app decides what to discard", { change: detail });
  }
  await ctx.gate.wait();
}

/** Whether the app's `isRetryable` says a failure is transient. A predicate that throws is an app bug; the change is kept (and
 *  retried, with the error logged) rather than discarded, because a discard is the one outcome that loses the change. */
function appSaysRetryable(isRetryable: (err: unknown) => boolean, err: unknown, record: ChangeRecord): boolean {
  try {
    return isRetryable(err);
  } catch (predicateError) {
    console.error("isRetryable threw; the change is kept and retried, not discarded", {
      change: record.description,
      error: errorText(predicateError),
    });
    return true;
  }
}

/** A transient failure: the change stays queued, and the library retries it with backoff. */
function transientFailure(record: ChangeRecord, reason: string): TransientSendError {
  console.warn("offline change hit a transient server failure; it stays queued and is retried", { change: record.description, error: reason });
  return new TransientSendError(reason);
}

/** Runs one server call and classifies a failure, in this order:
 *  1. a network failure: rethrown, so the outbox retries it;
 *  2. `isRetryable(err)` (when the app configured it): transient, retried as in 1;
 *  3. a session that has expired: the kit pauses. The change waits at the gate, unsent and with its retry count unchanged, and is
 *     sent again after resume();
 *  4. an account the server refuses: the kit pauses the same way and does not discard. The app decides;
 *  5. a conflict (for a versioned change): held for a person, and the change leaves the outbox without a discard;
 *  6. the default transient rule, only when `isRetryable` is not configured: a numeric status of 500 or more is retried;
 *  7. anything else is final: the change is recorded as discarded with the server's reason, the user is told which change it
 *     was, and the outbox moves on.
 *  Returns the server's answer. */
export async function sendChange(
  ctx: OutboxContext,
  record: ChangeRecord,
  send: () => Promise<unknown>,
  conflict?: ConflictHandling,
): Promise<unknown> {
  for (;;) {
    if (ctx.isAbandoned(record.id)) throw new NonRetriableError("discarded before it was sent");
    let result: unknown;
    try {
      result = await send();
    } catch (err) {
      if (isNetworkFailure(err)) throw err;
      const reason = errorText(err);
      if (ctx.isRetryable !== undefined && appSaysRetryable(ctx.isRetryable, err, record)) {
        throw transientFailure(record, reason);
      }
      if (ctx.isSessionExpired(err)) {
        await holdAt(ctx, "session-expired", record.description);
        continue;
      }
      const refused = ctx.isAccountRefused(err);
      if (refused !== null) {
        ctx.setAccountRefused(refused);
        ctx.emit({ type: "account-refused", reason: refused });
        await holdAt(ctx, "account-refused", record.description);
        continue;
      }
      const info = conflict === undefined ? null : conflict.classify(err);
      if (conflict !== undefined && info !== null) {
        await conflict.hold(info);
        throw new NonRetriableError(`held as a conflict (${info.reason})`);
      }
      if (ctx.isRetryable === undefined && defaultIsRetryable(err)) throw transientFailure(record, reason);
      console.warn("offline change refused by server", { change: record.description, error: reason });
      try {
        await ctx.discarded.record([discardedEntryOf(record, reason, new Date().toISOString(), ctx.ownerId)]);
      } catch (err) {
        // Detached by a concurrent stopSync(): recording is a no-op there. Any other failure (e.g. quota) is logged; the refusal is still reported as discarded.
        console.error("could not record a refused change in the discarded list", { change: record.description, error: errorText(err) });
      }
      ctx.emit({ type: "discarded", description: record.description, reason });
      throw new NonRetriableError(reason);
    }
    ctx.emit({ type: "synced", description: record.description });
    ctx.setLastSyncAt(new Date().toISOString());
    return result;
  }
}

/** The metadata queueChange stored with a transaction, read with checks: it is written by the kit, but it is stored data. */
function metadataString(tx: OutboxTransaction, key: string): string | undefined {
  const value: unknown = tx.metadata?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new NonRetriableError(`offline change has malformed metadata "${key}"`);
  return value;
}

/** The resolution this change carries, if a person resolved a conflict to produce it. A `conflictId` without a resolution is the
 *  bookkeeping of a retry; it is not sent to the server. */
function resolutionParams(tx: OutboxTransaction): { resolution?: "mine" | "merged"; conflictId?: string } {
  const kind = metadataString(tx, "resolution");
  if (kind === undefined) return {};
  const conflictId = metadataString(tx, "conflictId");
  if ((kind !== "mine" && kind !== "merged") || conflictId === undefined) {
    throw new NonRetriableError("offline change has a malformed resolution");
  }
  return { resolution: kind, conflictId };
}

/** The version a successful versioned send reports. A send that does not report one is a bug: the server applied the change, so
 *  it is not retried (the server would replay the same answer). */
function versionOfResult(result: unknown, mutationName: string): RowVersion | null {
  if (typeof result === "object" && result !== null && "version" in result) {
    const version = result.version;
    if (version === null) return null;
    if (typeof version === "string" || typeof version === "number") return version;
  }
  console.error("versioned mutation did not return { version }; its version is not recorded", { mutation: mutationName });
  throw new NonRetriableError(`versioned mutation ${mutationName} must return { version } from send`);
}

/** The mutationFn for each named mutation. The stored transaction carries the change; `send` makes the server call with
 *  the transaction's idempotency key and device time. Nothing is sent while the gate is closed or for a change that was
 *  discarded. A versioned change is checked against the held conflicts first, then sent with the version the device last had
 *  for its row. */
export function createMutationFns(ctx: OutboxContext): Record<string, OfflineMutationFn> {
  const fns: Record<string, OfflineMutationFn> = {};
  for (const [name, def] of Object.entries(ctx.mutations)) {
    fns[name] = async ({ transaction, idempotencyKey }: MutationParams) => {
      await ctx.gate.wait();
      if (ctx.isAbandoned(transaction.id)) throw new NonRetriableError("discarded before it was sent");
      const mutation = onlyMutation(transaction);
      const deviceAt = deviceAtOf(transaction);
      const description = describeOrDrop(name, def, mutation);
      const tagged = resolutionParams(transaction);
      const versioning = ctx.versioning;
      const record: ChangeRecord = {
        id: transaction.id,
        description,
        mutationName: name,
        collection: def.collection,
        rowKey: String(mutation.key),
        type: mutation.type,
        changes: mutation.changes,
        modified: mutation.modified,
      };

      if (versioning === undefined || !versioning.versionedCollections.has(def.collection)) {
        await sendChange(ctx, record, () => def.send({ mutation, idempotencyKey, deviceAt, expectedVersion: undefined, ...tagged }));
        ctx.refreshCollection(def.collection);
        return;
      }

      const rowKey = record.rowKey;
      const step: HeldStep = {
        txId: transaction.id,
        mutationName: name,
        collection: def.collection,
        rowKey,
        key: mutation.key,
        type: mutation.type,
        changes: mutation.changes,
        modified: mutation.modified,
        original: mutation.original,
        description,
        deviceAt,
      };

      // An open conflict for this row: the change joins it, and nothing is sent on top of the unresolved record.
      const held = versioning.holds.heldFor(def.collection, rowKey);
      if (held !== undefined) {
        await versioning.holds.append(held.id, step);
        throw new NonRetriableError(`held: row ${rowKey} in ${def.collection} has an open conflict`);
      }

      const isInsert = mutation.type === "insert";
      const expectedVersion = isInsert ? undefined : versioning.versions.get(def.collection, rowKey);
      const result = await sendChange(
        ctx,
        record,
        () => {
          if (!isInsert && expectedVersion === undefined) {
            throw new Error(`no server version is known for row ${rowKey} in ${def.collection}; load the list again before changing it`);
          }
          return def.send({ mutation, idempotencyKey, deviceAt, expectedVersion, ...tagged });
        },
        {
          classify: versioning.isConflict,
          hold: async (info) => {
            const conflict: HeldConflict = {
              id: transaction.id,
              mutationName: name,
              collection: def.collection,
              rowKey,
              description,
              deviceAt,
              baseVersion: baseVersionOf(transaction),
              mine: { changes: mutation.changes, modified: mutation.modified },
              theirs: info.reason === "deleted" ? null : { row: info.serverRow ?? null, version: info.serverVersion ?? null },
              reason: info.reason,
              lockedBy: info.lockedBy ?? null,
              heldAt: new Date().toISOString(),
              steps: [step],
              resolving: null,
            };
            await versioning.holds.hold(conflict);
            ctx.emit({ type: "conflict", conflict });
            ctx.refreshCollection(def.collection);
          },
        },
      );

      const version = versionOfResult(result, name);
      if (version === null) versioning.versions.remove(def.collection, rowKey);
      else versioning.versions.set(def.collection, rowKey, version);
      ctx.refreshCollection(def.collection);
    };
  }
  return fns;
}

/** The record a refusal or a discard keeps for one waiting change: its values and where it belongs. */
export function changeRecordOf(ctx: OutboxContext, tx: OfflineTransaction): ChangeRecord {
  const pending = toPendingChange(ctx, tx);
  const mutation = tx.mutations[0];
  if (tx.mutations.length !== 1 || mutation === undefined) throw new Error(`offline transaction ${tx.id} has no single change`);
  return {
    id: tx.id,
    description: pending.description,
    mutationName: tx.mutationFnName,
    collection: pending.collection,
    rowKey: pending.rowKey,
    type: mutation.type,
    changes: mutation.changes,
    modified: mutation.modified,
  };
}

/** The base version queueChange recorded for the change, kept on the held conflict for display. */
function baseVersionOf(tx: OutboxTransaction): RowVersion | undefined {
  const value: unknown = tx.metadata?.baseVersion;
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

/** A describe() that throws is a bug in the app, not a server answer. The change cannot be shown or sent meaningfully,
 *  so it is dropped with the reason logged, rather than retried forever. */
function describeOrDrop(name: string, def: MutationDef<string, object>, mutation: MutationView<object>): string {
  try {
    return def.describe(mutation);
  } catch (err) {
    console.error("offline change cannot be described; dropping it", { mutation: name, error: errorText(err) });
    throw new NonRetriableError(`cannot describe ${name}: ${errorText(err)}`);
  }
}

/** The status-page view of one stored transaction. Throws on a transaction this build cannot describe. */
export function toPendingChange(ctx: OutboxContext, tx: OfflineTransaction): PendingChange {
  const mutation = tx.mutations[0];
  if (tx.mutations.length !== 1 || mutation === undefined) {
    throw new Error(`offline transaction ${tx.id} has ${tx.mutations.length} changes`);
  }
  const def = ctx.mutations[tx.mutationFnName];
  if (def === undefined) throw new Error(`offline transaction ${tx.id} names unknown mutation ${tx.mutationFnName}`);
  const deviceAt = tx.metadata?.deviceAt;
  if (typeof deviceAt !== "string") throw new Error(`offline transaction ${tx.id} has no device time`);
  const collection = ctx.registry.collectionNameById.get(mutation.collection.id);
  if (collection === undefined) throw new Error(`offline transaction ${tx.id} is for unregistered collection ${mutation.collection.id}`);
  return {
    id: tx.id,
    mutationFnName: tx.mutationFnName,
    description: def.describe(mutation),
    collection,
    rowKey: String(mutation.key),
    deviceAt,
    createdAt: tx.createdAt.toISOString(),
    state: tx.retryCount > 0 ? "retrying" : "queued",
    lastError: tx.lastError?.message ?? null,
  };
}

/** Re-reads the stored outbox into the snapshot. A transaction that cannot be read makes the whole read fail, and the
 *  caller keeps the last good snapshot. */
export async function publishOutbox(ctx: OutboxContext, executor: OfflineExecutor): Promise<void> {
  const stored = await executor.peekOutbox();
  const pending = sortOutbox(stored.map((tx) => toPendingChange(ctx, tx)));
  ctx.snapshot.set({ pending, discarded: ctx.discarded.readFor(ctx.ownerId) });
}
