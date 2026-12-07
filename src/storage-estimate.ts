/* Storage usage and persistence, from navigator.storage. Browser only: the calls throw where the StorageManager is missing, and
 * the kit passes that failure to the caller. */

export type StorageEstimate = {
  /** Bytes used by this origin, or null when the browser does not report it. */
  usage: number | null;
  /** The browser's quota for this origin, or null when not reported. */
  quota: number | null;
  /** True when the browser has granted persistent storage (it will not evict the data under pressure). */
  persisted: boolean;
};

function storageManager(): StorageManager {
  if (typeof navigator === "undefined" || navigator.storage === undefined) {
    throw new Error("the StorageManager API is not available in this environment");
  }
  return navigator.storage;
}

export async function estimateStorage(): Promise<StorageEstimate> {
  const manager = storageManager();
  const estimate = await manager.estimate();
  const persisted = await manager.persisted();
  return { usage: estimate.usage ?? null, quota: estimate.quota ?? null, persisted };
}

/** Asks the browser to keep this origin's storage. Returns whether it was granted. */
export function requestPersistentStorage(): Promise<boolean> {
  return storageManager().persist();
}
