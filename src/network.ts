/* Network-failure handling for route loaders and the outbox. Browser only: on the server a failed call is never a network
 * failure, so the checks return false there. */
import { errorText } from "./errors";

/** True only for the browser's failed-request error (server down, or the device is offline). A server refusal, a 500
 *  or a bug in our code is not a network failure and must keep surfacing. The messages cover Chromium ("Failed to
 *  fetch"), Firefox ("NetworkError when attempting to fetch resource") and Safari ("Load failed"). */
export function isNetworkFailure(err: unknown): err is TypeError {
  if (typeof window === "undefined") return false;
  return err instanceof TypeError && /failed to fetch|networkerror|load failed/i.test(err.message);
}

/** A loader result: the server's data when it answered, or an offline marker when it could not be reached. */
export type Loaded<T> = { offline: false; data: T } | { offline: true; data: null };

/** Runs a server call for a route loader. Only a network failure is tolerated (logged, offline marker returned);
 *  every other error is rethrown. `what` names the call in the log. */
export async function loadOrOffline<T>(what: string, load: () => Promise<T>): Promise<Loaded<T>> {
  try {
    return { offline: false, data: await load() };
  } catch (err) {
    if (!isNetworkFailure(err)) throw err;
    console.warn(`${what}: server unreachable, showing saved data`, { error: errorText(err) });
    return { offline: true, data: null };
  }
}
