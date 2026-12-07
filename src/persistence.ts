/* Opens the OPFS database that holds the persisted collections. Browser only. The package is imported dynamically so a
 * server bundle that imports the kit never loads the WA-SQLite worker. */
import type { openBrowserWASQLiteOPFSDatabase, persistedCollectionOptions } from "@tanstack/browser-db-sqlite-persistence";

/** The open OPFS database connection. close() releases its worker and file handle, which must happen before the file
 *  can be removed. */
export type OfflineDatabase = Awaited<ReturnType<typeof openBrowserWASQLiteOPFSDatabase>>;

export type OfflinePersistence = {
  database: OfflineDatabase;
  persistedCollectionOptions: typeof persistedCollectionOptions;
  persistence: ReturnType<
    Awaited<typeof import("@tanstack/browser-db-sqlite-persistence")>["createBrowserWASQLitePersistence"]
  >;
};

/** Opens the OPFS database. The caller owns `database` and must close it when the local data is wiped. */
export async function openOfflinePersistence(databaseName: string): Promise<OfflinePersistence> {
  const { createBrowserWASQLitePersistence, openBrowserWASQLiteOPFSDatabase, persistedCollectionOptions } = await import(
    "@tanstack/browser-db-sqlite-persistence"
  );
  const database = await openBrowserWASQLiteOPFSDatabase({ databaseName });
  return { database, persistedCollectionOptions, persistence: createBrowserWASQLitePersistence({ database }) };
}
