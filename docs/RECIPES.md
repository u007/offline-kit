# Recipes

Each recipe names the kit's API as it is in `src/`. The app's own names (`loadMyWorkOrders`, `changeStatus`, `kit`) are
placeholders. The example app in `examples/minimal/` runs the same steps in full.

## Add a collection

1. Define it. The `id` is unique and is the TanStack DB collection id. The key in the `collections` object is the name
   the rest of the code uses, and the outbox stores it. Choose it once.

   ```ts
   const collections = {
     ...existing,
     attendance: defineCollection<OfflineAttendance>({
       id: "attendance",
       getKey: (row) => row.id,
       load: () => loadMyAttendance(),
     }),
   };
   ```

2. Make `load()` return rows of exactly the row type, with the key that `getKey` reads. The kit does not check the shape of
   what `load()` returns.
3. Pass the new `collections` object to `createOfflineKit`. Bump `schemaVersion` if the kit already has persisted rows of
   other shapes. A new collection with no saved rows does not need a bump.
4. Read it with `useLiveQuery` from `useOfflineCollections(kit)`, after the null check.

## Add an offline mutation

Do this for each change the device should be able to make while offline. Changes that should not be queued are listed in
`AGENTS.md`.

1. **Server.** The function takes `idempotencyKey` and `deviceAt`, validates the device time, and runs the change inside
   `applyIdempotent` in the same transaction. See `docs/SERVER_CONTRACT.md`.

