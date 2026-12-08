# Architecture

This is how the kit moves data between the server, the page and the device. The file and function names are in `src/`.

## Moving parts

```
 App code                       Kit (src/)                              Device / server
 ────────                       ──────────                              ───────────────
 screens  ── useLiveQuery ───▶ collections.ts ── TanStack DB ───────▶ OPFS  <appId>-offline.sqlite
   │                             (persisted query collections)           (WA-SQLite, read by the page)
   │                                  ▲   │ refresh on start and        
   │                                  │   │ after each synced change   
   │                                  │   ▼                             
   │                              load()  (your server read) ─────────▶ server
   │
   └── queueChange(name, apply) ─▶ outbox.ts ── executor ──────────────▶ IndexedDB <appId>-outbox
                                     (offline-transactions)              (one row per queued change)
                                          │ replay, FIFO, retry
                                          ▼
                                   mutation.send(...) ───────────────▶ server (applyIdempotent)
```

| File | Role |
| --- | --- |
| `kit.ts` | `createOfflineKit`. Owns the state for one app in a closure: the executor, the storage handles, the status, the wipe channel. |
| `define.ts` | `defineCollection`, `defineMutation`. The types that flow into the kit. |
| `registry.ts` | Checks the configuration when the kit is created. Derives every device-side name from `appId`. |
| `collections.ts` | Builds the persisted query collections and keeps saved rows when the server cannot be reached. |
| `persistence.ts` | Opens the OPFS database through `@tanstack/browser-db-sqlite-persistence` (dynamic import). |
| `outbox.ts` | Sends one queued change, classifies failures, holds conflicts, builds the status snapshot. |
| `retry.ts` | `TransientSendError`, the default transient rule (numeric status 500 or more), and the library's `shouldRetry` hook. |
| `conflict-payload.ts` | Pure, shared by both entries: `CONFLICT_CODE`, `ConflictPayload`, `conflictFromPayload`. |
| `conflict.ts` | Shared with the server: `RowVersion`, `ConflictError`, its JSON payload, `assertExpectedVersion`, the default conflict classifier. No browser imports. |
| `conflict-plan.ts` | Pure: the held-conflict record, and `planResolution`, which turns a person's choice into the changes to queue again. |
| `conflict-hold.ts` | The hold rule: a row with an open conflict takes its later changes as steps. Keeps a synchronous cache for replay. |
| `conflict-store.ts` | IndexedDB database `<appId>-conflicts`: the `held` and `discarded` stores, and in-memory stores for tests. |
| `conflict-reconcile.ts` | Pure: the start-up decision for a conflict whose resolution was interrupted (`resolving` mark). |
| `row-versions.ts` | The device's server version per versioned row, kept in localStorage, with a sequence guard on refreshes. |
| `outbox-model.ts` | Pure: replay order, per-row markers, the discarded-change type and the trim rule. |
| `outbox-storage.ts` | The IndexedDB store for the outbox. Closable, optionally encrypted. |
| `discarded-list.ts` | The discarded-change list: an in-memory cache over the `discarded` store in IndexedDB. Keeps each change's values and its owner. |
| `local-data.ts` | The removal lists shared by `clearLocalData()`, `clearReadCopy()` and `clearOfflineData(appId)`. |
| `discard.ts` | Pure: the discard plan (which changes and conflicts go, and the entries that keep their values). |
| `queue-failure.ts` | Pure: the `queue-failed` event, with the quota flag. |
| `pause.ts` | Pure: the send gate (`open`, `starting`, `session-expired`, `account-refused`). |
| `owner.ts` | Pure decision for the owner check, and the owner record in localStorage. |
| `collection-times.ts` | Last-loaded time per collection, in localStorage. |
| `refresh.ts` | Debounced, per-collection refresh after a synced change. |
| `storage-estimate.ts`, `storage-error.ts` | `navigator.storage` estimate and persistence; the quota-error check. |
| `remembered-account.ts`, `local-store.ts` | localStorage: the remembered account. |
| `wipe.ts` | Removes IndexedDB and OPFS entries, with busy retries, and runs the multi-tab wipe channel. |
| `service-worker.ts`, `sw-template.js` | Registers the worker; the worker serves the shell and signed-in pages offline. |
| `status.ts`, `store.ts` | The status object and the small subscribable store under it. |
| `network.ts` | `isNetworkFailure`, `loadOrOffline`. |
| `stamp.ts` | `newChangeStamp`, the change key and device time. |
| `crypto.ts` | AES-GCM helpers used by the outbox when a passphrase is set. |
| `react/index.tsx` | The provider and the hooks. |
| `server/index.ts` | `applyIdempotent`, `validateDeviceAt`, the store interface and an in-memory store. |

