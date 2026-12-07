/* IndexedDB storage for the offline outbox. Browser only.
 *
 * Replaces @tanstack/offline-transactions' built-in IndexedDBAdapter, which opens a connection and never closes it.
 * That connection blocks indexedDB.deleteDatabase() on sign-out, both in this tab and in every other tab with the app
 * open. This adapter closes its connection and refuses further use (retire) when clearLocalData() wipes the store in
 * this tab or another tab asks to delete it (the versionchange event).
 *
 * Encryption (only when a passphrase is passed; the kit passes none unless the app sets outboxPassphrase):
 * - Current envelope: "v2:" + base64(iv || ciphertext), AES-256-GCM with a 12-byte random IV per value. The PBKDF2
 *   key is derived once per store from the passphrase and one random salt kept in a reserved record of the same store.
 * - Legacy envelope (written before v2): base64(salt || iv || ciphertext) with a fresh salt per value. Still readable
 *   through decryptValue() in crypto.ts.
 * - Anything else is a plaintext row and is returned unchanged, so enabling a passphrase later does not wedge rows
 *   written before it. An encrypted row read without a passphrase is an error, never returned as ciphertext. */
import type { StorageAdapter } from "@tanstack/offline-transactions";
import { decryptValue } from "./crypto";

const STORE_NAME = "transactions";
const SCHEMA_VERSION = 1;

/** Reserved record holding the store's PBKDF2 salt. The NUL prefix keeps it apart from any transaction key. */
const SALT_KEY = "\u0000offline-kit:salt";
const V2_PREFIX = "v2:";
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BITS = 256;
const PBKDF2_ITERATIONS = 100_000;
const LEGACY_MIN_BYTES = SALT_BYTES + IV_BYTES + TAG_BYTES;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export type StoredValueKind = "v2" | "legacy" | "plaintext";

/** Tells an encrypted row from a plaintext one. Outbox rows are JSON, which never matches the base64 pattern. */
export function classifyStoredValue(value: string): StoredValueKind {
  if (value.startsWith(V2_PREFIX)) return "v2";
  if (value.length % 4 === 0 && BASE64_RE.test(value) && decodedLength(value) >= LEGACY_MIN_BYTES) return "legacy";
  return "plaintext";
}

function decodedLength(b64: string): number {
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return (b64.length / 4) * 3 - padding;
}

/** The outcome of one write, kept until someone awaits it (see awaitStored). */
type WriteOutcome = { ok: true } | { ok: false; error: unknown };

/** How many write outcomes are kept for a caller that has not asked for them yet. Old ones are dropped first. */
const OUTCOMES_KEPT = 200;

export class OutboxStorage implements StorageAdapter {
  private readonly dbName: string;
  private readonly passphrase: string | undefined;
  private db: IDBDatabase | null = null;
  private opening: Promise<IDBDatabase> | null = null;
  private retired = false;
  /** The derived store key, shared by every encrypt and decrypt of this store. Dropped with the data. */
  private storeKey: Promise<CryptoKey> | null = null;
  /** Callers waiting for a key's next write to settle. */
  private readonly waiters = new Map<string, Array<(outcome: WriteOutcome) => void>>();
  /** Outcomes of writes nobody was waiting for, oldest first. */
  private readonly outcomes = new Map<string, WriteOutcome>();

  /** Resolves when the next write of `key` has committed, and rejects when that write fails (for example with a quota error).
   *  Call it in the same turn as the write that is expected: an outcome already recorded for the key is returned at once. */
  awaitStored(key: string): Promise<void> {
    const known = this.outcomes.get(key);
    if (known !== undefined) {
      this.outcomes.delete(key);
      return known.ok ? Promise.resolve() : Promise.reject(known.error);
    }
    return new Promise<void>((resolve, reject) => {
      const list = this.waiters.get(key) ?? [];
      list.push((outcome) => {
        if (outcome.ok) resolve();
        else reject(outcome.error);
      });
      this.waiters.set(key, list);
    });
  }

  private settle(key: string, outcome: WriteOutcome): void {
    const list = this.waiters.get(key);
    if (list === undefined) {
      this.outcomes.set(key, outcome);
      if (this.outcomes.size > OUTCOMES_KEPT) {
        const oldest = this.outcomes.keys().next();
        if (oldest.done !== true) this.outcomes.delete(oldest.value);
      }
      return;
    }
    this.waiters.delete(key);
    for (const notify of list) notify(outcome);
  }

  constructor(dbName: string, passphrase?: string) {
    this.dbName = dbName;
    this.passphrase = passphrase;
  }

