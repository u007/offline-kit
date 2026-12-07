import { describe, expect, it, vi } from "vitest";
import { createSendGate, isPauseReason } from "./pause";

describe("createSendGate", () => {
  it("starts open: a send does not wait", async () => {
    const gate = createSendGate(() => undefined);
    expect(gate.state()).toBe("open");
    await expect(gate.wait()).resolves.toBeUndefined();
  });

  it("holds a send until it is opened, and reports the pause once", async () => {
    const onChange = vi.fn();
    const gate = createSendGate(onChange);
    expect(gate.close("session-expired")).toBe(true);
    expect(gate.close("session-expired")).toBe(false);
    let released = false;
    const waiting = gate.wait().then(() => {
      released = true;
    });
    await Promise.resolve();
    expect(released).toBe(false);
    gate.open();
    await waiting;
    expect(released).toBe(true);
    expect(onChange.mock.calls.map((c) => c[0])).toEqual(["session-expired", "open"]);
  });

  it("releases every waiter when opened, and opening an open gate does nothing", async () => {
    const onChange = vi.fn();
    const gate = createSendGate(onChange);
    gate.close("account-refused");
    const first = gate.wait();
    const second = gate.wait();
    gate.open();
    gate.open();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("knows which states are pauses (the starting hold is not one)", () => {
    expect(isPauseReason("session-expired")).toBe(true);
    expect(isPauseReason("account-refused")).toBe(true);
    expect(isPauseReason("starting")).toBe(false);
    expect(isPauseReason("open")).toBe(false);
  });
});
