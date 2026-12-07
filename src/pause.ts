/* The send gate. The outbox executor calls every change's send through this gate, so the kit can hold the whole queue at the
 * send step without disposing the executor:
 * - "starting": held while start() reconciles interrupted re-queues. Released by the kit, never by the app.
 * - "session-expired" / "account-refused": held until the app calls resume() (or discards the refused changes).
 * The change in flight stays in the outbox with its retry count untouched: it is not discarded and not rescheduled, it waits
 * at the gate and is sent again, with the same idempotency key, when the gate opens. Pure, so it is unit-tested directly. */

export type PauseReason = "session-expired" | "account-refused";
export type GateState = "open" | "starting" | PauseReason;

export type SendGate = {
  state(): GateState;
  /** Holds every send. Returns true when the gate was open, so the caller reports a new pause once. */
  close(reason: "starting" | PauseReason): boolean;
  /** Releases every held send. Calling it on an open gate does nothing. */
  open(): void;
  /** Resolves when the gate is open (at once if it already is). A held send awaits this before it calls the server. */
  wait(): Promise<void>;
};

export function isPauseReason(state: GateState): state is PauseReason {
  return state === "session-expired" || state === "account-refused";
}

export function createSendGate(onChange: (state: GateState) => void): SendGate {
  let state: GateState = "open";
  let waiters: Array<() => void> = [];
  const set = (next: GateState) => {
    if (state === next) return;
    state = next;
    onChange(next);
  };
  return {
    state: () => state,
    close(reason) {
      const wasOpen = state === "open";
      set(reason);
      return wasOpen;
    },
    open() {
      if (state === "open") return;
      set("open");
      const released = waiters;
      waiters = [];
      for (const release of released) release();
    },
    wait() {
      if (state === "open") return Promise.resolve();
      return new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    },
  };
}