  private async encrypt(value: string): Promise<string> {
    if (!this.passphrase) return value;
    const key = await this.getStoreKey();
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: toArrayBuffer(iv) }, key, toArrayBuffer(new TextEncoder().encode(value)));
    return V2_PREFIX + toBase64(concat(iv, new Uint8Array(ciphertext)));
  }

  private async decrypt(raw: string | null): Promise<string | null> {
    if (raw === null || raw === "") return raw;
    const kind = classifyStoredValue(raw);
    if (kind === "plaintext") return raw;
    if (!this.passphrase) {
      throw new Error(`offline outbox ${this.dbName} has an encrypted row but no key is configured`);
    }
    if (kind === "legacy") return decryptValue(raw, this.passphrase);
    const key = await this.getStoreKey();
    const data = fromBase64(raw.slice(V2_PREFIX.length));
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(data.slice(0, IV_BYTES)) },
      key,
      toArrayBuffer(data.slice(IV_BYTES)),
    );
    return new TextDecoder().decode(plaintext);
  }

  /** The store key, derived at most once per store. Concurrent callers share the same promise. */
  private getStoreKey(): Promise<CryptoKey> {
    if (this.storeKey === null) {
      const key = this.readOrCreateSalt()
        .then((salt) => deriveStoreKey(this.passphrase ?? "", salt))
        .catch((err: unknown) => {
          if (this.storeKey === key) this.storeKey = null;
          throw err;
        });
      this.storeKey = key;
    }
    return this.storeKey;
  }

  /** Reads the store's salt, creating it on first use. The read and the write share one readwrite transaction, so two
   *  tabs starting at once cannot each keep a different salt. */
  private async readOrCreateSalt(): Promise<Uint8Array> {
    const transaction = await this.transaction("readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const fresh = toBase64(crypto.getRandomValues(new Uint8Array(SALT_BYTES)));
    const found: { salt: string | null } = { salt: null };
    const request = store.get(SALT_KEY);
    request.onsuccess = () => {
      const result: unknown = request.result;
      if (typeof result === "string") {
        found.salt = result;
      } else {
        found.salt = fresh;
        store.put(fresh, SALT_KEY);
      }
    };
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    });
    if (found.salt === null) throw new Error(`offline outbox ${this.dbName}: salt was not read`);
    return fromBase64(found.salt);
  }

  /** Closes the connection and refuses further use. Called when the local data is being wiped. */
  retire(): void {
    this.retired = true;
    this.closeConnection();
    this.opening = null;
    this.storeKey = null;
  }

  private closeConnection(): void {
    if (this.db === null) return;
    this.db.close();
    this.db = null;
  }

  private openDB(): Promise<IDBDatabase> {
    if (this.retired) {
      return Promise.reject(new Error(`offline outbox ${this.dbName} was cleared and is no longer in use`));
    }
    if (this.db !== null) return Promise.resolve(this.db);
    if (this.opening === null) {
      this.opening = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(this.dbName, SCHEMA_VERSION);
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
        };
        request.onerror = () => {
          this.opening = null;
          reject(new Error(`could not open IndexedDB ${this.dbName}: ${String(request.error)}`));
        };
        request.onsuccess = () => {
          const db = request.result;
          this.opening = null;
          if (this.retired) {
            db.close();
            reject(new Error(`offline outbox ${this.dbName} was cleared while opening`));
            return;
          }
          db.onversionchange = () => {
            // Another tab is deleting the outbox (a wipe). Retire this copy so polling here cannot recreate an empty one.
            console.warn("another tab is clearing the offline outbox; this tab stops using it", { database: this.dbName });
            this.retire();
          };
          this.db = db;
          resolve(db);
        };
      });
    }
    return this.opening;
  }

  private async transaction(mode: IDBTransactionMode): Promise<IDBTransaction> {
    const db = await this.openDB();
    return db.transaction(STORE_NAME, mode);
  }

  async get(key: string): Promise<string | null> {
    const store = (await this.transaction("readonly")).objectStore(STORE_NAME);
    const raw = await new Promise<string | null>((resolve, reject) => {
      const request = store.get(key);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result ?? null);
    });
    return this.decrypt(raw);
  }

  async set(key: string, value: string): Promise<void> {
    try {
      const encrypted = await this.encrypt(value);
      const transaction = await this.transaction("readwrite");
      await completeWrite(transaction, () => transaction.objectStore(STORE_NAME).put(encrypted, key));
    } catch (error) {
      this.settle(key, { ok: false, error });
      throw error;
    }
    this.settle(key, { ok: true });
  }

  async delete(key: string): Promise<void> {
    const transaction = await this.transaction("readwrite");
    return completeWrite(transaction, () => transaction.objectStore(STORE_NAME).delete(key));
  }

  async keys(): Promise<string[]> {
    const store = (await this.transaction("readonly")).objectStore(STORE_NAME);
    return new Promise((resolve, reject) => {
      const request = store.getAllKeys();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result.map((key) => String(key)).filter((key) => key !== SALT_KEY));
    });
  }

  async clear(): Promise<void> {
    const transaction = await this.transaction("readwrite");
    this.storeKey = null;
    return completeWrite(transaction, () => transaction.objectStore(STORE_NAME).clear());
  }
}

/** Derives the store's AES-GCM key: PBKDF2-SHA256, 100k iterations, the same parameters as crypto.ts. */
async function deriveStoreKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: toArrayBuffer(salt), iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: KEY_BITS },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Resolves when the transaction commits; rejects if it aborts. Errors are not swallowed. */
function completeWrite(transaction: IDBTransaction, write: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    write();
  });
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((a, b) => a + b.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    result.set(p, offset);
    offset += p.length;
  }
  return result;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
