/* Browser storage removal and the multi-tab wipe protocol. Browser only.
 *
 * Other tabs of this origin listen on one BroadcastChannel. "wipe" (a wipe has started) makes the receiving tabs release
 * their outbox and OPFS connections. "signed-out" (the server session is revoked) sends them to sign-in. The session
 * cookie is shared by every tab, so a tab must not go to sign-in before the revoke: sign-in would find the session still
 * valid and send the tab back in. */
import { errorText } from "./errors";

export type WipeMessage = "wipe" | "signed-out";

export type WipeChannel = {
  post(message: WipeMessage): void;
  close(): void;
};

export function openWipeChannel(name: string, onMessage: (message: WipeMessage) => void): WipeChannel {
  const channel = new BroadcastChannel(name);
  channel.onmessage = (event: MessageEvent<unknown>) => {
    if (event.data === "wipe" || event.data === "signed-out") {
      onMessage(event.data);
    } else {
      console.warn("ignored an unknown message on the offline wipe channel", { channel: name, data: event.data });
    }
  };
  return { post: (message) => channel.postMessage(message), close: () => channel.close() };
}

/** How long a wipe waits for another tab to release the outbox database before it reports failure. */
const BLOCKED_DELETE_WAIT_MS = 5000;

/** Resolves when the IndexedDB database is deleted. If another connection keeps it open, waits up to
 *  BLOCKED_DELETE_WAIT_MS and then rejects; the delete stays queued and is logged if it completes later. */
export function deleteIndexedDb(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    let timedOut = false;
    let timer: number | undefined;
    request.onsuccess = () => {
      window.clearTimeout(timer);
      if (timedOut) console.warn("IndexedDB delete completed after the wait gave up", { database: name });
      resolve();
    };
    request.onerror = () => {
      window.clearTimeout(timer);
      reject(new Error(`could not delete IndexedDB ${name}: ${String(request.error)}`));
    };
    request.onblocked = () => {
      if (timer !== undefined) return;
      console.warn("IndexedDB delete blocked by an open connection; waiting", { database: name, waitMs: BLOCKED_DELETE_WAIT_MS });
      timer = window.setTimeout(() => {
        timedOut = true;
        reject(new Error(`IndexedDB ${name} is still open in another tab; close the other tabs and sign out again`));
      }, BLOCKED_DELETE_WAIT_MS);
    };
  });
}

/** How long a wipe retries removing an OPFS entry that another tab still has open, before it reports failure. */
const OPFS_BUSY_WAIT_MS = 5000;
const OPFS_BUSY_RETRY_MS = 250;

/** Removes the OPFS database file, its sidecar files, and the VFS temporary directories (`.ahp-*`) that the
 *  OPFSCoopSyncVFS keeps while a connection is open. A temporary directory is removed only when its lock is free,
 *  the same rule the library uses. An absent file is already clear. */
export async function deleteOpfsEntries(prefix: string): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const names: string[] = [];
  for await (const name of root.keys()) {
    if (name.startsWith(prefix) || name.startsWith(".ahp-")) names.push(name);
  }
  for (const name of names) {
    await withBusyRetry(name, () =>
      name.startsWith(".ahp-") ? removeTemporaryDirectory(root, name) : root.removeEntry(name, { recursive: true }),
    );
  }
}

async function removeTemporaryDirectory(root: FileSystemDirectoryHandle, name: string): Promise<void> {
  const removed = await navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
    if (lock === null) return false;
    await root.removeEntry(name, { recursive: true });
    return true;
  });
  if (!removed) throw new DOMException(`temporary directory ${name} is in use`, "NoModificationAllowedError");
}

/** Retries an OPFS removal while another tab still holds the entry open, for a bounded time. Any other error, and a
 *  busy entry after the wait, is thrown. */
async function withBusyRetry(name: string, remove: () => Promise<void>): Promise<void> {
  const deadline = Date.now() + OPFS_BUSY_WAIT_MS;
  for (;;) {
    try {
      await remove();
      return;
    } catch (err) {
      const busy = err instanceof DOMException && err.name === "NoModificationAllowedError";
      if (!busy || Date.now() >= deadline) throw err;
      console.warn("offline entry is open in another tab; retrying", { entry: name, error: errorText(err) });
      await new Promise((resolve) => window.setTimeout(resolve, OPFS_BUSY_RETRY_MS));
    }
  }
}

/** Deletes one Cache Storage cache by name. Used for the signed-in page cache. */
export async function deleteCache(name: string): Promise<void> {
  await caches.delete(name);
}
