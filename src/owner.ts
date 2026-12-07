/* The owner of the device's waiting data: the stable id the app passes to start(). Decides whether a start may replay the
 * outbox, must hold it for a decision, or may begin with a clean read copy. Pure decision (decideOwner) plus a small record
 * kept beside the other device state (createOwnerRecord). The record fails closed: a storage error throws, so start() fails
 * rather than guessing an owner. */
import type { KeyValueStore } from "./local-store";

export type OwnerDecision =
  /** Start normally. `setOwner`: record `requested` as the owner. `clearReadCopy`: remove the read copy first, because it may
   *  belong to someone else. */
  | { kind: "proceed"; setOwner: boolean; clearReadCopy: boolean }
  /** Waiting changes or held conflicts exist and belong to another owner, or to no recorded owner (an upgrade from 0.2). */
  | { kind: "mismatch"; waiting: number; conflicts: number };

export type OwnerInput = {
  recorded: string | null;
  requested: string;
  waiting: number;
  conflicts: number;
};

export function decideOwner(input: OwnerInput): OwnerDecision {
  if (input.recorded === input.requested) return { kind: "proceed", setOwner: false, clearReadCopy: false };
  if (input.waiting + input.conflicts > 0) return { kind: "mismatch", waiting: input.waiting, conflicts: input.conflicts };
  return { kind: "proceed", setOwner: true, clearReadCopy: true };
}

export type OwnerRecord = {
  get(): string | null;
  set(owner: string): void;
  clear(): void;
};

/** Reads and writes the owner under one key. Errors are thrown: an owner that cannot be read must not be guessed. */
export function createOwnerRecord(storage: KeyValueStore, key: string): OwnerRecord {
  return {
    get() {
      const raw = storage.getItem(key);
      if (raw === null || raw === "") return null;
      return raw;
    },
    set(owner) {
      storage.setItem(key, owner);
    },
    clear() {
      storage.removeItem(key);
    },
  };
}

/** The owner id must be a non-empty string: an empty id would match an empty record and defeat the check. */
export function validateOwnerId(ownerId: string): void {
  if (ownerId.trim().length === 0) throw new Error("start() needs an ownerId: a stable id for the signed-in user (or user and tenant)");
}