## Where state lives on the device

| State | Where | `clearReadCopy()` | `clearLocalData()` |
| --- | --- | --- | --- |
| Saved rows of each collection | OPFS file `<appId>-offline.sqlite` (and `.ahp-*` VFS directories) | removed | removed |
| Queued changes (the outbox) | IndexedDB `<appId>-outbox`, store `transactions` | kept | removed |
| Held conflicts (device values, server row) | IndexedDB `<appId>-conflicts`, store `held` | kept | removed |
| Discarded changes, with their values | IndexedDB `<appId>-conflicts`, store `discarded` | kept | removed |
| Owner of the waiting data | localStorage `<appId>.owner` | kept | removed |
| Server version per versioned row | localStorage `<appId>.rowVersions` | removed | removed |
| Last-loaded time per collection | localStorage `<appId>.loadedAt` | removed | removed |
| Remembered account | localStorage `<appId>.lastAccount` | removed | removed |
| Signed-in page HTML | Cache Storage `<appId>-pages` | removed | removed |
| Static assets | Cache Storage `<appId>-assets-v1` | no (the worker prunes other versions on activate) | no |
| Legacy discarded list (0.2) | localStorage `<appId>.discardedChanges` | not written | removed |
| Derived AES keys | memory only | cleared | cleared |
| Status, pending count, last sync time | memory only | stopped | reset |

`clearReadCopy()` keeps everything a person may still need to send or decide. `clearLocalData()` removes all of it.

