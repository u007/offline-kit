/* The server side of the offline write contract. Server only: nothing here imports a database driver. The app supplies
 * an IdempotencyStore backed by its own database, and calls applyIdempotent inside the same transaction as the change.
 * See docs/SERVER_CONTRACT.md for the table shapes. */
export type { ChangeStamp } from "../stamp";
export { ConflictError, assertExpectedVersion } from "../conflict";
export { CONFLICT_CODE, conflictFromPayload } from "../conflict-payload";
export type { ConflictInfo, ConflictReason, RowVersion } from "../conflict";
export type { ConflictPayload } from "../conflict-payload";

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** A stored key. `action` identifies the operation the key was used for. */
export type StoredKey = { action: string; result: JsonValue };

/** Where the keys are kept. `scope` is what a key is unique within (the app's tenant, for example an organisation).
 *  All three methods run inside the caller's transaction, so the key and the change commit or roll back together.
 *
 *  - `find` returns the stored key once `complete` has run for it.
 *  - `reserve` inserts the key as a placeholder. It returns false when the key already exists, and must not raise an
 *    error for that case (in Postgres: INSERT ... ON CONFLICT DO NOTHING, and check the row count). A concurrent second
 *    request blocks on the first one's uncommitted row, then gets false, then replays the committed result.
 *  - `complete` stores the result for a key this transaction reserved. */
export interface IdempotencyStore {
  find(scope: string, key: string): Promise<StoredKey | null>;
  reserve(scope: string, key: string, action: string): Promise<boolean>;
  complete(scope: string, key: string, result: JsonValue): Promise<void>;
}

export type Applied<R extends JsonValue> = { outcome: "applied"; result: R } | { outcome: "replayed"; result: JsonValue };

function replayOf(stored: StoredKey, input: { scope: string; key: string; action: string }): { outcome: "replayed"; result: JsonValue } {
  if (stored.action !== input.action) {
    throw new Error(`change key ${input.key} in scope ${input.scope} was already used for ${stored.action}, not ${input.action}`);
  }
  return { outcome: "replayed", result: stored.result };
}

/** Runs `run` once per (scope, key). A repeat of a key returns the stored result and runs nothing. A key used for a
 *  different action is refused, because it cannot be a retry of this change. A `run` that throws leaves no key behind
 *  once the caller's transaction rolls back, so the client's retry runs it again.
 *
 *  Call it inside the transaction that makes the change. Without that transaction, the reservation and the change can
 *  commit separately, and a crash between them loses the change or applies it twice. */
export async function applyIdempotent<R extends JsonValue>(
  store: IdempotencyStore,
  input: { scope: string; key: string; action: string },
  run: () => Promise<R>,
): Promise<Applied<R>> {
  const stored = await store.find(input.scope, input.key);
  if (stored !== null) return replayOf(stored, input);

  const reserved = await store.reserve(input.scope, input.key, input.action);
  if (!reserved) {
    // Another request reserved the key between our find and our reserve. Its result is committed by the time reserve
    // returns, so this read sees it.
    const winner = await store.find(input.scope, input.key);
    if (winner === null) throw new Error(`change key ${input.key} in scope ${input.scope} is reserved but has no result`);
    return replayOf(winner, input);
  }

  const result = await run();
  await store.complete(input.scope, input.key, result);
  return { outcome: "applied", result };
}

/** Rejects a device time that is unparseable, too old, or too far in the future. Throws with the reason. */
export function validateDeviceAt(deviceAt: string, now: Date, bounds: { maxAgeMs: number; maxAheadMs: number }): void {
  const at = Date.parse(deviceAt);
  if (Number.isNaN(at)) throw new Error(`device time "${deviceAt}" is not a valid timestamp`);
  if (now.getTime() - at > bounds.maxAgeMs) {
    throw new Error(`device time ${deviceAt} is older than ${bounds.maxAgeMs} ms`);
  }
  if (at - now.getTime() > bounds.maxAheadMs) {
    throw new Error(`device time ${deviceAt} is more than ${bounds.maxAheadMs} ms ahead of the server`);
  }
}

type Entry = { action: string; result: JsonValue | null };

/** An IdempotencyStore in memory, for tests. It is lost on restart and not shared between processes. `transaction`
 *  stands in for the database transaction: it restores the keys if the function throws, as a rollback would. It does
 *  not model concurrent requests. */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private keys = new Map<string, Entry>();

  private id(scope: string, key: string): string {
    return `${scope}\u0000${key}`;
  }

  async find(scope: string, key: string): Promise<StoredKey | null> {
    const entry = this.keys.get(this.id(scope, key));
    if (entry === undefined || entry.result === null) return null;
    return { action: entry.action, result: entry.result };
  }

  async reserve(scope: string, key: string, action: string): Promise<boolean> {
    const id = this.id(scope, key);
    if (this.keys.has(id)) return false;
    this.keys.set(id, { action, result: null });
    return true;
  }

  async complete(scope: string, key: string, result: JsonValue): Promise<void> {
    const id = this.id(scope, key);
    const entry = this.keys.get(id);
    if (entry === undefined || entry.result !== null) {
      throw new Error(`change key ${key} in scope ${scope} was not reserved by this transaction`);
    }
    this.keys.set(id, { action: entry.action, result });
  }

  /** Runs `fn` as one transaction: every key it reserves or completes is undone if `fn` throws. */
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const before = new Map(this.keys);
    try {
      return await fn();
    } catch (err) {
      this.keys = before;
      throw err;
    }
  }
}
