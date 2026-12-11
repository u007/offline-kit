/* createOfflineKit: the one object an app creates. It owns the device-side state for one app (the persisted collections,
 * the outbox, the held conflicts, the discarded list, the status, the remembered account, the owner of the waiting data) in a
 * closure, so two kits in one test process do not share state.
 *
 * Start-up order (start): check the owner of the waiting data, clear the read copy when the owner changes, open the OPFS
 * database, create the collections, attach the conflict and discarded stores, start the executor with the send gate closed,
 * reconcile any interrupted resolution, then open the gate and publish the first snapshot. A decision about another owner's
 * waiting changes stops after the executor is built: nothing is replayed and the collections are not exposed until
 * discardWaiting() or a sign-out. A failure at any step emits "start-failed" and rejects start(). */
import type { QueryClient } from "@tanstack/react-query";
import { startOfflineExecutor, type OfflineExecutor } from "@tanstack/offline-transactions";
import { createOfflineCollections, type CollectionMap, type OfflineCollection, type OfflineCollections } from "./collections";
import { defaultIsConflict, type ConflictInfo, type RowVersion } from "./conflict";
import { conflictRowKeys, planResolution, type ConflictResolution, type HeldConflict, type HeldStep, type PlannedChange, type ResolvingMark } from "./conflict-plan";
import { createConflictHolds } from "./conflict-hold";
import { reconcileResolving } from "./conflict-reconcile";
import { openConflictDatabase, type ConflictDatabase } from "./conflict-store";
import type { MutationDef } from "./define";
import { createDiscardedList } from "./discarded-list";
import { errorText } from "./errors";
import { clearCryptoCache } from "./crypto";
import { decideOwner, validateOwnerId } from "./owner";
import { browserLocalStorage } from "./local-store";
import { createLocalStores, localDataRemovals, readCopyRemovals, runRemovals, type LocalStores } from "./local-data";
import { changeRecordOf, createMutationFns, publishOutbox, toPendingChange, type OfflineEvent, type OutboxContext, type Versioning } from "./outbox";
import { OutboxStorage } from "./outbox-storage";
import { OUTBOX_TRANSACTION_PREFIX, pendingRowKeys as pendingRowKeysOf, type OutboxSnapshot } from "./outbox-model";
import { openOfflinePersistence, type OfflineDatabase } from "./persistence";
import { buildRegistry, deriveNames, validateAppId, validateSchemaVersion, type KitNames, type Registry } from "./registry";
import { createSendGate, isPauseReason, type SendGate } from "./pause";
import { createRefresher } from "./refresh";
import { retryDecision } from "./retry";
import { deviceTimeNow } from "./stamp";
import { registerServiceWorker, type ServiceWorkerOptions } from "./service-worker";
import { initialStatus, patchStatus, type CollectionStatus, type OfflineStatus } from "./status";
import { createStore } from "./store";
import { estimateStorage, requestPersistentStorage, type StorageEstimate } from "./storage-estimate";
import { queueFailureOf } from "./queue-failure";
import { planDiscard } from "./discard";
import { openWipeChannel, type WipeChannel } from "./wipe";

export type { OfflineEvent } from "./outbox";
export type { DiscardedChange, OutboxSnapshot, PendingChange } from "./outbox-model";
export type { CollectionStatus, OfflineStatus } from "./status";
export type { ConflictResolution, HeldConflict, HeldStep } from "./conflict-plan";
export type { ConflictInfo, ConflictReason, RowVersion } from "./conflict";
export type { PauseReason } from "./pause";
export type { StorageEstimate } from "./storage-estimate";

/** Whether a collection definition is versioned (it has a required `versionOf`). */
type IsVersioned<D> = D extends { versionOf(row: never): RowVersion } ? true : false;

/** Every mutation the app can queue. Each one names a key of the collections. A mutation on a versioned collection must be
 *  declared with `defineMutation<name, Row, true>`, so its `send` is checked to return `{ version }`; a mutation on any other
 *  collection is declared without the third argument. */
export type MutationMap<C extends CollectionMap> = Record<
  string,
  { [K in keyof C & string]: MutationDef<K, object, IsVersioned<C[K]>> }[keyof C & string]
>;

