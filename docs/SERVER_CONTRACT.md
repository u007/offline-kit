# Server contract

The kit's replay is safe only if the server does five things: it accepts a change key, it records the key in the same
transaction as the change, it refuses a change that no longer applies, it checks the row version of a versioned change in
the same UPDATE, and it purges old keys. This document says how. The helpers are in `@mercstudio/offline-kit/server`.

## The stamp

Every server function that changes state takes two fields from the client, and one optional field.

| Field | Type | Set by | Meaning |
| --- | --- | --- | --- |
| `idempotencyKey` | string | the kit (queued changes), or `newChangeStamp()` (online calls) | A random UUID per user action. The same key on a retry means the same change. |
| `deviceAt` | string, ISO-8601 UTC | the kit's `queueChange`, or `newChangeStamp()` | The device clock when the user acted. Stored in the audit record. Not trusted for ordering. |
| `expectedUpdatedAt` | string, optional | the screen, via `newChangeStamp(updatedAt)` | The row version the screen loaded. Online calls only. |

Queued changes on an unversioned collection carry no version, so their replay is last-writer-wins. A queued change on a
versioned collection also carries `expectedVersion`, the row version the device was based on (see "Versioned changes").
Use `expectedUpdatedAt` on online calls, where the screen can show a conflict to the user.

The `ChangeStamp` type is exported from both `@mercstudio/offline-kit` and `@mercstudio/offline-kit/server`.

## The handler

A state-changing server function does this, in this order:

1. Authenticate the request and resolve the user and tenant. A request without a valid session returns the error the
   app's `isSessionExpired` predicate recognises. The kit pauses sends on that error and keeps the change (see "Signals the
   kit reads").
2. Validate the device time with `validateDeviceAt(deviceAt, new Date(), { maxAgeMs, maxAheadMs })`. Choose the bounds for
   the app. A device time outside them means a broken clock or a stale queue; refuse it with a clear message.
3. Open a database transaction.
4. Call `applyIdempotent(store, { scope, key, action }, run)`, with `scope` the tenant, `key` the `idempotencyKey`, and
   `action` the mutation name. `run` makes the change and returns a JSON object: the result the client receives.
5. Commit. If `run` throws, the transaction rolls back, and the key rolls back with it.

The example is a sketch. `requireSession`, `db`, `tx`, `idempotencyStoreFor` and `stampDetail` are the app's own code.

```ts
import { applyIdempotent, validateDeviceAt } from "@mercstudio/offline-kit/server";

export async function changeStatus(input: { woNo: string; to: string; idempotencyKey: string; deviceAt: string }) {
  const session = await requireSession(); // throws "Not signed in." when there is none
  validateDeviceAt(input.deviceAt, new Date(), { maxAgeMs: 7 * DAY_MS, maxAheadMs: 5 * 60_000 });
  return db.transaction(async (tx) => {
    const store = idempotencyStoreFor(tx); // your IdempotencyStore, bound to this transaction
    const outcome = await applyIdempotent(store, { scope: session.orgId, key: input.idempotencyKey, action: "wo.updateStatus" }, async () => {
      const wo = await tx.findWorkOrder(input.woNo, session.orgId);
      if (wo.status === "Closed") throw new Error("Work order is closed."); // a refusal: the change is discarded
      await tx.updateWorkOrder(wo.id, { status: input.to, auditDetail: stampDetail(input) });
      return { woNo: input.woNo, status: input.to };
    });
    return outcome.result;
  });
}
```

`applyIdempotent` returns `{ outcome: "applied" | "replayed", result }`. A replay returns the stored result and runs
nothing, so the client sees the same answer it got the first time.

Throw an error from `run` to refuse the change. The message is shown to the user in the discarded list, so write it for
a person.

## Versioned changes

A collection with `versionOf` on the client is versioned. Its server functions must do four things in addition to the
handler above:

1. Take `expectedVersion` (a string or an integer, or absent for an insert) and pass it through the change, as the kit sends it.
2. Make the version check in the row's own UPDATE: `WHERE id = ? AND version = ?` (for example `WHERE woNo = ? AND updated_at = ?`).
   Do not read the row, compare in code, and then update: a write can land between the two.
