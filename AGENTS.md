# AGENTS.md: working with @mercstudio/offline-kit

Guidance for an LLM coding agent that changes an app which uses this package. Read it before you change any offline
code. The package itself is documented in `README.md`, `docs/ARCHITECTURE.md`, `docs/SERVER_CONTRACT.md` and
`docs/RECIPES.md`. Do not edit the package from inside an app. If the kit needs a change, stop and report it.

## Rules

Each rule is a check you can make by reading the diff.

1. Never call a server function that changes state from a screen that works offline. Queue the change with
   `kit.queueChange(name, apply)`.
2. Never write to a collection outside `queueChange`. Inside `apply` it is correct: the optimistic change is inside
   the `apply` callback, which the kit runs during `queueChange`.
3. Every server function that changes state takes `idempotencyKey` and `deviceAt`, validates `deviceAt` with
   `validateDeviceAt`, and runs its change inside `applyIdempotent`, in the same database transaction.
4. A network failure and a transient server failure (a 5xx, 408, 429 or gateway error) are retried by the kit and never
   discarded. Configure `isRetryable` in the kit for the app's errors. Without it, only a numeric `status` or `statusCode`
   of 500 or more is transient. A server refusal is final. Throw a refusal as an error with a readable message. Do not
   catch a network failure inside `send` to avoid the retry. On a versioned collection, a conflict is held for a person
   (rule 16), not discarded: throw `ConflictError` for it.
5. Bump `schemaVersion` when the shape of a collection's row changes. Do not bump it for a new collection.
6. Handle `kit.collections === null` before reading a collection. Hooks return null until `start()` has finished.
7. Import the core and React entries only in browser code, after mount. Import `@mercstudio/offline-kit/server` only on
   the server. Never import the core or React entry on the server.
8. Choose the clear before the server sign-out. With nothing waiting (`status.pendingCount === 0` and no held conflicts and `status.ownerMismatch === null`), call
   `await kit.clearLocalData()`. With changes waiting, call `await kit.clearReadCopy()` and keep them. Call
   `kit.discardWaiting(reason)` and then `clearLocalData()` only when the user has chosen "discard unsynced changes". On a page
   where no kit is running (a sign-in page), `clearOfflineData(appId)` is the same removal, keyed by the app id. Never call
   `clearLocalData()` on an ordinary sign-out with changes waiting. Call `kit.announceSignedOut()` after the server sign-out
   succeeds.
9. Never add a passphrase to the bundle and call it encryption. A key that ships in the bundle protects nothing. Pass
   `outboxPassphrase` only when the user supplies it at run time.
10. Never cache `/_serverFn/*` or `/api/*` in the service worker. Those responses carry live, per-user data.
11. Never rename a collection key or a mutation key while changes may be queued. Both are stored in the outbox.
12. Never give `describe` a body that can throw. It runs for every queued change when the status page reads the outbox.
13. Pass a stable `account` object to `OfflineProvider`. A new object each render re-runs its effect.
14. Run the tests with one worker: `pnpm test` in the package. Never start two test commands at once, and never run a
    suite with its default parallelism on the development machine.
15. Install the peer versions in the package's peer list. The three TanStack DB packages are exact release candidates; do
    not change them without re-running the browser checks in `docs/ARCHITECTURE.md`.
16. A mutation on a versioned collection (one whose `defineCollection` has `versionOf`) is declared with `true` as the third
    type argument, and its server call returns `{ version }` (`null` for a delete). The compiler checks both.
17. Never resolve a conflict in code on the user's behalf. `kit.conflicts.resolve` is called only from a handler for the
    person's own choice (keep mine, keep theirs, merge by hand, retry for a lock).
18. A versioned server function makes its version check in the row's own UPDATE (`WHERE ... AND version = ?`), then calls
    `assertExpectedVersion` when no row changed. Never read the row, compare in code, then write.
19. Pass the stable owner id to `start({ ownerId })` (the user, or the user and tenant): `OfflineProvider` takes `ownerId`. Never
    pass a different owner for the same device without first handling `ownerMismatch`. Never guess an owner.