What the user sees after `clearReadCopy()` and the same owner signing in again: the collections are empty until the server
answers, because the read copy is gone. The executor then re-applies each waiting change's optimistic values on top of the
loaded rows (offline-transactions' `restoreOptimisticState`, run at start after the collections load). These are library-source
facts. Whether a queued insert shows as a row before it syncs, and whether an update to a row the device no longer has shows
on that row, is not verified in a browser: check verification item 8a before relying on either. Offline, the status page's
discarded and pending lists always show the waiting changes, whatever the rows show.

## Read path

1. `kit.start({ ownerId })` checks the owner (see "Owner, pause and sign-out"), opens the OPFS database and creates each
   collection with `persistedCollectionOptions` wrapped around a query collection. On a mismatch the collections are created
   but not preloaded.
2. `preload()` runs each collection's `queryFn`. The `queryFn` calls your `load()`.
3. If `load()` answers, its rows replace the saved rows and `status.serverReachable` becomes true. For a versioned
   collection the rows' versions are recorded in the version map, unless a send recorded a newer version for the row
   while the read was in flight.
4. If `load()` fails with a network failure, the saved rows are returned unchanged and `serverReachable` becomes false.
   Any other error is rethrown. The collection must not see the failure, because a failed query leaves the collection in
   an error state and every later read or write throws.
5. The page reads the collection through `useLiveQuery`. It never calls `load()` itself.

## Write path

1. The screen calls `kit.queueChange(name, apply)`.
2. The kit creates an offline transaction with `metadata: { deviceAt }` and runs `apply`. `apply` changes the collection,
   so the screen updates before anything is sent.
3. The transaction is written to the outbox, then `refreshPending()` updates the pending count and the snapshot. For a
   versioned collection, the transaction also records `baseVersion`: the device's version for the row when the change was
   queued. It is shown on a held conflict and is not sent.
4. The executor replays transactions one at a time, oldest first. For each one it calls the mutation's `send` with the
   transaction's `idempotencyKey`, the stored `deviceAt` and the stored change.
5. For a versioned change, replay first checks the held conflicts. If the row has an open conflict, the change is appended
   to it as a step and nothing is sent. Otherwise `send` gets `expectedVersion`: the version in the version map for the row
   at this moment (undefined for an insert). A second change for a row is therefore sent with the version the first one
   returned, not the version it was queued with.
6. `send` makes the server call. On success the outbox removes the row, the kit emits `synced`, the version the server
   returned is recorded (`set`, or `remove` for a delete), and the collection the change belongs to is refreshed from the
   server (debounced: one refresh per collection per burst of changes).
7. A refused versioned change is a conflict when `isConflict` recognises the error. It is then stored as a held conflict
   before it leaves the outbox, the collection is refreshed, and a `conflict` event is emitted. Any other refusal is
   discarded as before.

### Resolving a conflict

`kit.conflicts.resolve(id, resolution)` reads the conflict, refuses while a change for the same row is still in the
outbox, and plans the changes with `planResolution` (pure, in `conflict-plan.ts`). It then runs three steps, and each is
written to IndexedDB before the next begins:

1. Checks that every held change can be re-applied to the local row (`checkApplicable`). Nothing has changed yet, so a
   failure here leaves the conflict as it was. If changes will be re-queued, the conflict is marked `resolving` (with the
   resolution and the number of changes) and the mark is stored.
2. Writes the version the plan gives into the version map, then queues the planned changes and waits until each one is
   saved in the outbox. Each carries the conflict id in its metadata; the first carries `resolution` too. A `mine` change
   replays the held values; a `merged` change runs the app's callback. A `resolving` conflict is not held against, so
   its re-queued change is sent rather than appended to the conflict.
3. Deletes the conflict from IndexedDB, and refreshes the collection it belongs to.

A crash between the steps is reconciled on the next `start()` (`conflict-reconcile.ts`, pure). A conflict marked
`resolving` whose planned changes are all in the outbox loses its open record: step 3 was lost. A conflict with fewer
changes in the outbox has its partial changes removed again and its mark cleared, so the person resolves again. Reconcile
runs before the gate opens, so nothing it touches has been sent.

If a re-queued change cannot be saved in the same session, the resolve call rejects and asks for a page reload, which runs
the reconcile. A re-queued change that the server refuses for a conflict is held again, as a new conflict. Nothing loops
without a person's choice.

The idempotency key is generated by offline-transactions for each transaction. The kit passes it through; it does not
generate it. Only online calls made from screens use `newChangeStamp()`.

## Failure handling

| Situation | Detected by | Outbox | Event | Local data | Notes |
| --- | --- | --- | --- | --- | --- |
| Network failure | `isNetworkFailure(err)`: a TypeError with a browser's failed-request message | Kept; the library retries with backoff | none | kept | The `TypeError` is rethrown; `retryDecision` tells the library to retry it. |
| Transient server failure | `isRetryable(err)` returns true; or, with no `isRetryable` configured, a numeric `status` or `statusCode` of 500 or more | Kept; retried with backoff, never capped. The FIFO scheduler holds every later change behind it | none (logged with `console.warn`); the change shows `retrying` with `lastError` | kept | Thrown as `TransientSendError`, which `retryDecision` always retries. The library's string check on the message ("400", "401", "403", "422") is bypassed. |
| Server refusal | any other error from `send`, after the rows above and the rows below (for example a 404, or a 408 or 429 with no `isRetryable`) | Removed (`NonRetriableError`) | `discarded` with the reason | kept | The change is kept in the discarded list, with its values, until `clearLocalData()`. |
| Conflict (versioned collection) | `isConflict(err)` returns info | Removed (`NonRetriableError`), stored as a held conflict | `conflict` with the held conflict | kept; the row is refreshed to the server's | Not discarded and not sent again. Later changes for the row join the conflict. |
| Versioned change to a row with no known version | the device has no version for the row | Removed (`NonRetriableError`) | `discarded`: "no server version is known for row ..." | kept | Load the list again, then make the change. |
| Versioned send returns no `{ version }` | the mutation's result | Removed (`NonRetriableError`) | none (logged with `console.error`) | kept | The server applied the change, so it is not retried. Fix the mutation. |
| Session expired | `isSessionExpired(err)` (the app's predicate) | **Kept**, not sent: the change waits at the send gate, its retry count unchanged | `session-expired` once, then `onSessionExpired`; `status.paused = "session-expired"` | kept | Sign in again, then call `kit.resume()`. The change is sent with its original idempotency key. |
| Account refused | `isAccountRefused(err)` returns a reason | **Kept**, held at the gate | `account-refused` with the reason; `status.paused = "account-refused"` | kept | Not discarded by the kit. The app calls `discardWaiting(reason)`, which releases the gate. |
| Queued change cannot be saved | the outbox write rejects (quota or any storage error) | not stored; the optimistic change is rolled back | `queue-failed` (`quota` is true for a full device); `queueChange()` rejects | kept; nothing waiting is dropped | Read `quota` to tell the user the device is full. |
| Owner mismatch at start | waiting changes or held conflicts exist for another owner, or none is recorded | nothing replayed; the executor waits at the gate | `owner-mismatch`; `start()` resolves with `ownerMismatch` | collections are not exposed | The app shows the decision: `discardWaiting(reason)`, or sign out. |
| Interrupted resolution | a `resolving` mark on a held conflict at start | re-queued changes that were saved but not finished are removed again | none (logged with `console.warn`) | the conflict is open again | See "Resolving a conflict". |
| Storage cannot be opened | `start()` throws (OPFS, IndexedDB) | not started | `start-failed` | partly opened is closed on wipe | Collections stay null. The app must show this. |
| `describe` throws | the app's bug | Removed (`NonRetriableError`) | none (logged with `console.error`) | kept | `describe` must not throw. |
| Outbox row unreadable | `peekOutbox` or `toPendingChange` throws | kept | none | kept | The snapshot keeps its last good value and the failure is logged. |

Two cases the kit does not retry by itself:

- A replay that never reaches the server keeps retrying. offline-transactions' default policy retries without limit, with
  backoff and jitter. The kit does not expose its retry options, so a row that cannot be sent stays in the outbox and
  shows `retrying` on the status page.
- A `start()` that failed is not retried in this tab. `start()` returns the same rejected promise. Reload the page, or
  call `clearLocalData()` and then `start()`.

## Owner, pause and sign-out

### The owner check

`start({ ownerId })` decides what the device may do with what it holds (`decideOwner`, pure, in `owner.ts`):

- The recorded owner is the same as `ownerId`: replay. Waiting changes are sent in order.
- Nothing is waiting or held: the device is taken over. The recorded owner becomes `ownerId`, and any read copy is removed
  first, because it may belong to someone else.
- Something is waiting or held, and the owner differs or no owner is recorded (an upgrade from 0.2): a mismatch. The kit
  builds the executor with the send gate closed, so nothing is replayed, and does not expose the collections
  (`kit.collections` stays null, `kit.conflicts.snapshot()` is empty). `start()` resolves with `ownerMismatch`. The only
  ways out are `discardWaiting(reason)`, which empties the outbox and the held conflicts and then starts again as the new
  owner, or a sign-out.

### Pause states

The send gate (`pause.ts`) holds the executor at the send step. The gate has four states: `open`, `starting`,
`session-expired` and `account-refused`. A change that finds the gate closed waits there, unsent, with its retry count
unchanged, and is sent with the same idempotency key once the gate opens.

- `session-expired`: the kit emits `session-expired` once and calls `onSessionExpired`. It does not clear anything. The app
  signs in again and calls `kit.resume()`.
- `account-refused`: the kit emits `account-refused` with the reason. It does not discard. The app calls
  `kit.discardWaiting(reason)`, which moves every waiting change and held conflict to the discarded list and opens the gate.
- `starting`: set while start-up reconciles interrupted resolutions. The app never sees it; `status.paused` shows only the
  two pause reasons.

The executor's own `pause()` only clears its retry timer. It does not stop a send that is in progress, so it is not used.
A stopped executor (after `clearReadCopy()` or `clearLocalData()`) is disposed; its held sends are never released, so
they cannot reach the server.

### Discard

`discardWaiting(reason)` and `outbox.discard(id, reason)` remove changes from the outbox and roll back their optimistic
rows. Each removed change is recorded in the discarded list with its values, and a held conflict contributes one entry per
change it holds (`discard.ts`). Each entry records its owner; the snapshot shows the started owner's entries only. The list keeps
the newest `discardedLimit` entries per owner, but a batch larger than the limit is kept whole, so no refused change is dropped.
Entries with no recorded owner (written by an older version) are never shown. A change whose request is already on the wire when it is discarded is not
recalled: the server may apply it, and it is then listed as discarded.

### Sign-out

Two paths, chosen by the app (see `RECIPES.md`):

- `kit.clearReadCopy()` keeps the outbox, the held conflicts, the discarded list and the owner record. It removes the read
  copy, stops sync and posts `wipe` to the other tabs. Use it when changes are waiting and the same owner may sign in again.
- `kit.clearLocalData()` removes everything, including the owner record. Use it when nothing is waiting, on tenant switch,
  and when the user has chosen "discard unsynced changes".
- It throws while an owner mismatch is open (`status.ownerMismatch !== null`), because `pendingCount` is 0 there even though
  another owner's changes are still on the device.
- `clearOfflineData(appId)` removes the same stores with no kit running, for a sign-in page.

`clearLocalData()` runs these steps, in order (`local-data.ts`). `clearOfflineData(appId)`, for a page with no kit, runs steps 3, 5 to 8
with no kit state, and no connection step. It attempts every step even when an earlier one fails:

1. Wait for a `start()` in progress to settle, so there is nothing half-open.
2. Stop the executor, retire the outbox connection, close the conflict database, clear the crypto cache, remove the React
   Query entries.
3. Post `wipe` to the other tabs.
4. Close this tab's OPFS connection.
5. Delete the IndexedDB outbox. Waits up to 5 seconds if another tab holds it open.
6. Delete the OPFS file and its `.ahp-*` temporary directories. Retries a busy entry for up to 5 seconds.
7. Delete the page cache, the row versions, the remembered account and the load times.
8. Delete the held and discarded changes database, the owner record and the legacy 0.2 discarded list.

`clearReadCopy()` runs steps 1 to 4, then 6, 7 (the page cache, row versions, account and load times) and posts `wipe`
too. The error thrown at the end of either names every step that was not cleared, with its reason. The caller still
completes the server sign-out.

## Multi-tab wipe protocol

Every tab of the origin listens on the BroadcastChannel `<appId>-offline-wipe`.

- `wipe`: a tab that is clearing its data tells the others. Each other tab stops its executor, retires its outbox
  connection, clears its crypto cache and closes its OPFS connection. The other tab stays on its page. This is what lets
  the clearing tab delete the files.
- `signed-out`: sent after the server session is revoked. Each other tab calls `onSignedOutElsewhere`, which should send
  it to sign-in.

Order matters. A tab must not go to sign-in before the revoke. The session cookie is shared by every tab, so a sign-in
page would find the session still valid and send the tab straight back in.

## The outbox

The outbox is offline-transactions' executor with a storage adapter of this kit's own (`OutboxStorage`). The kit uses
its own adapter because the built-in IndexedDB adapter never closes its connection, and an open connection blocks the
delete on sign-out in every tab.

- Replay order is creation time, then the transaction id, so two changes created in the same millisecond replay in a
  stable order.
- Each queued change stores the registry key of its collection (`workOrders`, not `work-orders`). Renaming a key breaks
  replay of anything already queued.
- Without `outboxPassphrase` the rows are JSON text. With it, each row is AES-GCM encrypted with a key derived by PBKDF2
  from the passphrase and a salt stored in the same store. Rows written before a passphrase was set are plaintext and
  still readable.

## Limits of the design

- Unversioned collections replay last-writer-wins. A queued change is applied to whatever row the server has.
- A versioned collection's changes are only as safe as the server's check. The check must be in the row's own UPDATE
  (`assertExpectedVersion` on the row read in the same transaction, `WHERE id = ? AND version = ?`). A server that checks
  in a separate read can let a concurrent write slip between the check and the change.
- A resolution writes its changes to the outbox before it removes the conflict. A crash in between is reconciled on the
  next start (see "Resolving a conflict"). In the same session, a failed save is reported and needs a reload.
- A discarded change whose request was already on the wire may still be applied by the server.
- The pending snapshot is refreshed after each queued change, after each synced change, and on each poll (`pollMs`). A
  row marked "queued" in one tab is not marked in another tab until that tab's next poll.
- The outbox and the collections are separate stores. Do not assume a row shows the queued value after a reload. Use
  `usePendingRows` to show that a change is waiting.

## Verification checklist (browser, Chrome)

Run these against a production build of the consuming app (`pnpm build` and `pnpm start`), not `vite dev`, because the
service worker is registered only in production.

1. Sign in online. In DevTools > Application, check that OPFS has `<appId>-offline.sqlite`, IndexedDB has `<appId>-outbox`, and Cache Storage has `<appId>-pages` after one visit.
2. Go offline (DevTools > Network > Offline). Reload. The app shell and the page open, with the saved rows.
3. Queue a change offline. The row shows "queued", the pending count goes up, and the status page lists the change.
4. Go back online. The change is sent, `synced` is emitted, the row loses "queued", and the pending count returns to 0.
5. Make the server refuse a change (for example a change to a closed work order). It appears in the discarded list with the reason, and replay moves on to the next change.
6. Expire the session on the server, queue a change, then bring the device online. The change is not discarded: `session-expired`
   is emitted, `status.paused` shows it, and the change stays in the outbox. Sign in and call `resume()`: the change is sent once.
7. Open two tabs. Sign out in one. The other tab keeps its page, then goes to sign-in once the revoke is done.
8. Sign out with nothing waiting (`clearLocalData()`), then sign in as a different account. The second account must not see the first account's rows.
8a. Sign out with a change waiting (`clearReadCopy()`), sign in as the same account: the change replays. Sign in as a different account
    instead: `owner-mismatch` is emitted, nothing is sent, and the app's discard screen lists the waiting change.
9. Bump `schemaVersion`. The next start refetches the collections from the server.
10. Block storage (for example, a private window in a browser that does not support OPFS). `start-failed` is emitted and the app shows an error, not a spinner.
11. Stop the server with changes queued. Start it again. The changes are sent in the order they were queued.
12. Versioned collection: change a row on device A, then change the same row on device B and bring B online first. B's
    change is sent. Bring A online. A's change is held as a conflict, the row shows B's value, and a `conflict` event is seen.
13. Resolve the held conflict with "keep mine": the row shows A's value, the server has it, and the change's audit entry has
    A's original device time and the resolution.
14. With a conflict open, queue another change to the same row offline, then go online. The change joins the conflict and is
    not sent.
15. Reload the page while a conflict is open. The conflict is still listed (IndexedDB), and resolving it works.
16. Sign out. The conflict list and the row versions are gone (the sign-in as another account shows neither).
17. Queue a change, then force the send to fail with the app's account-refused error. `account-refused` is emitted, the change stays
    in the outbox, and it is not sent. `discardWaiting(reason)` moves it to the discarded list with its values and resumes the kit.
18. Fill the device (DevTools > Application > Storage) until a queued change cannot be saved. `queue-failed` is emitted with
    `quota: true`, the optimistic row is rolled back, `queueChange()` rejects, and the changes already waiting are still sent.
19. Reload a page after a collection has loaded. `status.collections[name].lastLoadedAt` shows the time before the server answers again.
20. Resolve a conflict and close the tab between "keep mine" and the removal of the conflict (DevTools: pause the page in the
    debugger at `holds.remove`). On the next start the conflict is either gone with its change queued, or open again with no
    partial change queued. Never both missing.
