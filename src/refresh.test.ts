import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRefresher } from "./refresh";

describe("createRefresher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refreshes only the collections that were touched", () => {
    const refresh = vi.fn();
    const refresher = createRefresher({ refresh, delayMs: 100 });
    refresher.touch("workOrders");
    vi.advanceTimersByTime(100);
    expect(refresh.mock.calls).toEqual([["workOrders"]]);
  });

  it("refreshes a collection once for a burst of changes", () => {
    const refresh = vi.fn();
    const refresher = createRefresher({ refresh, delayMs: 100 });
    refresher.touch("workOrders");
    refresher.touch("workOrders");
    vi.advanceTimersByTime(50);
    refresher.touch("workOrders");
    vi.advanceTimersByTime(100);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes each touched collection separately", () => {
    const refresh = vi.fn();
    const refresher = createRefresher({ refresh, delayMs: 10 });
    refresher.touch("a");
    refresher.touch("b");
    vi.advanceTimersByTime(10);
    expect(refresh.mock.calls).toEqual([["a"], ["b"]]);
  });

  it("cancels pending refreshes without running them", () => {
    const refresh = vi.fn();
    const refresher = createRefresher({ refresh, delayMs: 10 });
    refresher.touch("a");
    refresher.cancel();
    vi.advanceTimersByTime(50);
    expect(refresh).not.toHaveBeenCalled();
  });
});
