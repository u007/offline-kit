/* What a failed save of a queued change reports. The kit rolls the optimistic change back, then emits this event and rejects
 * queueChange(). Pure, so the event's fields (including the quota flag) are unit-tested directly. */
import { errorText } from "./errors";
import type { OfflineEvent } from "./outbox";
import { isQuotaError } from "./storage-error";

export type QueueFailure = Extract<OfflineEvent, { type: "queue-failed" }>;

export function queueFailureOf(input: { mutationName: string; rowKey: string; description: string; error: unknown }): QueueFailure {
  return {
    type: "queue-failed",
    mutationName: input.mutationName,
    rowKey: input.rowKey,
    description: input.description,
    error: errorText(input.error),
    quota: isQuotaError(input.error),
  };
}
