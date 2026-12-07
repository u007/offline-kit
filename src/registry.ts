/* Validation of the app's configuration: the app id that prefixes every device-side name, and the collection and
 * mutation registry. Throws at createOfflineKit time, so a wrong name fails at start-up and not in the middle of a sync. */
import type { CollectionDef, MutationDef } from "./define";

const APP_ID_RE = /^[a-z0-9-]+$/;

/** The app id prefixes every name on the device. Only lower-case letters, digits and hyphens. */
export function validateAppId(appId: string): void {
  if (!APP_ID_RE.test(appId)) {
    throw new Error(`appId "${appId}" is invalid: use only lower-case letters, digits and hyphens (for example "dmms")`);
  }
}

export function validateSchemaVersion(schemaVersion: number): void {
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
    throw new Error(`schemaVersion must be a positive integer, got ${String(schemaVersion)}`);
  }
}

export type Registry = {
  collectionNames: string[];
  /** TanStack DB collection id to the registry key the app gave it. The outbox stores the registry key. */
  collectionNameById: Map<string, string>;
  mutationNames: string[];
};

/** Checks that collection ids are unique and non-empty, that every mutation names a registered collection, and that
 *  every mutation name is non-empty. Returns the lookups the outbox needs. */
export function buildRegistry(
  collections: Record<string, CollectionDef<object>>,
  mutations: Record<string, MutationDef<string, object>>,
): Registry {
  const collectionNameById = new Map<string, string>();
  for (const [name, def] of Object.entries(collections)) {
    if (name.length === 0) throw new Error("a collection has an empty registry name");
    if (def.id.length === 0) throw new Error(`collection "${name}" has an empty id`);
    const existing = collectionNameById.get(def.id);
    if (existing !== undefined) {
      throw new Error(`collection id "${def.id}" is used by both "${existing}" and "${name}"; ids must be unique`);
    }
    collectionNameById.set(def.id, name);
  }
  for (const [name, def] of Object.entries(mutations)) {
    if (name.length === 0) throw new Error("a mutation has an empty name");
    if (!Object.hasOwn(collections, def.collection)) {
      throw new Error(`mutation "${name}" points at unknown collection "${def.collection}"`);
    }
  }
  return {
    collectionNames: Object.keys(collections),
    collectionNameById,
    mutationNames: Object.keys(mutations),
  };
}

/** Every device-side name the kit uses, derived from the app id. Exposed as `kit.names` so an app can see them. */
export type KitNames = {
  /** OPFS file holding the persisted collections. clearLocalData() removes it. */
  database: string;
  /** IndexedDB database holding the outbox. */
  outboxDatabase: string;
  /** BroadcastChannel used by the multi-tab wipe protocol. */
  wipeChannel: string;
  /** Cache Storage name for signed-in page HTML, shared with sw-template.js. */
  pageCache: string;
  /** IndexedDB database holding the held conflicts and the discarded changes. clearLocalData() deletes it. */
  conflictDatabase: string;
  /** localStorage key that 0.2 used for the discarded-change list. Not written any more; clearLocalData() removes it. */
  discardedKey: string;
  /** localStorage key for the owner of the device's waiting data (the ownerId passed to start()). */
  ownerKey: string;
  /** localStorage key for the per-collection last-loaded times. */
  loadedAtKey: string;
  /** localStorage key for the device's row versions of versioned collections. */
  rowVersionsKey: string;
  /** localStorage key for the remembered account. */
  accountKey: string;
  /** Prefix of every React Query key the kit owns. */
  queryKeyPrefix: readonly ["offline", string];
};

export function deriveNames(appId: string): KitNames {
  return {
    database: `${appId}-offline.sqlite`,
    outboxDatabase: `${appId}-outbox`,
    conflictDatabase: `${appId}-conflicts`,
    wipeChannel: `${appId}-offline-wipe`,
    pageCache: `${appId}-pages`,
    discardedKey: `${appId}.discardedChanges`,
    ownerKey: `${appId}.owner`,
    loadedAtKey: `${appId}.loadedAt`,
    rowVersionsKey: `${appId}.rowVersions`,
    accountKey: `${appId}.lastAccount`,
    queryKeyPrefix: ["offline", appId],
  };
}
