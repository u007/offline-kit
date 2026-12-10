# @mercstudio/offline-kit

Offline reads and queued writes for a browser app, extracted from the DMMS web app.

- **Reads.** TanStack DB collections are filled from your server reads and saved in SQLite (WA-SQLite) on the Origin
  Private File System (OPFS). They can be read with no connection.
- **Writes.** A change is applied to the collection at once, stored in an outbox (IndexedDB), and replayed to your
  server function when the connection returns. TanStack offline-transactions runs the outbox.
- **Conflicts.** A collection that declares a row version (`versionOf`) sends each change with the version it was based
  on. When the server refuses a change because the row has moved on, the change is held as a conflict for a person to
  resolve, not discarded and not overwritten (see "Conflicts").
- **Shell.** An optional service worker serves the app's build assets and the HTML of signed-in pages, so the app opens
  offline after one online visit.

The kit contains the device-side machinery. Your app supplies its collections, its mutations and its server functions.

## What it is not

- Not a sync engine. Unversioned collections replay last-writer-wins. Versioned collections hold a refused change as a
  conflict; the kit never resolves one on its own, only a person's choice through `kit.conflicts.resolve` does.
- Not encrypted by default. Data on the device is plain data. See the security section.
- Not a server framework. It defines the write contract the server must honour (see `docs/SERVER_CONTRACT.md`) and
  provides helpers for it. It has no database driver.
- Not a UI kit. It has no components and no CSS. The React entry provides hooks and one provider that renders nothing.

## Requirements

- A secure context (HTTPS, or `localhost`). `crypto.randomUUID()` and OPFS both require it.
- OPFS and Web Locks. The kit was verified in Chrome and Edge. Other browsers are not verified.
- No cross-origin isolation headers (COOP/COEP) are needed. The persistence worker uses `OPFSCoopSyncVFS`, which does
  not use `SharedArrayBuffer`.
- React 19 and TanStack Query 5 if you use the React entry.
- Vite (or another bundler) for the browser build. The package ships TypeScript source and has no build step.

## Install

The package is private. Install it as a workspace package, a `file:` dependency, or a git dependency.

```json
{
  "dependencies": {
    "@mercstudio/offline-kit": "file:../offline-kit"
  }
}
```

It peer-depends on these. The three TanStack DB packages are release candidates, so they are exact. Install them at the
same versions in your app:

| Package | Version |
| --- | --- |
| `@tanstack/db` | `1.0.0-rc.1.3` |
| `@tanstack/react-db` | `1.0.0-rc.1.3` (React entry only) |
| `@tanstack/query-db-collection` | `^1` (built and tested with `1.5.1`) |
| `@tanstack/offline-transactions` | `^1` (built and tested with `1.2.0`) |
| `@tanstack/browser-db-sqlite-persistence` | `1.0.0-rc.1.3` |
| `@tanstack/react-query` | `^5` (built and tested with `5.105.3`) |
| `@journeyapps/wa-sqlite` | `^1.4.1` (built and tested with `1.7.2`; the persistence package's own peer) |
| `react` | `^19` (React entry only; built and tested with `19.2.4`) |

The release-candidate packages need two pnpm settings in the consuming workspace, or pnpm refuses them under its
minimum release age rule. Copy this from `pnpm-workspace.yaml` in this package:

```yaml
minimumReleaseAgeExclude:
  - "@tanstack/browser-db-sqlite-persistence@1.0.0-rc.1.3"
  - "@tanstack/db@1.0.0-rc.1.3"
  - "@tanstack/query-db-collection@1.5.1"
  - "@tanstack/react-db@1.0.0-rc.1.3"
allowBuilds:
  "@journeyapps/wa-sqlite": false
```

`@journeyapps/wa-sqlite` is denied because its postinstall downloads a native binary (a PowerSync core) that the kit does not
use. The denial is deliberate, and the kit's own workspace (`pnpm-workspace.yaml`) carries it. The package must still be
installed at the version above, because the persistence package requires it as a peer. Storage through the denied install has
been verified only by the unit tests, not in a browser; run the browser checks in `docs/ARCHITECTURE.md` after a fresh install.

## Quick start

The example in `examples/minimal/` is this sequence in full.

**1. Define the collections.** Each one has a row type, a key, and the server read that refreshes it.

```ts
import { defineCollection } from "@mercstudio/offline-kit";

type WorkOrder = { woNo: string; status: string; updatedAt: string };

const collections = {
  workOrders: defineCollection<WorkOrder>({
    id: "work-orders",
    getKey: (wo) => wo.woNo,
    versionOf: (wo) => wo.updatedAt, // optional: makes the collection versioned (see "Conflicts")
    load: () => loadMyWorkOrders(), // your server function
  }),
};
```

**2. Define the mutations.** Each one names a collection, describes a queued change for the status page, and calls the
server with the stamp the kit gives it. A mutation on a versioned collection is declared with `true` as the third type
argument, and its server call returns the row's new version.

```ts
import { defineMutation } from "@mercstudio/offline-kit";

const mutations = {
  "wo.updateStatus": defineMutation<"workOrders", WorkOrder, true>({
    collection: "workOrders",
    describe: (m) => `status of ${String(m.key)} to ${String(m.changes.status)}`,
    send: ({ mutation, idempotencyKey, deviceAt, expectedVersion }) =>
      changeStatus({
        data: { woNo: String(mutation.key), to: String(mutation.changes.status), idempotencyKey, deviceAt, expectedVersion },
      }), // resolves to { version } (the row's new version, or null for a delete)
  }),
};
```

**3. Create the kit.** Keep it in one module and import it from the browser code only.

```ts
import { QueryClient } from "@tanstack/react-query";
import { createOfflineKit } from "@mercstudio/offline-kit";

export const queryClient = new QueryClient();

export const kit = createOfflineKit({
  appId: "my-app", // prefixes every device-side name
  schemaVersion: 1, // bump when a row shape changes
  queryClient,
  collections,
  mutations,
  isSessionExpired: (err) => err instanceof Error && err.message === "Not signed in.",
  onSessionExpired: () => window.location.assign("/login"),
  onSignedOutElsewhere: () => window.location.assign("/login"),
  onEvent: (event) => showToast(event), // "synced" | "discarded" | "conflict" | "session-expired" | "start-failed" | "storage-warning"
  serviceWorker: { url: "/sw.js", enabled: import.meta.env.PROD },
});
```

Mount the provider once in the signed-in shell. It starts the kit, remembers the account and polls the outbox.

```tsx
import { OfflineProvider } from "@mercstudio/offline-kit/react";

<OfflineProvider kit={kit} ownerId={user.id} account={account} />  {/* account must be a stable object */}
```

**4. Read with live queries.** Wait for the collections, then query them.

```tsx
import { useLiveQuery } from "@tanstack/react-db";
import { useOfflineCollections, usePendingRows } from "@mercstudio/offline-kit/react";

const collections = useOfflineCollections(kit); // null until start() has finished
if (collections === null) return <Loading />;
const { data } = useLiveQuery((q) => q.from({ wo: collections.workOrders }).select(({ wo }) => ({ ...wo })));
const pending = usePendingRows(kit); // pending.workOrders.has(woNo) marks a row "queued"
```

**5. Write through the outbox.** Never call the server function from the screen. Queue the change instead. `apply` changes
the collection so the screen updates at once.

```ts
kit.queueChange("wo.updateStatus", () => {
  kit.collections?.workOrders.update(woNo, (draft) => {
    draft.status = "In Progress";
  });
});
```

`queueChange` stamps the device time itself. It returns a promise that resolves once the change is saved in the outbox. The
server is called later. The promise rejects, after the optimistic change is rolled back, when the change cannot be saved.

Use `kit.start({ ownerId })` once per tab. The provider does this, with the `ownerId` prop. Sign-out is described below.

## The server contract

Every server function that changes state must:

1. Accept `idempotencyKey` and `deviceAt` from the kit (the stamp). Pass them through unchanged.
2. Run the change under `applyIdempotent` (from `@mercstudio/offline-kit/server`), in the same database transaction as
   the change. A repeated key then returns the stored result and applies nothing.
3. Reject a change the row no longer allows with an error. A refusal is final: the kit discards the change and shows
   the message.

The table shapes and the purge of old keys are in `docs/SERVER_CONTRACT.md`.

## Conflicts

A collection with `versionOf` is versioned. Its changes are sent with the row version the device last had for the row
(`expectedVersion`), and the server refuses a change whose version is stale. The kit then does not discard the change:

1. The change leaves the outbox and is stored as a **held conflict**, in IndexedDB `<appId>-conflicts`, with the device's
   values (`mine`) and the server's row and version (`theirs`).
2. The collection is refreshed from the server, so the row shows what the server has. A `conflict` event is emitted and
   `status.conflictCount` rises.
3. Later changes for the same row are not sent. They join the held conflict in order, so nothing is replayed on top of an
   unresolved record. Changes for other rows keep flowing.
4. A person resolves the conflict: `kit.conflicts.resolve(id, resolution)`.

| Resolution | What is queued |
| --- | --- |
| `{ keep: "mine" }` | The held changes, in order, against the server's version. Each keeps its original device time and gets a new idempotency key. The first carries `resolution: "mine"` and the conflict id. |
| `{ keep: "theirs" }` | Nothing. The held changes are dropped. The row keeps the server's version. |
| `{ merged: (theirs) => void }` | One change, against the server's version, made by your callback from the server's row. It keeps the first change's device time and carries `resolution: "merged"`. |
| `{ retry: true }` | The held changes again, unchanged. Only for a `locked` conflict. |

The kit never resolves a conflict in code on the user's behalf. A resolution that does not fit the conflict throws, for
example keeping mine for a row the server deleted. A repeat conflict is held again, not overwritten.

The server reports a conflict by throwing `ConflictError` (`@mercstudio/offline-kit/server`). See
`docs/SERVER_CONTRACT.md`. Use `useConflicts(kit)` and `useConflictRows(kit)` to show them.

## Failure handling

| Situation | What the kit does |
| --- | --- |
| The request never reached the server (network down, server unreachable) | The change stays in the outbox and is retried with backoff. A collection refresh keeps the rows already saved and sets `status.serverReachable` to false. |
| The server fails transiently (a 5xx such as 503 or 504, 408, 429, or a gateway error) | The change stays in the outbox and is retried with backoff. It is never discarded. Set `isRetryable` to say which errors are transient. Without it, an error whose numeric `status` or `statusCode` is 500 or more is transient, and nothing else is. |
| The server refuses a versioned change because the row moved on, was deleted or is locked | The change is held as a conflict (see "Conflicts"). It is not discarded. |
| The server refuses the change (a thrown error that is not a network failure, a transient failure, the session error, the account refusal or a conflict) | The change is removed from the outbox, kept in the discarded list with the reason, and reported as a `discarded` event. Replay continues. |
| The server reports no valid session | The change is kept, unsent. The kit pauses (`status.paused === "session-expired"`), emits `session-expired` once and runs `onSessionExpired`. Sign in again, then call `kit.resume()`. |
| The server says the account can no longer sync (`isAccountRefused`) | The changes are kept, unsent. The kit pauses (`"account-refused"`), emits `account-refused` and sets `status.accountRefused` to the reason. Call `kit.discardWaiting(reason)` to discard them with their values; `resume()` is for an account that can sync again. |
| A change cannot be saved on the device (for example the storage is full) | Nothing is dropped. The optimistic change is rolled back, a `queue-failed` event is emitted (with `quota` set for a full device), and `queueChange()` rejects. |
| Waiting changes belong to another owner (a different account, or none recorded) | `start({ ownerId })` resolves with `ownerMismatch`. Nothing is sent or shown until `kit.discardWaiting(reason)` or a sign-out. |
| The device storage cannot be opened | `start()` rejects and a `start-failed` event is emitted. The collections stay null. |

The library never caps its retries. A change waiting for a server that stays down is retried with backoff of up to about a
minute, and is never dropped. While it waits, it shows as `retrying` in the outbox, with the server's message as `lastError`.
`kit.resume()` is for sessions and accounts only; a transient failure needs no call.

`status.serverReachable` changes only when a collection's server read runs, so a screen that stays open through a dropped
connection keeps the last value. `kit.refreshCollection(name)` reloads a collection now, through the same debounced refresh a
synced change uses (about 200 ms). It re-runs the read only while a screen is reading that collection, and does nothing before
`start()` has finished. Call it from the browser's connection events so the status follows the real connection:

```ts
const refreshWorkOrders = () => kit.refreshCollection("workOrders");
window.addEventListener("online", refreshWorkOrders);
window.addEventListener("offline", refreshWorkOrders);
// kit.status.get().serverReachable is now false while the server cannot be reached, and true again after a reload.
```

Changes replay in order, so a change that is retrying holds back every change queued after it, as an unreachable server
already does. A server that answers 500 for one change forever stops the whole outbox; the status shows `retrying` and the
server's message. Return a 4xx for a refusal, and reserve 5xx for failures that may pass.

Configure `isRetryable` when the app's errors do not carry a numeric status, or when 408 or 429 should be retried. The
kit calls it with the thrown error:

```ts
isRetryable: (err) => err instanceof ApiError && [408, 429, 500, 502, 503, 504].includes(err.status),
```

The kit checks in this order: network failure, then `isRetryable`, then the session, account and conflict predicates, then the
default rule, and finally refusal. `docs/ARCHITECTURE.md` has the full table and the reasons.

## Sign-out and tenant switch

Sign-out has two paths, chosen by whether changes are waiting. Remove the local data before the server session is revoked,
and let both steps run even when one fails.

- **Nothing waiting:** `kit.clearLocalData()` removes everything. (Also requires `status.ownerMismatch === null`: during an owner mismatch `pendingCount` is 0 while another owner's changes are still on the device.)
- **Changes waiting:** `kit.clearReadCopy()` removes the read copy and keeps the outbox, the held conflicts, the discarded
  list and the owner. The same owner's changes replay on their next sign-in. Another owner gets the decision screen.
- **Changes waiting and the user chooses to discard:** `kit.discardWaiting(reason)`, then `clearLocalData()`.
- **No kit running (a sign-in page):** `clearOfflineData(appId)` removes the same stores as `clearLocalData()`, for the app
  id, without a kit instance. It names each store that could not be cleared, as `clearLocalData()` does. Use it only with
  nothing waiting: it deletes the outbox.

```ts
async function signOut() {
  const waiting = kit.status.get().pendingCount + kit.status.get().conflictCount;
  try {
    if (waiting === 0) await kit.clearLocalData();
    else await kit.clearReadCopy(); // the user chose to keep the changes; use discardWaiting(...) first if they chose to discard
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err)); // names each store that was not cleared
  }
  await serverSignOut();
  kit.announceSignedOut(); // other tabs go to sign-in only after the revoke
}
```

Pass a stable owner id to `start`, so the kit can tell whose changes are on the device: `kit.start({ ownerId: user.id })`, or
`${user.id}:${tenant.id}` when the tenant is part of the account. A tenant switch with changes waiting shows the decision
screen; without them the kit takes over the device. `docs/RECIPES.md` has the flows.

## Schema version

`schemaVersion` must change when the shape of a collection's row changes. The persisted copy is then discarded and
fetched again. Bumping it while changes are queued does not drop those changes: they stay in the outbox.

Changing a row shape without a bump lets old rows with missing fields reach the screen. Nothing in the kit detects this.

## Service worker

`sw-template.js` is a template, not a file the kit installs. Copy it into your public folder (for example
`public/sw.js`) and serve it at the URL you pass as `serviceWorker.url`. The kit passes the app id in the script URL, so
the worker names its caches the same way the kit deletes them.

Edit the constants at the top of the copy for your paths:

- `NEVER_CACHED_PREFIXES`: server function and API paths. Keep `/_serverFn` and `/api/` so no live data is cached.
- `STATIC_PREFIXES` and `STATIC_EXACT`: build assets, icons and the manifest. Cached first.
- `SIGN_IN_PATH`: the sign-in page. A redirect to it is never stored under a protected URL.

Registration happens in `kit.start()` and only when `enabled` is not false. Use `enabled: import.meta.env.PROD` in a Vite
app. Test the worker with a production build, not `vite dev`.

## Security

What is stored on the device, unencrypted unless you say otherwise:

- The persisted collections: the rows your collections load, in an OPFS file named `<appId>-offline.sqlite`.
- The outbox: each queued change with its arguments, in IndexedDB `<appId>-outbox`.
- The held conflicts: the device's values and the server's row for each refused versioned change, in IndexedDB
  `<appId>-conflicts`. These can be large.
- The row versions: the server version of each versioned row the device has, in localStorage `<appId>.rowVersions`.
- The discarded list: refused and discarded changes, with their reasons and their values (so the user can copy them), in
  IndexedDB `<appId>-conflicts`, store `discarded`. Each entry records its owner, and `outbox.snapshot().discarded` shows only
  the entries of the owner the kit started for. The newest 50 per owner are kept (`discardedLimit`); a discard batch larger
  than that is kept whole. An entry written by an older version has no owner and is never shown.
- The owner of the waiting data: the `ownerId` of the last start, in localStorage `<appId>.owner`.
- The outbox: the queued changes, in IndexedDB `<appId>-outbox`.
- The remembered account: in localStorage `<appId>.lastAccount`. It is an identity hint and grants no server access.
- The page cache: signed-in HTML, in Cache Storage `<appId>-pages`.

`clearLocalData()` removes all of these. `clearReadCopy()` removes the read copy (the saved rows, the page cache, the row
versions, the remembered account and the load times) and keeps the outbox, the held conflicts, the discarded list and the
owner. Neither removes data on other origins.

Storage. A browser may evict the origin's storage under pressure unless it has granted persistence. `kit.storageEstimate()`
returns the usage, the quota and whether storage is persistent; `kit.requestPersistentStorage()` asks for it. A save that
fails for lack of room is reported (`queue-failed`, with `quota: true`) and nothing waiting is dropped. The kit never trims
the outbox to make room.

`outboxPassphrase` encrypts the outbox with AES-256-GCM. The key is derived from the passphrase. The passphrase must come
from the user at run time, never from the bundle. A key shipped in the bundle is readable by anyone who can open the
page, so it protects nothing. The persisted collections are not encrypted by the kit at all.

## Limitations

- **Last-writer-wins for unversioned collections.** Their queued changes carry no version, so a replay overwrites whatever
  the server has. Only queue changes on unversioned collections where that is acceptable.
- **A versioned change needs the server's version.** The device must have loaded the row (or sent it) before a change to it
  can be sent. A change to a row with no known version is discarded with that reason.
- **A resolution is not one transaction.** It writes its changes to the outbox first and removes the conflict last. If the tab
  closes in between, the next start finishes it or undoes it: the conflict is removed when all its changes are queued, and
  otherwise reopened with the partial changes removed. A save that fails in the same session asks for a page reload.
- **One mutation per offline transaction.** The kit refuses a transaction with more than one change.
- **Storage quota.** The kit does not trim anything to make room. A full quota shows up as `start-failed` or as a
  `queue-failed` event with `quota: true`. Read `storageEstimate()` to show how full the device is. `isQuotaError(err)` is
  the same full-device check the kit uses, exported for an app's own storage writes.
- **A discard does not recall a request already on the wire.** The server may apply a change that was discarded while its
  request was in flight. It is then listed as discarded.
- **Release-candidate dependencies.** TanStack DB is a release candidate. Upgrading any pinned package means re-running
  every browser check below.
- **Browser behaviour is not unit-tested.** OPFS, IndexedDB, Web Locks and BroadcastChannel can only be checked in a
  browser. See the checklist.

## Verification

Run these from this package:

```bash
pnpm install
pnpm typecheck      # tsc --noEmit, including examples/minimal and test/types.ts
pnpm test           # vitest run --maxWorkers=1; the single worker is required on the development machine
```

In a consuming app, check the browser paths by hand in Chrome. The checklist is at the end of `docs/ARCHITECTURE.md`.

## Documentation

- `docs/ARCHITECTURE.md`: the moving parts, the read and write paths, where state lives, the multi-tab wipe, the failure table.
- `docs/SERVER_CONTRACT.md`: the stamp, the idempotency keys, the optimistic version, table sketches, purging keys.
- `docs/RECIPES.md`: common tasks step by step, including making a collection versioned and building a conflict screen.
- `AGENTS.md`: rules for an LLM coding agent working in an app that uses the kit.
- `docs/CLAUDE_SNIPPET.md`: a block to paste into an app's own `CLAUDE.md` or `AGENTS.md`.