2. **Mutation.** Add it to the `mutations` object. The key is the name `queueChange` takes. The key is stored in the outbox,
   so it cannot be renamed while changes may be queued. If the collection is versioned, declare it with `true` (see "Make a
   collection versioned").

   ```ts
   "wo.qrIn": defineMutation<"workOrders", WorkOrder>({
     collection: "workOrders",
     describe: (m) => `QR IN on ${String(m.key)}`,
     send: ({ mutation, idempotencyKey, deviceAt }) =>
       qrIn({ data: { woNo: String(mutation.key), idempotencyKey, deviceAt } }),
   }),
   ```

   `describe` must not throw for any change the screen can queue. It is shown on the status page.

3. **Screen.** Call `queueChange` with an `apply` that changes the collection:

   ```ts
   kit.queueChange("wo.qrIn", () => {
     kit.collections?.workOrders.update(woNo, (draft) => {
       draft.lastScanAt = new Date().toISOString();
     });
   });
   ```

   Never call `qrIn` from the screen. A screen that calls the server function directly fails offline and bypasses the outbox.

4. **Test.** Queue the change offline, check the row shows "queued", go online, check the change is sent and the marker clears.

## Mark a row as queued

```tsx
const pending = usePendingRows(kit); // Record<"workOrders" | "attendance", Set<string>>

{pending.workOrders.has(wo.woNo) && <Badge>queued</Badge>}
```

`usePendingRows` reads the snapshot, so the marker is correct after every queued and synced change, and on each poll.

## Make a collection versioned

A versioned collection can hold a refused change as a conflict instead of discarding it. Do this when a change can be made
on a copy that another person may have changed meanwhile.

1. Add `versionOf` to the collection. Return the row's server version: its `updatedAt` string, or an integer counter. The
   row must carry that value from `load()`.

   ```ts
   workOrders: defineCollection<WorkOrder>({
     id: "work-orders",
     getKey: (wo) => wo.woNo,
     versionOf: (wo) => wo.updatedAt,
     load: () => loadMyWorkOrders(),
   }),
   ```

2. Declare every mutation on it with `true`, and make its server function take `expectedVersion` and return `{ version }`.
   The compiler rejects a versioned collection's mutation declared without `true`, and a `send` that returns nothing.

   ```ts
   "wo.updateStatus": defineMutation<"workOrders", WorkOrder, true>({
     collection: "workOrders",
     describe: (m) => `status of ${String(m.key)}`,
     send: ({ mutation, idempotencyKey, deviceAt, expectedVersion }) =>
       changeStatus({ data: { woNo: String(mutation.key), to: String(mutation.changes.status), idempotencyKey, deviceAt, expectedVersion } }),
   }),
   ```

3. Check the server side (`docs/SERVER_CONTRACT.md`, "Versioned changes"): the version check is in the row's UPDATE, and a
   refusal is a `ConflictError`.

Existing devices learn the versions on their next load of the collection. A change queued before that is refused with
"no server version is known for row ..." until the list has loaded. Load the list, then make the change again.

## Build a conflict screen

The kit holds a conflict and waits. The screen shows it and asks the person. Keep mine, keep theirs, and merge by hand are the
three choices. The kit never chooses for the person.

```tsx
import { useConflicts } from "@mercstudio/offline-kit/react";

export function ConflictList() {
  const conflicts = useConflicts(kit);
  return (
    <ul>
      {conflicts.map((c) => (
        <li key={c.id}>
          <p>{c.description}: {c.reason === "deleted" ? "deleted on the server" : "changed on the server"}</p>
          <button onClick={() => kit.conflicts.resolve(c.id, { keep: "mine" }).catch(showError)}>Keep mine</button>
          <button onClick={() => kit.conflicts.resolve(c.id, { keep: "theirs" }).catch(showError)}>Keep theirs</button>
          <button onClick={() => kit.conflicts.resolve(c.id, { merged: (theirs) => mergeByHand(c, theirs) }).catch(showError)}>
            Merge by hand
          </button>
        </li>
      ))}
    </ul>
  );
}
```

- `keep mine` writes the held changes over the server's version, in order.
- `keep theirs` drops them. The row keeps the server's value.
- `merge by hand` runs your callback with the server's row, inside one new change against the server's version. The callback
  receives `unknown`: narrow it with a type guard before you use it. Its change keeps the first held change's device time.
  Only `keep mine` and `merge by hand` need the server's row and version. A deleted row supports only `keep theirs`.

```ts
function mergeByHand(c: HeldConflict, theirs: unknown) {
  if (!isWorkOrder(theirs)) throw new Error("the server row has an unexpected shape");
  kit.collections?.workOrders.update(String(c.rowKey), (draft) => {
    draft.status = pickStatus(theirs, c.mine.modified); // your rule for the merged value
  });
}
```

`resolve` throws when the choice does not fit the conflict, and when a change for the same row is still waiting in the
outbox (it resolves once that change has synced or been held). Show the error; do not retry on the person's behalf.

To show which rows are in conflict, use `useConflictRows(kit)` and mark a row when its key is in the set.

## Retry a locked conflict

A conflict with `reason: "locked"` means another user held a lock. The lock may be gone now.

```ts
kit.conflicts.resolve(c.id, { retry: true }).catch(showError);
```

Retry sends the held changes unchanged, with their original device times and no resolution recorded. If the lock is still
there, the change is held again. Retry is refused for a `changed` or `deleted` conflict: keep mine, merge or keep theirs
instead.

## Sign out

Choose the path before the server sign-out. Ask the kit whether changes are waiting: `kit.outbox.snapshot().pending.length`
and `kit.conflicts.snapshot().length`, or `status.pendingCount` and `status.conflictCount`.

**Nothing waiting: remove everything.**

```ts
async function signOut() {
  try {
    await kit.clearLocalData();
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err)); // names each store that was not cleared
  }
  await serverSignOut();
  kit.announceSignedOut();
}
```

**Changes waiting, and the user is signing out anyway: keep them, and say so.** The changes stay in the outbox and replay when
the same owner signs in again. The device's read copy goes.

```ts
async function signOutKeepingChanges() {
  await kit.clearReadCopy();
  await serverSignOut();
  kit.announceSignedOut();
}
```

**Changes waiting, and the user chooses to discard them.** Only this choice removes them. Show the list first, then discard
with the reason the user will see, then remove everything.

```ts
async function signOutDiscardingChanges(reason = "discarded by the user at sign-out") {
  await kit.discardWaiting(reason);      // every change and conflict moves to the discarded list with its values
  await kit.clearLocalData();
  await serverSignOut();
  kit.announceSignedOut();
}
```

Every path runs the server sign-out even when a store could not be cleared. The error names the store, so the user can close
other tabs and try again. Never call `clearLocalData()` on an ordinary sign-out with changes waiting: that discards them
without the user's choice. It also throws while an owner mismatch is open (`status.ownerMismatch !== null`), because `pendingCount` is 0 there even though another owner's changes are still on the device.

## Retry transient server failures

A 5xx, a 408, a 429 or a gateway error is not the server refusing the change. The kit keeps the change in the outbox and
retries it with backoff, and never discards it. Tell the kit which errors are transient:

```ts
// config: isRetryable: (err) => err instanceof ApiError && [408, 429, 500, 502, 503, 504].includes(err.status),
```

`ApiError` is the app's error class, with the HTTP status on it. Without `isRetryable`, an error whose numeric `status` or
`statusCode` is 500 or more is retried, and nothing else is: a 408 or 429 is then discarded as a refusal. The kit checks
`isRetryable` first, so a predicate that returns true for a 401 makes it transient too: return false for those.

The kit never gives up on a transient failure, and it keeps the order of the outbox: a change that is retrying holds back
every change queued after it. Each attempt carries the same idempotency key, so a change the server applied before the
failure is replayed, not applied twice. A change the server keeps answering with a 500 blocks the outbox until the server
accepts it, or the app discards it with `kit.outbox.discard(id, reason)` (every waiting change: `kit.discardWaiting(reason)`).

## Sign in again after a session expiry

The kit pauses when the server says the session has ended (`isSessionExpired`). Nothing is discarded. The app sends the user
to sign-in (`onSessionExpired`), and after the sign-in succeeds, calls `resume()`.

```ts
// config: isSessionExpired: (err) => err instanceof Error && err.message === "Not signed in.",
//         onSessionExpired: () => router.navigate({ to: "/login" }),

async function afterSignIn() {
  if (kit.status.get().paused === "session-expired") kit.resume();
}
```

`resume()` opens the gate. The change that was waiting is sent with its original idempotency key, so a change the server had
already applied is not applied twice. If the sign-in is for a different account, do not resume: call `clearReadCopy()` and
start again, so the held changes are shown in the owner decision (see the next recipe), not sent as the other account.

## Next sign-in by a different account

`start({ ownerId })` compares the id with the owner recorded on the device. Use a stable id for the user (and the tenant, if
the tenant is part of the account). When changes are waiting for another owner, `start()` resolves with `ownerMismatch` and
nothing is sent or shown.

```ts
const { ownerMismatch } = await kit.start({ ownerId: `${user.id}:${tenant.id}` });
if (ownerMismatch !== null) {
  // ownerMismatch.waiting changes and ownerMismatch.conflicts held conflicts belong to another owner.
  showOwnerDecision(ownerMismatch); // see the buttons below
}

async function discardOtherOwnersChanges(reason: string) {
  // Discards every waiting change and held conflict, removes the other owner's read copy, and starts again as this owner.
  await kit.discardWaiting(reason);
}

async function signOutInstead() {
  await kit.clearLocalData();
  await serverSignOut();
  kit.announceSignedOut();
}
```

`kit.collections` stays null during the decision. Show the decision screen before any list. The waiting changes are not
offered to the screens; if the user needs their values, the discarded list keeps them after `discardWaiting`
(`kit.outbox.snapshot().discarded`, "copy my values"). The list holds this owner's entries only.

## Deactivated account

The server refuses sends for a deactivated account with a message the app recognises. Tell the kit which errors mean that:

```ts
// config: isAccountRefused: (err) =>
//   err instanceof Error && err.message === "account deactivated" ? "account deactivated" : null,
```

When a send is refused this way the kit pauses (`status.paused === "account-refused"`), emits `account-refused` with the
reason, and keeps every waiting change. It does not discard them. Show the user what happened, then discard with the same
reason:

```ts
onEvent: (event) => {
  if (event.type === "account-refused") showNotice(`Your account can no longer sync: ${event.reason}. Unsynced changes are listed below.`);
},

async function acknowledgeDeactivation(reason: string) {
  await kit.discardWaiting(reason);  // moves every waiting change and held conflict to the discarded list, and opens the gate
  await kit.clearLocalData();        // then sign out
}
```

Do not call `resume()` after an account refusal unless the account can sync again: the same refusal returns and the kit pauses
again.

## Storage is full

A change that cannot be saved is never dropped silently. The kit rolls the optimistic change back, emits `queue-failed` and
rejects `queueChange()`:

```ts
onEvent: (event) => {
  if (event.type === "queue-failed") {
    showNotice(event.quota
      ? `This device has no room for another change. "${event.description}" was not saved. Changes already waiting are kept.`
      : `"${event.description}" was not saved: ${event.error}`);
  }
},

async function markDone(id: string) {
  // Ignore the promise at your peril: a failed save rejects it, and the change was rolled back.
  await kit.queueChange("todo.setDone", () => kit.collections?.todos.update(id, (d) => { d.done = true; }));
}
```

Ask the browser to keep the device's storage, and show how full it is:

```ts
const granted = await kit.requestPersistentStorage();   // call from a user gesture or after sign-in
const { usage, quota, persisted } = await kit.storageEstimate();
```

`persisted` is false when the browser may evict the data under pressure. Show that next to the usage. `usage` and `quota`
can be null where the browser does not report them.

## Status and outbox page

```tsx
const { pending, discarded } = useOutbox(kit);
const status = useOfflineStatus(kit);

// pending: PendingChange[] in replay order. Each has description, state ("queued" | "retrying"), lastError, createdAt.
// discarded: DiscardedChange[], newest first. Each has description, reason, discardedAt, and the values of the change:
//            collection, rowKey, type, changes, modified (null for an entry without values).
// status: { serverReachable, pendingCount, lastSyncAt, started, conflictCount,
//           paused: "session-expired" | "account-refused" | null,
//           accountRefused: string | null (the server's reason, with the "account-refused" pause),
//           ownerMismatch: { waiting, conflicts } | null,
//           collections: { [name]: { lastLoadedAt: string | null } } }
```

Show `status.serverReachable === false` as an offline banner, and `lastLoadedAt` next to each list so the user can see how old
the saved data is. Show `paused` as a notice with its action (sign in, or the discard button). Show `pending` and `discarded`
as lists. Do not offer to retry a discarded change: the server refused it, and sending it again yields the same refusal.
Offer "copy my values" from a discarded entry's `modified` (or `changes`) instead.

Call `kit.refreshCollection(name)` from the browser's `online` and `offline` events so the banner follows the real connection
(see the README, "Failure handling").

## Switch tenant

Start the new tenant with its own owner id (`${user.id}:${tenant.id}`). If the previous tenant has changes waiting, `start()`
resolves with `ownerMismatch`: show the decision (see "Next sign-in by a different account"). If nothing is waiting, the
kit takes over the device and removes the previous tenant's read copy first.

Do not skip `clearLocalData()` on a tenant switch when nothing is waiting, and do not skip the decision when something is.

## Load a route with a server read, offline tolerant

```ts
import { loadOrOffline } from "@mercstudio/offline-kit";

export const Route = createFileRoute("/work-orders")({
  loader: async () => loadOrOffline("work orders", () => loadMyWorkOrders()),
});
```

`loadOrOffline` returns `{ offline: false, data }` when the server answered and `{ offline: true, data: null }` when the
network failed. Any other error is thrown. Use it only for reads that have no offline collection. A screen that reads a
collection should not call the server at all.

## Change the shape of a row

1. Change the row type and the `load()` mapping together.
2. Bump `schemaVersion` by one. The persisted copy is dropped and fetched again on the next start.
3. Check that no queued change depends on the old shape. A queued change's `describe` and `send` read the stored
   change, so a change queued before the shape change is sent as it was queued.

## Migrate an app that already has its own offline code

Do this in steps, and do not remove the old code until its outbox is empty.

1. Drain the old outbox first. Keep the old code running until its pending count is zero. The kit uses a new IndexedDB
   database, `<appId>-outbox`. It does not read the old one, so a change still queued in the old outbox is stranded if the old
   code is removed early.
2. Create the kit with the same collections the old code loaded. Choose an `appId` that does not match the old database
   names.
3. Move each write from the old call to `queueChange`. Keep the server functions; add the `idempotencyKey` and `deviceAt`
   parameters and the `applyIdempotent` wrapper described in `docs/SERVER_CONTRACT.md`.
4. Switch reads to `useOfflineCollections` and `useLiveQuery`.
5. Switch sign-out to the paths in "Sign out": `kit.clearLocalData()` with nothing waiting, `kit.clearReadCopy()` when changes
   are waiting, and `discardWaiting` plus `clearLocalData()` only after the user chooses to discard. Remove the old stores'
   clearing code only once the old stores are empty.
6. Delete the old database names from the sign-out path last, so an upgraded device still clears them.
