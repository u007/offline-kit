/* Persisted read collections. Each one is a TanStack DB collection filled by the app's server read (a query collection)
 * and saved in the OPFS database, so it can be read with no connection. Browser only: called from kit.start(). */
import { createCollection, type Collection } from "@tanstack/db";
import { queryCollectionOptions } from "@tanstack/query-db-collection";
import type { QueryClient } from "@tanstack/react-query";
import type { CollectionDef } from "./define";
import { errorText } from "./errors";
import { isNetworkFailure } from "./network";
import type { OfflinePersistence } from "./persistence";
import type { RowVersions } from "./row-versions";

export type CollectionMap = Record<string, CollectionDef<object>>;

/** The row type a collection definition holds. */
export type RowOf<D> = D extends CollectionDef<infer T> ? T : never;

/** A persisted collection of one row type. Read it with TanStack DB live queries; write it only through queueChange. */
export type OfflineCollection<T extends object> = Collection<T, string | number>;

export type OfflineCollections<C extends CollectionMap> = {
  [K in keyof C]: OfflineCollection<RowOf<C[K]>>;
};

export type CollectionDeps = {
  queryClient: QueryClient;
  /** The React Query key the collection's server read is cached under. Invalidated after each synced change. */
  queryKeyPrefix: readonly string[];
  schemaVersion: number;
  persisted: OfflinePersistence;
  setReachable: (reachable: boolean) => void;
  /** The device's row versions. A refresh of a versioned collection records the versions the server returned. */
  versions: RowVersions;
  /** Called when a collection's server read succeeds, with the collection's registry key. */
  onLoaded(collection: string): void;
};

/** Reads the server's version of each row. A row whose version is not a string or a number is logged and left out, so a
 *  change to it is refused with a reason instead of being sent without a version. */
function versionsOf<T extends object>(name: string, def: CollectionDef<T>, rows: readonly T[]): { rowKey: string; version: string | number }[] {
  const versionOf = def.versionOf;
  if (versionOf === undefined) return [];
  const result: { rowKey: string; version: string | number }[] = [];
  for (const row of rows) {
    let rowKey = "(no key)";
    try {
      rowKey = String(def.getKey(row));
      const version: unknown = versionOf.call(def, row);
      if (typeof version === "string" || typeof version === "number") {
        result.push({ rowKey, version });
      } else {
        console.error("versionOf returned neither a string nor a number; the row is not versioned on this device", { collection: name, rowKey });
      }
    } catch (err) {
      console.error("versionOf or getKey threw; the row is not versioned on this device", { collection: name, rowKey, error: errorText(err) });
    }
  }
  return result;
}

/** Server refresh for a persisted collection. When the server is unreachable (the normal state offline) the rows
 *  already saved on this device are returned unchanged. The failure must not reach the collection: a query that
 *  fails before the collection is ready puts it in an error state, and every later read and write then throws.
 *  Other errors are rethrown. */
async function refreshOrKeepSaved<T>(
  name: string,
  load: () => Promise<T[]>,
  saved: () => T[],
  setReachable: (reachable: boolean) => void,
): Promise<T[]> {
  try {
    const rows = await load();
    setReachable(true);
    return rows;
  } catch (err) {
    if (!isNetworkFailure(err)) throw err;
    setReachable(false);
    console.warn("offline refresh skipped: server unreachable, keeping saved rows", {
      collection: name,
      error: errorText(err),
    });
    return saved();
  }
}

function createPersisted<T extends object>(name: string, def: CollectionDef<T>, deps: CollectionDeps): OfflineCollection<T> {
  // The fallback reads the rows this collection already saved. The variable is assigned before any server read can run,
  // because the read is only triggered by preload(), which is called after createCollection returns.
  let collection: OfflineCollection<T> | undefined;
  // The mark is taken before the server read starts, so a send that finishes during the read is not overwritten by it.
  const load = async (): Promise<T[]> => {
    const mark = deps.versions.mark();
    const rows = await def.load();
    if (def.versionOf !== undefined) deps.versions.absorb(name, versionsOf(name, def, rows), mark);
    deps.onLoaded(name);
    return rows;
  };
  const options = deps.persisted.persistedCollectionOptions({
    ...queryCollectionOptions({
      id: def.id,
      queryClient: deps.queryClient,
      queryKey: [...deps.queryKeyPrefix, def.id],
      queryFn: () =>
        refreshOrKeepSaved(
          name,
          load,
          () => (collection === undefined ? [] : collection.toArray),
          deps.setReachable,
        ),
      getKey: (row: T) => def.getKey(row),
    }),
    persistence: deps.persisted.persistence,
    schemaVersion: deps.schemaVersion,
  });
  collection = createCollection(options);
  return collection;
}

/** Creates one persisted collection per definition on the open database and, unless `preload` is false, loads the rows saved on
 *  the device. A collection that is not preloaded reads nothing from the server or the device until it is subscribed to. */
export async function createOfflineCollections<C extends CollectionMap>(
  defs: C,
  deps: CollectionDeps,
  options: { preload: boolean },
): Promise<OfflineCollections<C>> {
  const built: Record<string, OfflineCollection<object>> = {};
  for (const [name, def] of Object.entries(defs)) {
    built[name] = createPersisted(name, def, deps);
  }
  if (options.preload) await Promise.all(Object.values(built).map((c) => c.preload()));
  // Each value was built from the definition under the same key, so the mapped type holds. TypeScript cannot see that
  // through a Record built in a loop, so the cast goes through unknown, here and only here.
  return built as unknown as OfflineCollections<C>;
}
