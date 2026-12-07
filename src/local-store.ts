/* The slice of localStorage the kit uses. Browser only in practice: `browserLocalStorage()` touches `window` on each call,
 * so importing this module on the server is safe and any call there throws. Callers wrap each call in try/catch and log
 * what they were doing, because storage can be blocked, full or disabled. */
export type KeyValueStore = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

function windowLocalStorage(): Storage {
  if (typeof window === "undefined") throw new Error("localStorage is unavailable: there is no window");
  return window.localStorage;
}

export function browserLocalStorage(): KeyValueStore {
  return {
    getItem: (key) => windowLocalStorage().getItem(key),
    setItem: (key, value) => windowLocalStorage().setItem(key, value),
    removeItem: (key) => windowLocalStorage().removeItem(key),
  };
}
