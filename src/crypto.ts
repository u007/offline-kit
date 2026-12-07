/* AES-256-GCM helpers for values stored on the device. Client-only: never import this on the server.
 *
 * The key is derived from a passphrase the host page supplies, using PBKDF2. The passphrase is not stored anywhere.
 * Losing it means losing the offline data, which is the intent: clearLocalData() discards the stored data as well.
 *
 * Each encrypted value is stored as base64(salt || iv || ciphertext): a 16-byte salt, a 12-byte IV, then the ciphertext.
 *
 * Key cache: PBKDF2 is expensive (100k iterations), so derived keys are cached in memory per passphrase + salt.
 * The cache holds non-extractable CryptoKeys only, and keys the passphrase by its SHA-256 digest rather than the
 * passphrase itself. Within one page session encryptValue reuses one random salt per passphrase, so repeated
 * writes share one derived key. The stored format is unchanged: every value still carries its own salt, so rows
 * written with a fresh salt (earlier versions) still decrypt. Call clearCryptoCache() on sign-out or local wipe. */
const ALGORITHM = "AES-GCM";
const KEY_BITS = 256;
const IV_BITS = 96;
const SALT_BITS = 128;
const PBKDF2_ITERATIONS = 100_000;
/** Upper bound on cached keys and session salts. Oldest entries are evicted first. */
const CACHE_LIMIT = 16;

const keyCache = new Map<string, Promise<CryptoKey>>();
const sessionSalts = new Map<string, Uint8Array>();

/** Forget every cached key and session salt. Call on sign-out or local wipe so the keys do not outlive the session. */
export function clearCryptoCache(): void {
  keyCache.clear();
  sessionSalts.clear();
}

function evictOldest<V>(map: Map<string, V>): void {
  while (map.size > CACHE_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Cache identity for a passphrase: its SHA-256 digest, so the passphrase string is not kept as a map key. */
async function passphraseId(passphrase: string): Promise<string> {
  return ab2b64(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(passphrase)));
}

/** Return the AES key for passphrase + salt, deriving it at most once. Failed derivations are not cached. */
async function cachedKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const id = `${await passphraseId(passphrase)}:${ab2b64(toArrayBuffer(salt))}`;
  const hit = keyCache.get(id);
  if (hit) return hit;
  const pending = deriveKey(passphrase, toArrayBuffer(salt));
  keyCache.set(id, pending);
  pending.catch(() => {
    if (keyCache.get(id) === pending) keyCache.delete(id);
  });
  evictOldest(keyCache);
  return pending;
}

/** The salt encryptValue uses for this passphrase in this session. Stored per value, so decryption needs no state. */
async function sessionSalt(passphrase: string): Promise<Uint8Array> {
  const id = await passphraseId(passphrase);
  let salt = sessionSalts.get(id);
  if (!salt) {
    salt = crypto.getRandomValues(new Uint8Array(SALT_BITS / 8));
    sessionSalts.set(id, salt);
    evictOldest(sessionSalts);
  }
  return salt;
}

/** Derive an AES-GCM key from a passphrase and salt using PBKDF2-SHA256. */
async function deriveKey(passphrase: string, salt: BufferSource): Promise<CryptoKey> {
  const saltBytes = salt instanceof Uint8Array ? salt : new Uint8Array(salt as ArrayBuffer);
  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), { name: "PBKDF2" }, false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: toArrayBuffer(saltBytes), iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    keyMaterial,
    { name: ALGORITHM, length: KEY_BITS },
    false,
    ["encrypt", "decrypt"],
  );
}

function ab2b64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function b64ab(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toArrayBuffer(buf: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(buf.length);
  copy.set(buf);
  return copy.buffer;
}

/** Encrypt a string value. Returns base64(salt || iv || ciphertext). */
export async function encryptValue(plaintext: string, passphrase: string): Promise<string> {
  const salt = await sessionSalt(passphrase);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BITS / 8));
  const key = await cachedKey(passphrase, salt);
  const encoded = new TextEncoder().encode(plaintext);
  const ciphertext = await crypto.subtle.encrypt({ name: ALGORITHM, iv: toArrayBuffer(iv) }, key, toArrayBuffer(encoded));
  return ab2b64(toArrayBuffer(concat(salt, iv, new Uint8Array(ciphertext))));
}

/** Decrypt a base64(salt || iv || ciphertext) value back to a string. Throws on a wrong passphrase or tampered data. */
export async function decryptValue(ciphertextB64: string, passphrase: string): Promise<string> {
  const data = b64ab(ciphertextB64);
  const salt = data.slice(0, SALT_BITS / 8);
  const iv = data.slice(SALT_BITS / 8, (SALT_BITS + IV_BITS) / 8);
  const ct = data.slice((SALT_BITS + IV_BITS) / 8);
  const key = await cachedKey(passphrase, salt);
  const decrypted = await crypto.subtle.decrypt({ name: ALGORITHM, iv: toArrayBuffer(iv) }, key, toArrayBuffer(ct));
  return new TextDecoder().decode(decrypted);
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

/** Encrypt every value in a record, returning the same shape with encrypted strings. */
export async function encryptRecord<T extends Record<string, unknown>>(
  record: T,
  passphrase: string,
): Promise<{ [K in keyof T]: string }> {
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    result[k] = await encryptValue(JSON.stringify(v), passphrase);
  }
  return result as { [K in keyof T]: string };
}

/** Decrypt every value in an encrypted record. */
export async function decryptRecord<T extends Record<string, unknown>>(
  encrypted: { [K in keyof T]: string },
  passphrase: string,
): Promise<T> {
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(encrypted)) {
    result[k] = JSON.parse(await decryptValue(v, passphrase));
  }
  return result as T;
}
