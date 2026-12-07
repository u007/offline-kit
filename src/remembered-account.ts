/* The account that last signed in on this device, kept so the app shell can open offline. It is an identity hint only:
 * it grants no server access, and the app must clear it on sign-out and session expiry (kit.clearLocalData does). */
import { errorText } from "./errors";
import type { KeyValueStore } from "./local-store";

export type AccountMemory = {
  /** Stores the account as JSON. The account must be JSON-serialisable. */
  remember(account: object): void;
  /** Returns the stored account, or null when none is stored or `parse` rejects it. A rejected value is forgotten. */
  recall<A>(parse: (raw: unknown) => A | null): A | null;
  forget(): void;
};

export function createAccountMemory(storage: KeyValueStore, key: string): AccountMemory {
  const forget = () => {
    try {
      storage.removeItem(key);
    } catch (err) {
      console.warn("could not forget the remembered account", { key, error: errorText(err) });
    }
  };

  return {
    remember(account) {
      try {
        storage.setItem(key, JSON.stringify(account));
      } catch (err) {
        console.warn("could not remember the signed-in account for offline use", { key, error: errorText(err) });
      }
    },
    recall(parse) {
      let raw: string | null;
      try {
        raw = storage.getItem(key);
      } catch (err) {
        console.warn("could not read the remembered account", { key, error: errorText(err) });
        return null;
      }
      if (raw === null) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        console.warn("remembered account is not valid JSON; treating as signed out", { key, error: errorText(err) });
        forget();
        return null;
      }
      const account = parse(parsed);
      if (account === null) {
        console.warn("remembered account was rejected by the app's parser; treating as signed out", { key });
        forget();
      }
      return account;
    },
    forget,
  };
}
