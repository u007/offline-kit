/* The conflict payload: the JSON form a server sends for a conflict, and the reader the client uses to recognise it. Pure
 * (no browser, database or server imports), so both the core entry and the server entry re-export it. */
import type { ConflictInfo, ConflictReason } from "./conflict";

/** The `code` every conflict payload carries, so a client can recognise one in any JSON response. The value is
 *  "OFFLINE_CONFLICT". */
export const CONFLICT_CODE = "OFFLINE_CONFLICT" as const;

/** The JSON form of a conflict. `ConflictError.toConflictPayload()` returns it; `conflictFromPayload()` reads it back. */
export type ConflictPayload = ConflictInfo & { code: typeof CONFLICT_CODE; message: string };

const REASONS: readonly ConflictReason[] = ["changed", "locked", "deleted"];

function isConflictReason(value: unknown): value is ConflictReason {
  return REASONS.some((reason) => reason === value);
}

/** Reads a conflict payload from JSON. Returns null when the value is not a conflict payload (no `code`). A value that has the
 *  code but a malformed body throws, because it is a server bug and must not be read as a refusal. */
export function conflictFromPayload(json: unknown): ConflictInfo | null {
  if (typeof json !== "object" || json === null || !("code" in json) || json.code !== CONFLICT_CODE) return null;
  const reason: unknown = "reason" in json ? json.reason : undefined;
  if (!isConflictReason(reason)) {
    throw new Error(`conflict payload has an unknown reason: ${JSON.stringify(reason)}`);
  }
  const info: ConflictInfo = { reason };
  if ("serverRow" in json && json.serverRow !== undefined) info.serverRow = json.serverRow;
  if ("serverVersion" in json && json.serverVersion !== undefined) {
    if (typeof json.serverVersion !== "string" && typeof json.serverVersion !== "number") {
      throw new Error("conflict payload has a serverVersion that is neither a string nor a number");
    }
    info.serverVersion = json.serverVersion;
  }
  if ("lockedBy" in json && json.lockedBy !== undefined) {
    if (typeof json.lockedBy !== "string") throw new Error("conflict payload has a lockedBy that is not a string");
    info.lockedBy = json.lockedBy;
  }
  return info;
}
