/* Transient send failures: a failed server call that is retried with backoff, not refused. The kit classifies each failed
 * send (outbox.ts, sendChange); the library retries only what this module's hook says to retry. Browser-side, but pure: the
 * network check it calls returns false on the server. */
import { isNetworkFailure } from "./network";

/** Thrown from a send that failed transiently. The change stays in the outbox, and the library retries it with backoff. Its
 *  message is the server's (it becomes the change's `lastError`). */
export class TransientSendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientSendError";
  }
}

/** The default transient test, used only when the app did not configure `isRetryable`: an error whose numeric `status` or
 *  `statusCode` is 500 or more. Anything else (408, 429, an error with no status) is not transient by default; the app
 *  must say so with `isRetryable`. */
export function defaultIsRetryable(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const status: unknown = "status" in err ? err.status : undefined;
  const statusCode: unknown = "statusCode" in err ? err.statusCode : undefined;
  return (typeof status === "number" && status >= 500) || (typeof statusCode === "number" && statusCode >= 500);
}

/** The library's `shouldRetry` hook. A transient failure and a network failure are retried whatever the message says: the
 *  library's default policy refuses any message that contains "400", "401", "403" or "422", so a request id in a 503's
 *  message would otherwise drop the change. Every other error gets undefined, and the library's default applies (the kit
 *  only rethrows unknown errors from code outside sendChange). */
export function retryDecision(error: Error): true | undefined {
  return error instanceof TransientSendError || isNetworkFailure(error) ? true : undefined;
}
