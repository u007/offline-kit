/** The change key and device time for one user action. Every server call that changes state takes one. */
export type ChangeStamp = {
  /** Random per queued change. The server records it with the change and replays the stored result for a repeat. */
  idempotencyKey: string;
  /** The device clock when the user acted, ISO-8601 UTC. */
  deviceAt: string;
  /** The row version the screen loaded. When present the server refuses the change if the row moved on since. */
  expectedUpdatedAt?: string;
};

/** The device clock as an ISO-8601 string. */
export function deviceTimeNow(): string {
  return new Date().toISOString();
}

/** A stamp for one user action. Pass the `updatedAt` the screen loaded to make the change optimistic. */
export function newChangeStamp(expectedUpdatedAt?: string): ChangeStamp {
  const stamp = { idempotencyKey: crypto.randomUUID(), deviceAt: deviceTimeNow() };
  return expectedUpdatedAt === undefined ? stamp : { ...stamp, expectedUpdatedAt };
}
