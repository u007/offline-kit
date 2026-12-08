/* Removal of the device's local stores. The kit's clearLocalData() and clearReadCopy(), and the standalone clearOfflineData(appId)
 * for a page where no kit is running (a sign-in page), remove the same stores through the same lists, so the set is defined once
 * here. Browser only: every removal touches browser storage. */
import { createLoadTimes, type LoadTimes } from "./collection-times";
import { clearCryptoCache } from "./crypto";
import { errorText } from "./errors";
import { browserLocalStorage, type KeyValueStore } from "./local-store";
import { createOwnerRecord, type OwnerRecord } from "./owner";
import { deriveNames, validateAppId, type KitNames } from "./registry";
import { createAccountMemory, type AccountMemory } from "./remembered-account";
import { createRowVersions, type RowVersions } from "./row-versions";
import { deleteCache, deleteIndexedDb, deleteOpfsEntries, openWipeChannel } from "./wipe";

/** A named removal. The name is what a failure message reports. */
export type Removal = [string, () => Promise<void>];

/** The device-side stores that are kept in browser key-value storage, opened for one app. */
export type LocalStores = {
  storage: KeyValueStore;
  versions: RowVersions;
  account: AccountMemory;
  loadTimes: LoadTimes;
  owner: OwnerRecord;
};

export function createLocalStores(names: KitNames, storage: KeyValueStore): LocalStores {
  return {
    storage,
    versions: createRowVersions(storage, names.rowVersionsKey),
    account: createAccountMemory(storage, names.accountKey),
    loadTimes: createLoadTimes(storage, names.loadedAtKey),
    owner: createOwnerRecord(storage, names.ownerKey),
  };
}

/** Runs each removal even when an earlier one fails. The thrown error names each store that was not cleared. */
export async function runRemovals(steps: Removal[], failurePrefix: string): Promise<void> {
  const failures: string[] = [];
  for (const [store, step] of steps) {
    try {
      await step();
    } catch (err) {
      console.error("could not clear local offline data", { store, error: errorText(err) });
      failures.push(`${store} (${errorText(err)})`);
    }
  }
  if (failures.length > 0) throw new Error(`${failurePrefix}: ${failures.join("; ")}`);
}

/** The read copy: everything the device keeps from the server. It is never the only copy of a change. */
export function readCopyRemovals(names: KitNames, stores: LocalStores): Removal[] {
  return [
    ["offline database file", () => deleteOpfsEntries(names.database)],
    ["page cache", () => deleteCache(names.pageCache)],
    ["row versions", async () => stores.versions.clear()],
    ["remembered account", async () => stores.account.forget()],
    ["collection load times", async () => stores.loadTimes.clear()],
  ];
}

/** Everything one app keeps on the device: the outbox, the read copy, the held and discarded changes, the owner record and the
 *  legacy 0.2 discarded-change list. */
export function localDataRemovals(names: KitNames, stores: LocalStores): Removal[] {
  return [
    ["outbox", () => deleteIndexedDb(names.outboxDatabase)],
    ...readCopyRemovals(names, stores),
    ["held and discarded changes", () => deleteIndexedDb(names.conflictDatabase)],
    ["owner record", async () => stores.owner.clear()],
    ["legacy discarded-change list", async () => stores.storage.removeItem(names.discardedKey)],
  ];
}

/** Removes every local store of the kit for `appId`, with no kit instance: for a sign-in page where no kit is running. It tells the
 *  other tabs of the origin to release their connections first, as clearLocalData() does. Rejects, naming each store that was not
 *  cleared, when a removal fails. Call it before the server sign-out, and only when nothing is waiting: it discards the outbox. */
export async function clearOfflineData(appId: string): Promise<void> {
  validateAppId(appId);
  const names = deriveNames(appId);
  const stores = createLocalStores(names, browserLocalStorage());
  clearCryptoCache();
  const wipe = openWipeChannel(names.wipeChannel, () => undefined);
  try {
    await runRemovals([["other tabs", async () => wipe.post("wipe")], ...localDataRemovals(names, stores)], "local data not cleared");
  } finally {
    wipe.close();
  }
}