export type OfflineKitConfig<C extends CollectionMap, M extends MutationMap<C>> = {
  /** Prefixes every device-side name. Only lower-case letters, digits and hyphens. */
  appId: string;
  /** Bump when a row shape changes. The persisted copy is then discarded and fetched again. */
  schemaVersion: number;
  queryClient: QueryClient;
  collections: C;
  /** Keys are the names queueChange takes. Stored in the outbox: never rename a key while changes may be queued. */
  mutations: M;
  /** True when an error means the server no longer has a valid session (for example "Not signed in."). Sends are paused, not
   *  discarded: sign in again and call resume(). */
  isSessionExpired?(err: unknown): boolean;
  /** Called when a send finds the session expired and the kit has paused. Usually sends the user to sign-in. */
  onSessionExpired?(): void;
  /** Returns the reason when a refused send means this account can no longer sync (for example "account deactivated"), or null
   *  for any other error. The kit pauses and emits "account-refused"; it does not discard. The app calls discardWaiting(reason). */
  isAccountRefused?(err: unknown): string | null;
  /** Called in other tabs when this tab signs out. Usually sends them to sign-in. */
  onSignedOutElsewhere?(): void;
  /** Receives every event the kit emits. The app decides what to show. */
  onEvent?(event: OfflineEvent): void;
  /** Encrypts the outbox with a key derived from this passphrase. Without it the outbox is plain data on the device. */
  outboxPassphrase?: string;
  /** How many discarded changes the list keeps for each owner. A discard batch larger than this is kept whole. Defaults to 50. */
  discardedLimit?: number;
  /** Reads a server refusal as a conflict for a versioned collection. Defaults to recognising a ConflictError (or an object
   *  with the conflict payload's code). Return null for any other error: it is then a refusal. */
  isConflict?(err: unknown): ConflictInfo | null;
  /** Returns true for a server failure that is transient: the change stays queued and is retried with backoff, never discarded.
   *  Return true for 5xx, 408 (request timeout), 429 (too many requests) and gateway errors (502, 503, 504). Return false for
   *  anything else, which is then classified by the other predicates (session, account, conflict) and otherwise refused.
   *  A network failure is always retried, whatever this returns. When this is not configured, an error whose numeric `status`
   *  or `statusCode` is 500 or more is retried, and nothing else is (see docs/SERVER_CONTRACT.md, "Signals the kit reads").
   *  Checked after the network check and before the session, account and conflict predicates. */
  isRetryable?(err: unknown): boolean;
  /** Registers the service worker when start() runs. */
  serviceWorker?: ServiceWorkerOptions;
};

/** What start() resolves with. `ownerMismatch` is set when the device holds waiting changes or held conflicts of another owner
 *  (or of no recorded owner): nothing was replayed or exposed, and the app must show the decision (discardWaiting, or sign out). */
export type StartResult = { ownerMismatch: { waiting: number; conflicts: number } | null };

export type OfflineKit<C extends CollectionMap, M extends MutationMap<C>> = {
  readonly appId: string;
  /** Every device-side name the kit uses. */
  readonly names: KitNames;
  /** The persisted collections, or null until start() has finished (and again after clearLocalData(), clearReadCopy(), and while
   *  an owner mismatch is waiting for a decision). */
  readonly collections: OfflineCollections<C> | null;
  /** Opens the storage and starts the outbox for `ownerId`, the stable id of the signed-in user (or user and tenant). Repeat calls
   *  share the first start. Resolves with the owner check's result; rejects when the storage cannot be opened. */
  start(options: { ownerId: string }): Promise<StartResult>;
  /** Queues one change. `apply` runs now and must change the collections optimistically. The server call runs later. Resolves
   *  when the change is saved in the outbox; rejects (after rolling the optimistic change back and emitting "queue-failed") when
   *  it cannot be saved. Resolves at once, queueing nothing, when `apply` changes no row. Throws at once when the kit is not running. */
  queueChange<N extends keyof M & string>(name: N, apply: () => void): Promise<void>;
  /** Sends again after the app has signed in following a session expiry (or after an account refusal the app chose to keep).
   *  The change that was held is sent with the same idempotency key. Does nothing when sends are not paused. */
  resume(): void;
  /** Removes the device's read copy: the OPFS database, the page cache, the query cache, the row versions, the remembered account and
   *  the load times. Stops sync. Keeps the outbox, the held conflicts, the discarded list and the owner record, so waiting changes
   *  replay when the same owner starts again. Call it on sign-out when changes are waiting. */
  clearReadCopy(): Promise<void>;
  /** Discards every waiting change and every held conflict with `reason`. Each one moves to the discarded list with its values and
   *  the reason, and its optimistic row is rolled back. A change whose request is already on the wire may still be applied by the
   *  server; it is then listed as discarded. Used for "discard unsynced changes" and for a deactivated account. Resolves with the
   *  counts. */
  discardWaiting(reason: string): Promise<{ changes: number; conflicts: number }>;
  readonly outbox: {
    snapshot(): OutboxSnapshot;
    subscribe(listener: () => void): () => void;
    /** Re-reads the pending count and the outbox. Call it on a timer or after a change. */
    refresh(): void;
    /** Discards one waiting change with `reason`. Its values stay in the discarded list. */
    discard(id: string, reason: string): Promise<void>;
  };
  /** Row keys with a change waiting, per collection. Pass a snapshot to derive from it, or omit to use the current one. */
  pendingRowKeys(snapshot?: OutboxSnapshot): Record<keyof C & string, Set<string>>;
  readonly status: {
    get(): OfflineStatus;
    subscribe(listener: () => void): () => void;
  };
  /** Asks the kit to reload `name` from the server now, through the same debounced refresh a synced change uses (about 200 ms,
   *  one reload per burst). The reload sets `status.serverReachable`: true when the server answers, false on a network failure,
   *  with the saved rows kept. It re-runs the collection's server read only while a screen is reading that collection. Before
   *  start() has finished, or for a name no collection has, it does nothing. */
  refreshCollection(name: keyof C & string): void;
  /** Removes every local store: the outbox, the held conflicts, the discarded list, the persisted collections, the page cache, the
   *  remembered account and the owner record. Call it on a sign-out where nothing is waiting, on tenant switch, and when the user
   *  has chosen to discard. Call it before the server sign-out. Without a running kit (a sign-in page), use clearOfflineData(appId). It throws while an owner mismatch is open, since `pendingCount` is 0 there even though another owner's changes are still on the device. */
  clearLocalData(): Promise<void>;
  /** Tells the other tabs of this origin that the session is gone. Call after the server sign-out succeeds. */
  announceSignedOut(): void;
  /** Held conflicts: versioned changes the server refused, kept for a person to resolve. */
  readonly conflicts: {
    /** The held conflicts, oldest first. Empty until start() has run, and empty while an owner mismatch is waiting. */
    snapshot(): HeldConflict[];
    subscribe(listener: () => void): () => void;
    /** Resolves one held conflict. `keep mine` and `merged` write over the server's version; `keep theirs` drops the held
     *  changes; `retry` sends them again (locked conflicts only). Throws when the resolution does not fit the conflict, or
     *  when a change for the same row is still waiting to sync. Nothing is resolved without this call. */
    resolve(id: string, resolution: ConflictResolution): Promise<void>;
    /** Row keys with an open conflict, per collection. Pass a snapshot to derive from it, or omit to use the current one. */
    rowKeys(conflicts?: HeldConflict[]): Record<keyof C & string, Set<string>>;
  };
  /** Storage usage, quota and whether the browser has granted persistent storage. Browser only. */
  storageEstimate(): Promise<StorageEstimate>;
  /** Asks the browser to keep this origin's storage (so it is not evicted under pressure). Resolves with whether it was granted. */
  requestPersistentStorage(): Promise<boolean>;
  rememberAccount(account: object): void;
  recallAccount<A>(parse: (raw: unknown) => A | null): A | null;
  forgetAccount(): void;
};