20. Handle `owner-mismatch` (show the decision before any list), `queue-failed` (tell the user the change was not saved, and
    read `quota`), `account-refused` (show `status.accountRefused`; the kit does not discard) and `session-expired` (after sign-in, call
    `kit.resume()`). Do not call `resume()` after an account refusal unless the account can sync again.
21. Do not drop the promise from `queueChange`: it rejects when the change cannot be saved. A rejection is not a reason to
    retry the change; the kit has rolled it back.

## Decision table: is this change safe to queue offline?

Queueing is safe when the device can apply the change to its own copy, and the server can accept the change later
without a human deciding something the device cannot see. Otherwise make the change online-only.

| Change | Queue offline? | Why |
| --- | --- | --- |
| Work-order status move by the assigned user | Yes | The device holds the row. Last-writer-wins is acceptable for one user's status. |
| Check-in or check-out with a device time | Yes | The server records the device time and its own receive time. |
| Adding a note or comment | Yes | Append-only. Nothing is overwritten. |
| QR scan that moves state | Yes, if the server rule accepts a replay as a no-op | A rejected scan appears in the discarded list with the reason. |
| Approve or reject a request | No | The approver's authority and the request's current state are server state. A queued approval can apply to a request that changed meanwhile. |
| Payment, refund, invoice adjustment | No | Double application, balance races. |
| Stock issue, receipt or adjustment | No | A replayed quantity overwrites a count someone else changed. |
| Edit under a lock another user holds | No | The lock is server state the device cannot see. |
| Role, permission or user management | No | Security-sensitive and needs the current policy. |
| Delete of a shared record | No | The record may be in use by someone else. |
| Anything that sends email, SMS or calls an external system | No | A replay can send twice unless the external system dedupes. |
| Upload of a large file | No | The whole payload is stored in IndexedDB until it is sent. |

When the table does not decide it, make the change online-only and say why in the PR description.

## Steps for the two common tasks

**Add a collection.** (`docs/RECIPES.md`, "Add a collection")
1. Add `defineCollection<Row>({ id, getKey, load })` to the `collections` object, with a new key. Add `versionOf` only if
   its changes must be checked against the server's version (`docs/RECIPES.md`, "Make a collection versioned").
2. Make `load()` return rows of exactly the row type.
3. Read it with `useLiveQuery` after the `useOfflineCollections(kit)` null check.
4. Bump `schemaVersion` only if other persisted collections change shape.
5. Run `pnpm typecheck` and `pnpm test`.

**Add an offline mutation.** (`docs/RECIPES.md`, "Add an offline mutation")
1. Server: the function takes `idempotencyKey` and `deviceAt`; it validates the device time; the change runs in
   `applyIdempotent` in the same transaction; the audit record stores the device time and the key.
2. Client: add `defineMutation<"collection", Row>({ collection, describe, send })` to `mutations`, with a new key. `send`
   passes `idempotencyKey`, `deviceAt` and `expectedVersion` through unchanged. On a versioned collection, use
   `defineMutation<"collection", Row, true>` and return the server's `{ version }`.
3. Screen: `kit.queueChange("<key>", () => kit.collections?.<name>.update(id, (draft) => { ... }))`.
4. Do not call the server function from the screen.
5. Run `pnpm typecheck` and `pnpm test`. Then check the change in a browser (see the checklist in `docs/ARCHITECTURE.md`).

## Common mistakes and their symptoms

