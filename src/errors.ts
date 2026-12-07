/** The message of a caught value, for logs and for the outbox's `lastError`. Never throws. */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