/** One running (or owner-mismatch) session. Built by startSync, dropped by stopSync. */
type Session = {
  mode: "running" | "mismatch";
  ownerId: string;
  executor: OfflineExecutor;
  /** The persisted collections the executor was built from, by registry key. */
  collections: Record<string, OfflineCollection<object> | undefined>;
  outbox: OutboxStorage;
  gate: SendGate;
  ctx: OutboxContext;
};

const NO_CONFLICTS: HeldConflict[] = [];

export function createOfflineKit<C extends CollectionMap, M extends MutationMap<C>>(config: OfflineKitConfig<C, M>): OfflineKit<C, M> {
  validateAppId(config.appId);
  validateSchemaVersion(config.schemaVersion);
  const registry: Registry = buildRegistry(config.collections, config.mutations);
  const names = deriveNames(config.appId);
  const discardedLimit = config.discardedLimit ?? 50;

  const status = createStore<OfflineStatus>(initialStatus(registry.collectionNames));
  const snapshot = createStore<OutboxSnapshot>({ pending: [], discarded: [] });
  const localStores: LocalStores = createLocalStores(names, browserLocalStorage());
  const { versions, account, owner, loadTimes } = localStores;
  const discarded = createDiscardedList(discardedLimit);
  const holds = createConflictHolds();
  // What the app may see of the held conflicts: nothing until start() has published the session, then the holds.
  // A store of its own, so subscribers are told when the session is published or stopped, not only when a hold changes.
  const visibleConflicts = createStore<HeldConflict[]>(NO_CONFLICTS);
  const publishConflicts = (): void => visibleConflicts.set(session !== null && session.mode === "running" ? holds.list() : NO_CONFLICTS);
  holds.conflicts.subscribe(publishConflicts);
  const isConflict = config.isConflict ?? defaultIsConflict;
  const versionedCollections: ReadonlySet<string> = new Set(
    Object.entries(config.collections)
      .filter(([, def]) => def.versionOf !== undefined)
      .map(([name]) => name),
  );
  const versioning: Versioning = { versionedCollections, versions, holds, isConflict };
  holds.conflicts.subscribe(() => patchStatus(status, { conflictCount: holds.list().length }));

  /** Changes discarded while waiting. A send that finds its change here does not send it. */
  const abandoned = new Set<string>();
  /** Changes that a refresh of a collection is pending for. One refresh per collection per burst. */
  const refresher = createRefresher({
    delayMs: 200,
    refresh(collection) {
      const def = config.collections[collection];
      if (def === undefined) return;
      void config.queryClient.invalidateQueries({ queryKey: [...names.queryKeyPrefix, def.id] });
    },
  });

  let session: Session | null = null;
  let starting: Promise<StartResult> | null = null;
  let requestedOwner: string | null = null;
  let conflictDb: ConflictDatabase | null = null;
  let offlineDatabase: OfflineDatabase | null = null;
  let wipe: WipeChannel | null = null;

  const emit = (event: OfflineEvent): void => {
    try {
      config.onEvent?.(event);
    } catch (err) {
      console.error("offline onEvent handler threw; the event was still handled by the kit", { event: event.type, error: errorText(err) });
    }
  };

  const requireSession = (): Session => {
    if (session === null) throw new Error(`Offline sync is not running for ${config.appId}. Call start() and wait for it to finish.`);
    return session;
  };

  /** The session that can queue and send. A mismatch session holds another owner's changes and never sends them. */
  const requireRunning = (): Session => {
    const current = requireSession();
    if (current.mode !== "running") {
      throw new Error(`Offline sync for ${config.appId} is waiting for a decision about another owner's changes; discard them or sign out first.`);
    }
    return current;
  };

  const conflictsOrFail = (): ConflictDatabase => {
    if (conflictDb === null) throw new Error("the conflict database is not open: start() has not run");
    return conflictDb;
  };

  const refreshPending = (): void => {
    if (session === null || session.mode !== "running") return;
    const current = session;
    patchStatus(status, { pendingCount: current.executor.getPendingCount() });
    publishOutbox(current.ctx, current.executor).catch((err: unknown) => {
      console.warn("could not read the offline outbox", { error: errorText(err) });
    });
  };

  const refreshCollectionStatus = (): void => {
    const times = loadTimes.read();
    const collections: Record<string, CollectionStatus> = {};
    for (const name of registry.collectionNames) collections[name] = { lastLoadedAt: times[name] ?? null };
    patchStatus(status, { collections });
  };

  const wipeChannelOf = (): WipeChannel => {
    if (wipe === null) {
      wipe = openWipeChannel(names.wipeChannel, (message) => {
        if (message === "wipe") {
          void releaseAfterOtherTabWipe();
        } else {
          config.onSignedOutElsewhere?.();
        }
      });
    }
    return wipe;
  };

  const context = (gate: SendGate, ownerId: string): OutboxContext => ({
    mutations: config.mutations,
    registry,
    discarded,
    snapshot,
    emit,
    ownerId,
    setLastSyncAt: (at) => patchStatus(status, { lastSyncAt: at }),
    setAccountRefused: (reason) => patchStatus(status, { accountRefused: reason }),
    isSessionExpired: (err) => (config.isSessionExpired ? config.isSessionExpired(err) : false),
    isAccountRefused: (err) => (config.isAccountRefused ? config.isAccountRefused(err) : null),
    onSessionExpired: () => config.onSessionExpired?.(),
    gate,
    isAbandoned: (id) => abandoned.has(id),
    refreshCollection: (collection) => refresher.touch(collection),
    ...(config.isRetryable === undefined ? {} : { isRetryable: config.isRetryable }),
    versioning,
  });

  /** Stops this tab's sync: the executor, the outbox connection, the conflict database and the cache. Nothing is deleted here.
   *  A send held at the gate stays held: the gate is never opened for a stopped executor. */
  function stopSync(): void {
    const current = session;
    session = null;
    publishConflicts();
    starting = null;
    requestedOwner = null;
    refresher.cancel();
    if (current !== null) {
      current.executor.dispose();
      current.outbox.retire();
    }
    holds.detach();
    closeConflictDatabase();
    snapshot.set({ pending: [], discarded: [] });
    discarded.detach();
    patchStatus(status, { started: false, paused: null, accountRefused: null, ownerMismatch: null });
  }

  function closeConflictDatabase(): void {
    const database = conflictDb;
    conflictDb = null;
    if (database !== null) database.close();
  }

  async function closeOfflineDatabase(): Promise<void> {
    const database = offlineDatabase;
    offlineDatabase = null;
    if (database === null) return;
    if (database.close === undefined) throw new Error("the OPFS database handle has no close()");
    await database.close();
  }

  /** Another tab is wiping this origin's local data. This tab stops using the outbox and the OPFS database so the other tab can
   *  remove them. It stays on its page until "signed-out" arrives. */
  async function releaseAfterOtherTabWipe(): Promise<void> {
    try {
      stopSync();
      clearCryptoCache();
      await closeOfflineDatabase();
    } catch (err) {
      console.error("could not release offline data after another tab's wipe", { error: errorText(err) });
    }
  }

  async function removeReadCopy(): Promise<void> {
    await runRemovals(readCopyRemovals(names, localStores), "read copy not cleared");
  }

  async function clearReadCopy(): Promise<void> {
    if (starting !== null) {
      await starting.catch((err: unknown) => {
        console.warn("offline sync failed to start; clearing the read copy anyway", { error: errorText(err) });
      });
    }
    stopSync();
    clearCryptoCache();
    config.queryClient.removeQueries({ queryKey: [...names.queryKeyPrefix] });
    await runRemovals(
      [
        ["other tabs", async () => wipeChannelOf().post("wipe")],
        ["offline database connection", closeOfflineDatabase],
        ...readCopyRemovals(names, localStores),
      ],
      "read copy not cleared",
    );
    refreshCollectionStatus();
  }

  async function clearLocalData(): Promise<void> {
    if (status.get().ownerMismatch !== null) {
      throw new Error("clearLocalData() cannot run while an owner mismatch is open: discard the waiting changes or sign out first");
    }
    if (starting !== null) {
      await starting.catch((err: unknown) => {
        console.warn("offline sync failed to start; wiping what it opened", { error: errorText(err) });
      });
    }
    stopSync();
    clearCryptoCache();
    config.queryClient.removeQueries({ queryKey: [...names.queryKeyPrefix] });
    await runRemovals(
      [
        ["other tabs", async () => wipeChannelOf().post("wipe")],
        ["offline database connection", closeOfflineDatabase],
        ...localDataRemovals(names, localStores),
      ],
      "local data not cleared",
    );
    snapshot.set({ pending: [], discarded: [] });
    patchStatus(status, { pendingCount: 0, lastSyncAt: null, conflictCount: 0, ownerMismatch: null });
    refreshCollectionStatus();
  }

  /** Waiting changes are outbox rows, which the library names with the transaction prefix. */
  const countWaiting = (keys: readonly string[]): number => keys.filter((key) => key.startsWith(OUTBOX_TRANSACTION_PREFIX)).length;

  /** Re-queued changes whose resolution was interrupted are removed again; a conflict whose changes are all queued loses its open
   *  record. Runs after the executor is built and before the gate opens, so nothing it touched has been sent. */
  async function reconcileInterrupted(current: Session): Promise<void> {
    if (versionedCollections.size === 0) return;
    const queued = await current.executor.peekOutbox();
    const counts = new Map<string, number>();
    for (const tx of queued) {
      const conflictId = tx.metadata?.conflictId;
      if (typeof conflictId === "string") counts.set(conflictId, (counts.get(conflictId) ?? 0) + 1);
    }
    const actions = reconcileResolving(holds.list(), counts);
    for (const action of actions) {
      if (action.kind === "delete") {
        await holds.remove(action.conflictId);
        continue;
      }
      console.warn("a conflict resolution was interrupted; its re-queued changes are removed and the conflict is open again", {
        conflict: action.conflictId,
        queued: action.queued,
      });
      for (const tx of queued) {
        if (tx.metadata?.conflictId !== action.conflictId) continue;
        await current.executor.removeFromOutbox(tx.id);
        current.executor.rejectTransaction(tx.id, new Error("the conflict resolution was interrupted; the change was removed"));
      }
      const conflict = holds.get(action.conflictId);
      if (conflict !== undefined) await holds.replace({ ...conflict, resolving: null });
    }
  }

  async function startSync(ownerId: string): Promise<StartResult> {
    patchStatus(status, { accountRefused: null });
    try {
      const outbox = new OutboxStorage(names.outboxDatabase, config.outboxPassphrase);
      const conflicts = await openConflictDatabase(names.conflictDatabase);
      conflictDb = conflicts;
      const waiting = countWaiting(await outbox.keys());
      const held = (await conflicts.conflicts.list()).length;
      const decision = decideOwner({ recorded: owner.get(), requested: ownerId, waiting, conflicts: held });
      if (decision.kind === "proceed" && decision.clearReadCopy) await removeReadCopy();
      if (decision.kind === "proceed" && decision.setOwner) owner.set(ownerId);

      const persisted = await openOfflinePersistence(names.database);
      offlineDatabase = persisted.database;
      const gate = createSendGate((state) => patchStatus(status, { paused: isPauseReason(state) ? state : null }));
      gate.close("starting");
      const ctx = context(gate, ownerId);
      const collections = await createOfflineCollections(
        config.collections,
        {
          queryClient: config.queryClient,
          queryKeyPrefix: names.queryKeyPrefix,
          schemaVersion: config.schemaVersion,
          persisted,
          setReachable: (reachable) => patchStatus(status, { serverReachable: reachable }),
          versions,
          onLoaded: (collection) => {
            try {
              loadTimes.mark(collection, new Date().toISOString());
              refreshCollectionStatus();
            } catch (err) {
              console.warn("could not record when a collection was loaded", { collection, error: errorText(err) });
            }
          },
        },
        { preload: decision.kind === "proceed" },
      );
      if (config.outboxPassphrase === undefined) {
        console.warn("offline outbox is stored unencrypted in this browser's IndexedDB", { database: names.outboxDatabase });
        emit({ type: "storage-warning", message: "the offline outbox is stored unencrypted on this device" });
      }
      if (decision.kind === "proceed" && versionedCollections.size > 0) await holds.attach(conflicts.conflicts);
      await discarded.attach(conflicts.discarded);

      const executor = startOfflineExecutor({
        collections,
        mutationFns: createMutationFns(ctx),
        storage: outbox,
        // The library retries a failed send only when this says so; see retry.ts. The library never caps its retries.
        shouldRetry: retryDecision,
      });
      // The typed collections map and this lookup agree by construction (registry.ts); the cast stays here.
      const byName = collections as unknown as Record<string, OfflineCollection<object> | undefined>;
      const current: Session = { mode: decision.kind === "proceed" ? "running" : "mismatch", ownerId, executor, collections: byName, outbox, gate, ctx };
      await executor.waitForInit();

      if (decision.kind === "mismatch") {
        // Held until discardWaiting() or a sign-out: the session exists for the discard, but nothing is sent or exposed.
        session = current;
        const mismatch = { waiting: decision.waiting, conflicts: decision.conflicts };
        // Only this owner's discarded changes: the other owner's waiting changes stay hidden until the decision.
        snapshot.set({ pending: [], discarded: discarded.readFor(ownerId) });
        patchStatus(status, { ownerMismatch: mismatch, started: false, pendingCount: 0, conflictCount: 0 });
        emit({ type: "owner-mismatch", requestedOwner: ownerId, waiting: mismatch.waiting, conflicts: mismatch.conflicts });
        return { ownerMismatch: mismatch };
      }

      await reconcileInterrupted(current);
      // Published only now: the collections, the conflicts and the outbox are not visible before start() has finished.
      session = current;
      publishConflicts();
      gate.open();
      patchStatus(status, { started: true, pendingCount: executor.getPendingCount(), conflictCount: holds.list().length });
      refreshCollectionStatus();
      await publishOutbox(ctx, executor);
      return { ownerMismatch: null };
    } catch (err) {
      const message = errorText(err);
      emit({ type: "start-failed", message });
      throw err;
    }
  }

  function start(options: { ownerId: string }): Promise<StartResult> {
    validateOwnerId(options.ownerId);
    wipeChannelOf();
    if (starting === null) {
      if (config.serviceWorker !== undefined) registerServiceWorker(config.appId, config.serviceWorker);
      requestedOwner = options.ownerId;
      starting = startSync(options.ownerId);
    } else if (requestedOwner !== options.ownerId) {
      return Promise.reject(new Error(`start() already runs for owner ${String(requestedOwner)}; it cannot start for ${options.ownerId}`));
    }
    return starting;
  }

  function resume(): void {
    const current = requireRunning();
    // The executor's replay loop is still running: the held change is its current step, so opening the gate resumes it and the
    // changes after it follow in order.
    if (!isPauseReason(current.gate.state())) return;
    current.gate.open();
    patchStatus(status, { accountRefused: null });
  }

  /** Stores one change in the outbox and runs `apply` against the collections now. `options.deviceAt` is the time the person
   *  acted. A re-queued change keeps the time and the conflict it replaces. The returned promise resolves when the change is saved. */
  function enqueue(
    name: string,
    apply: () => void,
    options: { deviceAt: string; conflictId?: string | undefined; resolution?: "mine" | "merged" | undefined },
  ): Promise<void> {
    const current = requireRunning();
    const def = config.mutations[name];
    if (def === undefined) throw new Error(`no mutation named ${name} is registered`);
    const metadata: Record<string, unknown> = { deviceAt: options.deviceAt };
    if (options.conflictId !== undefined) metadata.conflictId = options.conflictId;
    if (options.resolution !== undefined) metadata.resolution = options.resolution;
    const tx = current.executor.createOfflineTransaction({
      mutationFnName: name,
      autoCommit: false,
      metadata,
    });
    const inner = tx.mutate(apply);
    const only = inner.mutations[0];
    // `apply` changed nothing (an update that sets the values the row already has): there is nothing to store or send, and a
    // commit would never reach the outbox, so the caller would wait forever.
    if (only === undefined) {
      tx.rollback();
      return Promise.resolve();
    }
    // The base version is what the device last had for the row this change touched. It is informational: it is shown on a
    // held conflict. The send uses the version read at replay time. The metadata object is stored by reference and written to
    // the outbox at commit, so this assignment is in place before commit() below.
    if (versionedCollections.has(def.collection) && inner.mutations.length === 1 && only !== undefined) {
      const baseVersion = versions.get(def.collection, String(only.key));
      if (baseVersion !== undefined) metadata.baseVersion = baseVersion;
    }
    // Only the leader tab persists the outbox; another tab's change is not stored and there is nothing to wait for.
    const persisted = current.executor.isOfflineEnabled
      ? current.outbox.awaitStored(`${OUTBOX_TRANSACTION_PREFIX}${tx.id}`)
      : Promise.resolve();
    // commit() resolves only after the server has answered, so it is not what the caller waits for. A failed save makes it reject
    // too, which is logged here and reported through "queue-failed" below.
    tx.commit().catch((err: unknown) => {
      console.warn("offline transaction did not complete", { mutationFnName: name, error: errorText(err) });
    });
    refreshPending();
    return persisted.then(
      () => {
        refreshPending();
      },
      (err: unknown) => {
        tx.rollback();
        emit(
          queueFailureOf({
            mutationName: name,
            rowKey: only === undefined ? "" : String(only.key),
            description: only === undefined ? name : def.describe(only),
            error: err,
          }),
        );
        refreshPending();
        throw err;
      },
    );
  }

  function queueChange<N extends keyof M & string>(name: N, apply: () => void): Promise<void> {
    return enqueue(name, apply, { deviceAt: deviceTimeNow() });
  }

  /** The collection of the registry key, for a re-queued change. */
  function collectionNamed(current: Session, name: string): OfflineCollection<object> {
    const collection = Object.hasOwn(current.collections, name) ? current.collections[name] : undefined;
    if (collection === undefined) throw new Error(`no collection named ${name} is registered`);
    return collection;
  }

  /** The apply for one re-queued change: a held step is replayed as it was; a merge runs the app's callback. */
  function applyFor(current: Session, change: PlannedChange): () => void {
    if (change.body.kind === "merged") {
      const { theirs, merge } = change.body;
      return () => merge(theirs);
    }
    const step = change.body.step;
    return () => {
      const collection = collectionNamed(current, step.collection);
      if (step.type === "insert") {
        collection.insert(step.modified);
      } else if (step.type === "delete") {
        collection.delete(step.key);
      } else {
        collection.update(step.key, (draft) => {
          Object.assign(draft, step.changes);
        });
      }
    };
  }

  /** Throws when a held change cannot be re-applied to the local row: an update or delete of a row that is no longer there,
   *  or an insert of a row that exists. Called before anything is queued. */
  function checkApplicable(current: Session, step: HeldStep): void {
    const present = collectionNamed(current, step.collection).get(step.key) !== undefined;
    if (step.type === "insert" && present) {
      throw new Error(`row ${String(step.key)} already exists on this device; reload the list before resolving`);
    }
    if (step.type !== "insert" && !present) {
      throw new Error(`row ${String(step.key)} is no longer on this device; reload the list before resolving`);
    }
  }

  const markKindOf = (resolution: ConflictResolution): ResolvingMark["resolution"] => {
    if ("merged" in resolution) return "merged";
    if ("retry" in resolution) return "retry";
    return "mine";
  };

  /** Resolves one held conflict, crash-safely: (1) the conflict is marked `resolving` and the mark is stored; (2) the re-queued
   *  changes are stored, each carrying the conflict id; (3) the conflict is deleted. Reconcile on the next start finishes or
   *  undoes an interrupted run (see conflict-reconcile.ts). */
  async function resolveConflict(id: string, resolution: ConflictResolution): Promise<void> {
    const current = requireRunning();
    if (holds.get(id) === undefined) throw new Error(`no held conflict with id ${id}; it may already be resolved`);
    // A change for the same row that is still in the outbox would be sent in the wrong order against the re-queued changes.
    const stored = await current.executor.peekOutbox();
    const waiting = stored
      .map((tx) => toPendingChange(current.ctx, tx))
      .filter((change) => {
        const found = holds.get(id);
        return found !== undefined && change.collection === found.collection && change.rowKey === found.rowKey;
      });
    if (waiting.length > 0) {
      throw new Error(`${waiting.length} change(s) for this row are still waiting to sync; resolve after they have synced or been held`);
    }
    // Read the conflict again: a change may have joined it while the outbox was read.
    const conflict = holds.get(id);
    if (conflict === undefined) throw new Error(`no held conflict with id ${id}; it may already be resolved`);
    const plan = planResolution(conflict, resolution);
    // Every re-queued change must be applicable before anything changes: a failed apply midway would leave some changes queued
    // and the conflict gone.
    for (const change of plan.changes) {
      if (change.body.kind === "step") checkApplicable(current, change.body.step);
    }
    if (plan.changes.length > 0) {
      await holds.replace({
        ...conflict,
        resolving: { at: new Date().toISOString(), resolution: markKindOf(resolution), planned: plan.changes.length },
      });
    }
    if (plan.version !== null) {
      if ("set" in plan.version) versions.set(conflict.collection, conflict.rowKey, plan.version.set);
      else versions.remove(conflict.collection, conflict.rowKey);
    }
    const saves = plan.changes.map((change) =>
      enqueue(change.mutationName, applyFor(current, change), {
        deviceAt: change.deviceAt,
        conflictId: conflict.id,
        resolution: change.resolution?.kind,
      }),
    );
    const outcomes = await Promise.allSettled(saves);
    const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    if (failed !== undefined) {
      throw new Error(`the resolution was not saved in full (${errorText(failed.reason)}); reload the page to finish it`);
    }
    await holds.remove(conflict.id);
    refresher.touch(conflict.collection);
    refreshPending();
  }

  /** Discards waiting changes (all of them, or one) and, for all, every held conflict. The discarded entries keep the values. */
  async function discardWaitingIn(
    current: Session,
    reason: string,
    only: string | undefined,
  ): Promise<{ changes: number; conflicts: number }> {
    const stored = await current.executor.peekOutbox();
    const targets = only === undefined ? stored : stored.filter((tx) => tx.id === only);
    if (only !== undefined && targets.length === 0) throw new Error(`no waiting change with id ${only}`);
    const heldList: HeldConflict[] = only !== undefined ? [] : current.mode === "running" ? holds.list() : await conflictsOrFail().conflicts.list();
    const waiting = targets.map((tx) => changeRecordOf(current.ctx, tx));
    const plan = planDiscard({ ownerId: current.ownerId, waiting, conflicts: heldList, reason, at: new Date().toISOString() });

    for (const tx of targets) {
      abandoned.add(tx.id);
      await current.executor.removeFromOutbox(tx.id);
      current.executor.rejectTransaction(tx.id, new Error(reason));
    }
    for (const conflict of heldList) {
      if (current.mode === "running") await holds.remove(conflict.id);
      else await conflictsOrFail().conflicts.remove(conflict.id);
    }
    await discarded.record(plan.entries);
    if (only === undefined && isPauseReason(current.gate.state())) {
      current.gate.open();
      patchStatus(status, { accountRefused: null });
    }
    if (current.mode === "running") {
      for (const collection of plan.collections) refresher.touch(collection);
      patchStatus(status, { conflictCount: holds.list().length });
      refreshPending();
    }
    return { changes: plan.waitingCount, conflicts: plan.conflictCount };
  }

  async function discardWaiting(reason: string): Promise<{ changes: number; conflicts: number }> {
    if (reason.trim().length === 0) throw new Error("discardWaiting needs a reason: it is shown to the user with each discarded change");
    const current = requireSession();
    const result = await discardWaitingIn(current, reason, undefined);
    if (current.mode === "mismatch") {
      // The other owner's changes are gone. Stop the mismatch session, remove the read copy that belonged to them, record the
      // new owner and start again as that owner.
      const ownerId = current.ownerId;
      stopSync();
      await closeOfflineDatabase();
      await removeReadCopy();
      owner.set(ownerId);
      requestedOwner = ownerId;
      starting = startSync(ownerId);
      await starting;
    }
    return result;
  }

  async function discardOne(id: string, reason: string): Promise<void> {
    if (reason.trim().length === 0) throw new Error("outbox.discard needs a reason");
    await discardWaitingIn(requireRunning(), reason, id);
  }

  return {
    appId: config.appId,
    names,
    get collections() {
      // Hidden while an owner mismatch waits for a decision: the other owner's rows are never offered to the screens.
      if (session === null || session.mode !== "running") return null;
      return session.collections as unknown as OfflineCollections<C>;
    },
    start,
    queueChange,
    resume,
    clearReadCopy,
    discardWaiting,
    outbox: {
      snapshot: () => snapshot.get(),
      subscribe: snapshot.subscribe,
      refresh: refreshPending,
      discard: discardOne,
    },
    pendingRowKeys: (current = snapshot.get()) => pendingRowKeysOf(current.pending, registry.collectionNames as (keyof C & string)[]),
    conflicts: {
      snapshot: visibleConflicts.get,
      subscribe: visibleConflicts.subscribe,
      resolve: resolveConflict,
      rowKeys: (conflicts = holds.list()) => conflictRowKeys(conflicts, registry.collectionNames as (keyof C & string)[]),
    },
    status: {
      get: status.get,
      subscribe: status.subscribe,
    },
    refreshCollection: (name) => refresher.touch(name),
    clearLocalData,
    announceSignedOut: () => wipeChannelOf().post("signed-out"),
    storageEstimate: estimateStorage,
    requestPersistentStorage,
    rememberAccount: (value) => account.remember(value),
    recallAccount: (parse) => account.recall(parse),
    forgetAccount: () => account.forget(),
  };
}