| Mistake | Symptom |
| --- | --- |
| The screen calls the server function directly | Offline, the action fails with "Failed to fetch". Online, it works, so the bug shows only in the field. |
| `collection.update` outside `queueChange` | The change is not queued and the kit never sees it, so it is not replayed. What the collection does with it depends on TanStack DB, not on the kit. |
| A collection key renamed with changes queued | The outbox cannot load the queued change ("Collection with id ... not found" from offline-transactions), so the start fails. |
| A mutation key renamed with changes queued | The status page stops updating ("could not read the offline outbox" in the console), and the queued change stays stuck. |
| Row shape changed, `schemaVersion` not bumped | Old saved rows reach the screen with missing fields. The UI shows blanks or `undefined`. |
| A collection read before `start()` has finished | "Cannot read properties of null" at first render. |
| Core or React entry imported on the server | Import or build errors, or browser packages pulled into the server bundle. |
| No `clearLocalData()` on sign-out | The next account on the device sees the previous account's rows and queued changes. |
| `clearLocalData()` on a sign-out with changes waiting | The waiting changes are deleted without the user's choice. Use `clearReadCopy()`, or discard after the user chooses. |
| `start()` with a new or empty owner id per render | Every start looks like another owner. With changes waiting, the device shows the decision screen on each start. |
| `ownerMismatch` ignored | The app shows an empty or spinning screen, because the collections are held until the decision. |
| `queueChange` promise ignored, or its rejection swallowed as "saved" | A change that could not be stored is silently missing from the outbox. Handle the rejection, and `queue-failed`. |
| `session-expired` not resumed after sign-in | Every queued change waits. The status page shows "paused", and nothing is sent. Call `kit.resume()` after sign-in. |
| `resume()` after `account-refused` without the account being able to sync | The refusal repeats and the kit pauses again. Discard with `discardWaiting(reason)` instead. |
| `start()` rejection ignored | The page shows a spinner forever. No `start-failed` event is handled. |
| `applyIdempotent` outside the change's transaction | After a crash, a change is applied twice or not at all. |
| `/api/*` or `/_serverFn/*` in the service worker's cache | Stale or other users' data appears offline. |
| `describe` throws for some change | The status page stops updating. The change is dropped with a logged error. |
| `isSessionExpired` matches a different message from the server's | An expired session is treated as a refusal. The change is discarded with the server's message, and the kit does not pause. |
| `discarded` event not shown to the user | A refused change disappears without explanation. |
| A server error during sync discards changes | The send fails with a 408, 429 or a 5xx that the kit cannot read as transient: `isRetryable` is not configured and the error has no numeric `status` or `statusCode` of 500 or more, or `isRetryable` returns false. The change is refused and listed as discarded. Configure `isRetryable` to retry these, and attach the status to the error. |
| A new account object each render to `OfflineProvider` | The effect re-runs on every render. Harmless but noisy. |
| A versioned mutation declared without `true` | Compile error in the kit's `mutations` (the send must return `{ version }`). If it is cast past the compiler, the version is not recorded and the next change to the row is refused with "no server version is known". |
| A versioned mutation's `send` returns no `{ version }` | The change is not retried, and "versioned mutation ... must return { version } from send" is logged. The row's version is not recorded. |
| The server checks the version in a separate read, not in the UPDATE | Two changes can both pass the check and the second overwrites the first without a conflict. Lost update. |
| `ConflictError` thrown but the client has no `isConflict` for the wire form | The conflict shows as a plain refusal ("discarded") with a generic message, not as a held conflict. Read the payload in `isConflict`. |
| A conflict is never shown in the UI | The row's later changes wait, unsent, behind the conflict, and nothing explains why. Render `useConflicts(kit)`. |
| Code calls `kit.conflicts.resolve` on a timer or for the server's data | A person's choice is replaced by the code's. Resolve only from a handler for the person's own choice. |
| `resolve` called while a change for the row is still in the outbox | It throws "still waiting to sync". Let the change sync or be held, then resolve again. |

## Verification

In the package (`/home/james/www/offline-kit` or its installed copy):

```bash
pnpm typecheck    # tsc --noEmit, covers src, test/types.ts and examples/minimal
pnpm test         # vitest run --maxWorkers=1
```

In the consuming app, run that app's own typecheck and tests. For any change to the offline path, also do the browser
checks in `docs/ARCHITECTURE.md`. The unit tests cannot cover OPFS, IndexedDB, Web Locks, BroadcastChannel or the
service worker.
