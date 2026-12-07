/* Debounced refresh of persisted collections. A synced change refreshes only the collection it touched, and a burst of changes
 * to one collection causes one refresh: the first touch starts a timer, later touches before it fires are absorbed. Pure apart
 * from the timers, which are the global ones (vitest fake timers drive them in the tests). */

export type Refresher = {
  touch(collection: string): void;
  /** Cancels every pending refresh without running it. */
  cancel(): void;
};

export function createRefresher(options: { refresh(collection: string): void; delayMs: number }): Refresher {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  return {
    touch(collection) {
      if (timers.has(collection)) return;
      const timer = setTimeout(() => {
        timers.delete(collection);
        options.refresh(collection);
      }, options.delayMs);
      timers.set(collection, timer);
    },
    cancel() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
