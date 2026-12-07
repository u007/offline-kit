/* The conflict vocabulary shared by the browser kit and the server: the row version, what a conflict says, the ConflictError
 * a server throws, and the version check the server runs. The JSON payload is in conflict-payload.ts. No browser or database
 * imports, so it is unit-tested directly (conflict.test.ts) and imported by both entries. */
import { CONFLICT_CODE, conflictFromPayload, type ConflictPayload } from "./conflict-payload";

/** The server's optimistic version of a row: an `updatedAt` string or an integer counter. */
export type RowVersion = string | number;

/** Why the server refused a versioned change. `changed`: the row moved on since the device loaded it. `locked`: another
 *  user holds a lock on the row. `deleted`: the row no longer exists. */
export type ConflictReason = "changed" | "locked" | "deleted";

/** What the kit needs to hold a conflict. `serverRow` and `serverVersion` are the row as the server has it now. */
export type ConflictInfo = {
  reason: ConflictReason;
  serverRow?: unknown;
  serverVersion?: RowVersion;
  lockedBy?: string;
};

/** Thrown by a server function when a versioned change no longer applies. The kit holds the change as a conflict for a
 *  person to resolve instead of discarding it. The message is for logs; the fields are what the kit reads. */
export class ConflictError extends Error {
  readonly code = CONFLICT_CODE;
  readonly reason: ConflictReason;
  readonly serverRow?: unknown;
  readonly serverVersion?: RowVersion;
  readonly lockedBy?: string;

  constructor(info: ConflictInfo, message?: string) {
    super(message ?? conflictMessage(info));
    this.name = "ConflictError";
    this.reason = info.reason;
    if (info.serverRow !== undefined) this.serverRow = info.serverRow;
    if (info.serverVersion !== undefined) this.serverVersion = info.serverVersion;
    if (info.lockedBy !== undefined) this.lockedBy = info.lockedBy;
  }

  /** The JSON form. Fields that are not set are left out, so the payload round-trips through JSON unchanged. */
  toConflictPayload(): ConflictPayload {
    const payload: ConflictPayload = { code: CONFLICT_CODE, reason: this.reason, message: this.message };
    if (this.serverRow !== undefined) payload.serverRow = this.serverRow;
    if (this.serverVersion !== undefined) payload.serverVersion = this.serverVersion;
    if (this.lockedBy !== undefined) payload.lockedBy = this.lockedBy;
    return payload;
  }
}

function conflictMessage(info: ConflictInfo): string {
  if (info.reason === "deleted") return "the row was deleted on the server";
  if (info.reason === "locked") return `the row is locked${info.lockedBy === undefined ? "" : " by " + info.lockedBy}`;
  return "the row changed on the server since this device loaded it";
}

/** The version check a server runs for a versioned change. `expected` is the version the device sent; `undefined` means no
 *  check (an insert, or a collection that is not versioned). `current` is the row's version now, or `undefined` when the row is
 *  gone. Throws a ConflictError when the versions differ.
 *
 *  Call it on the row the server has just read in the same transaction as the change, and keep the comparison in the UPDATE
 *  (`WHERE id = ? AND version = ?`) so a concurrent write cannot slip between the check and the change. */
export function assertExpectedVersion(current: RowVersion | undefined, expected: RowVersion | undefined, row: unknown): void {
  if (expected === undefined) return;
  if (current === undefined) throw new ConflictError({ reason: "deleted" });
  if (current !== expected) {
    throw new ConflictError({ reason: "changed", serverRow: row, serverVersion: current });
  }
}

/** The kit's default conflict classifier: recognises a ConflictError, or an object whose top level carries the conflict
 *  payload. Returns null for any other error, which is then a refusal. Apps whose server errors lose their fields in transit
 *  pass their own `isConflict` that reads the payload they send. */
export function defaultIsConflict(err: unknown): ConflictInfo | null {
  if (err instanceof ConflictError) {
    const info: ConflictInfo = { reason: err.reason };
    if (err.serverRow !== undefined) info.serverRow = err.serverRow;
    if (err.serverVersion !== undefined) info.serverVersion = err.serverVersion;
    if (err.lockedBy !== undefined) info.lockedBy = err.lockedBy;
    return info;
  }
  if (typeof err === "object" && err !== null && "code" in err && err.code === CONFLICT_CODE) {
    return conflictFromPayload(err);
  }
  return null;
}
