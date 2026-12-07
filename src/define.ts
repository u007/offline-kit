/* Declarations the app writes once: a persisted read collection and an offline write. The types flow from these into
 * createOfflineKit, so mutation names, collection names and row types are checked by the compiler. */
import type { RowVersion } from "./conflict";
import type { ChangeStamp } from "./stamp";

/** A collection the app reads offline. `load` is the server read that refreshes it when the server answers. */
export type CollectionDef<T extends object = object> = {
  /** Unique across the app's collections. Used by TanStack DB and the React Query cache. */
  readonly id: string;
  /** The row's key. Must be stable: the outbox refers to rows by it. */
  getKey(row: T): string | number;
  /** The server read. Called on start and after each synced change. */
  load(): Promise<T[]>;
  /** The server's optimistic version of a row (an `updatedAt` string or an integer counter). A collection that has it is
   *  versioned: its changes are sent with the version they were based on, and a change the server refuses for a conflict is
   *  held for a person instead of being discarded. Collections without it keep last-writer-wins replay. */
  versionOf?(row: T): RowVersion;
};

/** A versioned collection: the same as CollectionDef, with `versionOf` required. */
export type VersionedCollectionDef<T extends object = object> = CollectionDef<T> & {
  versionOf(row: T): RowVersion;
};

export function defineCollection<T extends object>(def: VersionedCollectionDef<T>): VersionedCollectionDef<T>;
export function defineCollection<T extends object>(def: CollectionDef<T>): CollectionDef<T>;
export function defineCollection<T extends object>(def: CollectionDef<T>): CollectionDef<T> {
  return def;
}

/** One queued change as the app's describe and send functions read it. It is read-only and covariant in the row type,
 *  so a `MutationDef<"workOrders", WorkOrder>` fits the kit's registry without a cast. */
export type MutationView<T extends object = object> = {
  /** The row key. */
  readonly key: string | number;
  readonly type: "insert" | "update" | "delete";
  readonly original: Readonly<Partial<T>>;
  /** The row after the optimistic change. */
  readonly modified: T;
  /** The fields the change set. */
  readonly changes: Partial<T>;
};

/** What the outbox passes to a mutation's `send`. */
export type SendParams<T extends object = object> = {
  mutation: MutationView<T>;
  /** Sent to the server with the change. The server records it and replays the stored result for a repeat. */
  idempotencyKey: string;
  /** The device time the user acted, from queueChange. Sent as the server's device time. */
  deviceAt: ChangeStamp["deviceAt"];
  /** The row version the server last gave this device, read when the change is sent. The server must refuse the change if its
   *  row has a different version (`assertExpectedVersion`). Undefined for an insert and for an unversioned collection. */
  expectedVersion: RowVersion | undefined;
  /** Set on the first change sent after a person resolved a conflict, so the server can log the resolution. */
  resolution?: "mine" | "merged";
  /** The conflict the resolution answered. Set together with `resolution`. */
  conflictId?: string;
};

/** What `send` must return. A mutation for a versioned collection returns its new version (null for a delete). The check that
 *  this holds is in the kit's `MutationMap` type, which rejects a versioned collection's mutation declared without `true`. */
export type SendResult<V extends boolean> = V extends true ? { version: RowVersion | null } : unknown;

/** An offline write. `collection` names a key of the kit's `collections`. `V` is `true` for a mutation on a versioned collection. */
export type MutationDef<N extends string = string, T extends object = object, V extends boolean = false> = {
  readonly collection: N;
  /** The status-page text for one queued change, for example "status of WO-1 to In Progress". Must not throw for any
   *  change the app can queue. */
  describe(mutation: MutationView<T>): string;
  /** The server call. Must pass `idempotencyKey`, `deviceAt` and `expectedVersion` through. A network failure is rethrown and
   *  retried; a server refusal is final and the change is discarded with the server's message. A conflict is held. */
  send(params: SendParams<T>): Promise<SendResult<V>>;
};

/** Declares an offline write. For a versioned collection pass `true` as the third type argument, and return `{ version }`. */
export function defineMutation<N extends string, T extends object = object, V extends boolean = false>(
  def: MutationDef<N, T, V>,
): MutationDef<N, T, V> {
  return def;
}
