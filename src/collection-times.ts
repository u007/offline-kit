/* Per-collection "last loaded from the server" times, kept on the device beside the read copy. Persisted, so the app can show
 * how old the offline data is after a reload. clearReadCopy() removes them with the read copy. Browser storage is passed in,
 * so the logic is tested with an in-memory store. */
import { errorText } from "./errors";
import type { KeyValueStore } from "./local-store";

export type LoadTimes = {
  read(): Record<string, string>;
  mark(collection: string, at: string): void;
  clear(): void;
};

/** A stored value that is not an object of strings is logged and ignored: the times are informational, never used for a decision. */
function parse(raw: string | null, key: string): Record<string, string> {
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn("collection load times are not valid JSON; ignoring them", { key, error: errorText(err) });
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    console.warn("collection load times have an unexpected shape; ignoring them", { key });
    return {};
  }
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value === "string") result[name] = value;
  }
  return result;
}

export function createLoadTimes(storage: KeyValueStore, key: string): LoadTimes {
  return {
    read() {
      return parse(storage.getItem(key), key);
    },
    mark(collection, at) {
      const next = { ...parse(storage.getItem(key), key), [collection]: at };
      storage.setItem(key, JSON.stringify(next));
    },
    clear() {
      storage.removeItem(key);
    },
  };
}