3. When the UPDATE changes no row, read the row and call `assertExpectedVersion(current, expectedVersion, row)`. It throws a
   `ConflictError` with reason `changed` (the row's version differs) or `deleted` (the row is gone). The read and the UPDATE
   run in the same transaction.
4. Return the row's new version, as `{ version }`. Return `{ version: null }` for a delete. The client records it for the next
   change to the row. A change that returns no version is a bug the kit refuses.

```ts
import { ConflictError, assertExpectedVersion } from "@mercstudio/offline-kit/server";

export async function changeStatus(input: {
  woNo: string;
  to: string;
  idempotencyKey: string;
  deviceAt: string;
  expectedVersion?: string;
  resolution?: "mine" | "merged";
  conflictId?: string;
}) {
  const session = await requireSession(); // throws "Not signed in." when there is none
  validateDeviceAt(input.deviceAt, new Date(), { maxAgeMs: 7 * DAY_MS, maxAheadMs: 5 * 60_000 });
  return db.transaction(async (tx) => {
    const store = idempotencyStoreFor(tx);
    const outcome = await applyIdempotent(store, { scope: session.orgId, key: input.idempotencyKey, action: "wo.updateStatus" }, async () => {
      const nowVersion = new Date().toISOString();
      const updated = await tx.updateWorkOrderIf(input.woNo, session.orgId, { version: input.expectedVersion }, { status: input.to, updatedAt: nowVersion });
      if (updated === 0) {
        const current = await tx.findWorkOrder(input.woNo, session.orgId);
        assertExpectedVersion(current?.updatedAt, input.expectedVersion, current); // throws ConflictError "changed" or "deleted"
        throw new Error("Work order is closed."); // a refusal the row's version does not explain
      }
      await tx.writeAudit({ woNo: input.woNo, deviceAt: input.deviceAt, key: input.idempotencyKey, resolution: input.resolution, conflictId: input.conflictId });
      return { version: nowVersion };
    });
    return outcome.result;
  });
}
```

The example is a sketch. `tx.updateWorkOrderIf` runs `UPDATE ... WHERE wo_no = ? AND org_id = ? AND updated_at = ?` and returns the
number of rows changed. `resolution` and `conflictId` are sent by the kit on the first change after a person resolved a
conflict. Log them in the audit record. (`expectedVersion` is `undefined` for an insert: skip the condition then.)

A conflict for a lock. When the row is locked by another user, throw the lock as a conflict, so the person can retry or keep theirs:

```ts
if (lock !== null && lock.userId !== session.userId) {
  throw new ConflictError({ reason: "locked", lockedBy: lock.userName, serverRow: wo, serverVersion: wo.updatedAt });
}
```

### Carrying a conflict over JSON

A server function's error may lose its fields in transit. Then the client cannot read a `ConflictError` from the error. Send
the payload instead and read it in the client's `isConflict`:

- `err.toConflictPayload()` returns the JSON form: `{ code: "OFFLINE_CONFLICT", reason, message, serverRow?, serverVersion?, lockedBy? }`.
- `conflictFromPayload(json)` reads it back. It returns `null` for a value that is not a payload and throws for a malformed one.
  It is exported from the browser entry as well (`@mercstudio/offline-kit`), with `CONFLICT_CODE`, so `isConflict` can use it there.
- The kit's default `isConflict` recognises a `ConflictError` instance, or an object whose top level has `code: "OFFLINE_CONFLICT"`.
  An app that receives the payload through a JSON response passes its own `isConflict`, for example
  `(err) => conflictFromPayload(readPayload(err))`.

## Signals the kit reads

A server function can answer a change in four ways. The kit treats each one differently, and the answer must be one the
client can tell apart:

| Server answer | How the client recognises it | What the kit does | Who decides next |
| --- | --- | --- | --- |
| The change is applied | the call resolves; for a versioned collection, `{ version }` | the change leaves the outbox; the row's version is recorded | nobody |
| Network failure | a browser fetch failure (`isNetworkFailure`) | the change stays in the outbox and is retried with backoff | the kit |
| Transient failure (a 5xx such as 503 or 504, 408, 429, or a gateway error) | `isRetryable(err)` returns true; with no `isRetryable` configured, a numeric `status` or `statusCode` of 500 or more | the change stays in the outbox and is retried with backoff, never discarded. Later changes wait behind it | the kit |
| Session ended (no valid session) | `isSessionExpired(err)` returns true | the kit pauses (`session-expired`); the change stays in the outbox, unsent, with its retry count unchanged | the app signs in, then calls `resume()` |
| Account can no longer sync (for example deactivated) | `isAccountRefused(err)` returns a reason string | the kit pauses (`account-refused`); the change stays in the outbox, unsent | the app calls `discardWaiting(reason)` |
| Versioned row changed, deleted or locked since the device loaded it | `isConflict(err)` returns the conflict (`ConflictError` or the payload) | the change is held as a conflict; not sent again on its own | a person, through `conflicts.resolve` |
| Any other refusal (validation, a business rule) | none of the above | the change is discarded with the server's message, and its values are kept in the discarded list | nobody |

### Transient or final

Say which one a failure is. The kit cannot tell from the message:

- Return a 5xx, 408 or 429 only for a failure that may pass: overload, a restart, a timeout, a gateway that could not reach the
  app. The kit retries it with no limit, so a 500 for a bug that never passes stops the outbox (the change is retried
  forever and so is every change behind it).
- Return a 4xx for a refusal: a validation error, a missing record, a business rule. The kit discards it with the message.
- A 504 can come after the server has applied the change. A retry is then safe because it carries the same idempotency key,
  and `applyIdempotent` replays the stored result instead of applying the change again. Do not rely on a 504 meaning "not
  applied".
- The client's `isRetryable` sees the thrown error. Attach the HTTP status to it (`status` or `statusCode`, a number), or the
  kit cannot tell a transient failure from a refusal when `isRetryable` is not configured.

Make the answers distinct on the server. In particular:

- Return the session error only when there is no valid session. A permission refusal for a valid session is a refusal, not
  a session end: the kit would otherwise pause every queued change until the user signs in.
- Return the account refusal only when the account cannot sync at all. A single record the user may not edit is a refusal.
- Return a conflict only for a versioned change whose row is no longer the version the device sent, or is locked by someone
  else. Do not use a conflict for "the row does not exist" on an insert; that is a refusal.

Keep the messages the client matches on stable. A changed message silently changes the answer: the session predicate
then fails to match and an expired session is discarded as a refusal.

## The store

`applyIdempotent` needs an `IdempotencyStore` with three methods. All three run inside the caller's transaction.

```ts
interface IdempotencyStore {
  find(scope: string, key: string): Promise<StoredKey | null>;
  reserve(scope: string, key: string, action: string): Promise<boolean>;
  complete(scope: string, key: string, result: JsonValue): Promise<void>;
}
```

- `find` returns a key only after `complete` has run for it.
- `reserve` inserts the key with no result yet. It returns `false` when the key already exists and must not throw for that
  case. In Postgres use `INSERT ... ON CONFLICT DO NOTHING` and check the row count.
- `complete` stores the result of the key this transaction reserved.

Why `reserve` comes first. A client retries after a dropped response, while the first request may still be running. The
second request's `reserve` waits on the first one's uncommitted row. When the first commits, the second gets `false`, reads
the committed result, and replays it. If the key were recorded only after `run`, the second request would fail on the
unique key, and the client would read that as a refusal and discard a change the server had applied.

`InMemoryIdempotencyStore` implements the interface for tests. It has a `transaction` method that undoes the keys if a
function throws. It does not model concurrency and is not for production.

## Table sketches

These are sketches. Adapt the names and types to the app's schema and migration tool. Nothing here is generated by the kit.

### Drizzle with SQLite (libSQL / Turso)

```ts
import { index, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const idempotencyKeys = sqliteTable(
  "idempotency_keys",
  {
    scope: text("scope").notNull(),
    key: text("key").notNull(),
    action: text("action").notNull(),
    /** JSON text. Empty string while the key is reserved and not yet complete. */
    result: text("result").notNull(),
    /** ISO-8601 UTC. Used by the purge. */
    createdAt: text("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.key] }), index("idempotency_keys_created_at").on(t.createdAt)],
);
```

The `IdempotencyStore` for this table reads a row whose `result` is empty as not complete, so `find` returns `null` for
it. `reserve` uses `insert(...).onConflictDoNothing()` and returns whether a row was inserted.

### Postgres

```sql
CREATE TABLE idempotency_keys (
  scope      text        NOT NULL,
  key        text        NOT NULL,
  action     text        NOT NULL,
  result     jsonb,                 -- NULL while reserved
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);
CREATE INDEX idempotency_keys_created_at ON idempotency_keys (created_at);
```

`reserve` is `INSERT ... ON CONFLICT (scope, key) DO NOTHING`. `find` selects rows where `result IS NOT NULL`. `complete` is an
`UPDATE` that sets `result`.

## Retention and purge

A key only has to outlive the longest time a client might still retry the change. The outbox has no expiry, so a change
that has been queued for a long time can still arrive. Pick the retention to match the longest offline period the app
allows, and document it.

- Delete keys older than the retention, in batches, from a scheduled job. Do not delete keys for changes that a client may
  still send.
- If a key is purged and the same change then arrives, it runs again. The retention is therefore a safety margin, not a
  guarantee.
- The device-time bound in `validateDeviceAt` (`maxAgeMs`) should be no longer than the retention. A change older than the
  bound is refused before it reaches the key table.

## Checklist for each state-changing function

- [ ] It takes `idempotencyKey` and `deviceAt` and passes them through unchanged.
- [ ] It calls `validateDeviceAt` before any write.
- [ ] Its change runs inside `applyIdempotent`, inside the same transaction.
- [ ] Its audit record stores the device time and the key.
- [ ] A refusal is a thrown error with a message a person can read.
- [ ] The mutation name passed as `action` is the same string as the key in the client's `mutations` object.
- [ ] For a versioned collection: it takes `expectedVersion`, makes the check in its UPDATE, and calls `assertExpectedVersion` when no row changed.
- [ ] For a versioned collection: it returns `{ version }` (`null` for a delete), and the client mutation is declared with `true`.
- [ ] It accepts the optional `resolution` and `conflictId` and writes them to the audit record.
- [ ] A lock held by another user is thrown as `ConflictError` with reason `locked`, not as a plain refusal.
