import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { silentLogger } from "../testing/logger.js";
import { ManagedStream, type DataStream } from "./managed-stream.js";

class FakeStream<T> implements DataStream<T> {
  cancelled = false;
  private readonly data: ((m: T) => void)[] = [];
  private readonly errors: ((e: Error) => void)[] = [];
  private readonly ends: (() => void)[] = [];

  on(event: "data", listener: (m: T) => void): void;
  on(event: "error", listener: (e: Error) => void): void;
  on(event: "end", listener: () => void): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): void {
    if (event === "data") this.data.push(listener);
    else if (event === "error") this.errors.push(listener);
    else if (event === "end") this.ends.push(listener);
  }
  cancel(): void {
    this.cancelled = true;
  }
  emitData(m: T): void {
    for (const h of this.data) h(m);
  }
  emitError(e: Error): void {
    for (const h of this.errors) h(e);
  }
  emitEnd(): void {
    for (const h of this.ends) h();
  }
}

describe("ManagedStream", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const opened: FakeStream<number>[] = [];
    const received: number[] = [];
    const ms = new ManagedStream<number>({
      label: "test",
      open: () => {
        const s = new FakeStream<number>();
        opened.push(s);
        return s;
      },
      onData: (m) => received.push(m),
      logger: silentLogger,
      backoff: { baseMs: 100, maxMs: 1000 },
    });
    return { opened, received, ms };
  }

  it("opens on start and forwards data", () => {
    const { opened, received, ms } = setup();
    ms.start();
    expect(opened).toHaveLength(1);
    opened[0]!.emitData(1);
    expect(received).toEqual([1]);
    expect(ms.isReconnecting()).toBe(false);
    ms.close();
  });

  it("reconnects (resubscribes) after an error and resumes data", async () => {
    const { opened, received, ms } = setup();
    ms.start();
    opened[0]!.emitData(1);

    opened[0]!.emitError(new Error("upstream died"));
    expect(ms.isReconnecting()).toBe(true);
    expect(opened).toHaveLength(1); // not yet reopened

    await vi.advanceTimersByTimeAsync(1500); // fire backoff timer
    expect(opened).toHaveLength(2); // reopened == resubscribed
    expect(ms.isReconnecting()).toBe(false);

    opened[1]!.emitData(2);
    expect(received).toEqual([1, 2]);
    ms.close();
  });

  it("reconnects on stream end too", async () => {
    const { opened, ms } = setup();
    ms.start();
    opened[0]!.emitEnd();
    await vi.advanceTimersByTimeAsync(1500);
    expect(opened).toHaveLength(2);
    ms.close();
  });

  it("stops reconnecting once closed and cancels the active stream", async () => {
    const { opened, ms } = setup();
    ms.start();
    ms.close();
    expect(opened[0]!.cancelled).toBe(true);

    // An error after close must not schedule a reconnect.
    opened[0]!.emitError(new Error("late"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(opened).toHaveLength(1);
  });

  it("only the first terminal event triggers a single reconnect", async () => {
    const { opened, ms } = setup();
    ms.start();
    opened[0]!.emitError(new Error("a"));
    opened[0]!.emitEnd(); // ignored (already settled)
    opened[0]!.emitError(new Error("b")); // ignored
    await vi.advanceTimersByTimeAsync(1500);
    expect(opened).toHaveLength(2); // exactly one reconnect
    ms.close();
  });

  /** Backoff is deterministic with Math.random pinned to 0: the delay is exactly
   * `min(maxMs, baseMs * 2**attempt) / 2`. baseMs=100 ⇒ 50, 100, 200, 400… */
  function stormSetup() {
    const opened: FakeStream<number>[] = [];
    const ms = new ManagedStream<number>({
      label: "storm",
      open: () => {
        const s = new FakeStream<number>();
        opened.push(s);
        return s;
      },
      onData: () => {},
      logger: silentLogger,
      backoff: { baseMs: 100, maxMs: 100_000 },
      stableResetMs: 10_000,
    });
    return { opened, ms };
  }

  it("escalates the backoff when the connection flaps faster than the stable window", async () => {
    const rand = vi.spyOn(Math, "random").mockReturnValue(0);
    const { opened, ms } = stormSetup();
    ms.start(); // opened[0] at t=0

    // Each connection dies immediately (well under stableResetMs), so the delay
    // climbs 50 → 100 → 200 instead of resetting to the base on every drop.
    opened[0]!.emitError(new Error("die"));
    await vi.advanceTimersByTimeAsync(49);
    expect(opened).toHaveLength(1); // not yet (delay is 50)
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toHaveLength(2);

    opened[1]!.emitError(new Error("die"));
    await vi.advanceTimersByTimeAsync(99);
    expect(opened).toHaveLength(2); // delay grew to 100
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toHaveLength(3);

    opened[2]!.emitError(new Error("die"));
    await vi.advanceTimersByTimeAsync(199);
    expect(opened).toHaveLength(3); // delay grew to 200
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toHaveLength(4);

    ms.close();
    rand.mockRestore();
  });

  it("resets the backoff after a connection survives the stable window", async () => {
    const rand = vi.spyOn(Math, "random").mockReturnValue(0);
    const { opened, ms } = stormSetup();
    ms.start(); // opened[0] at t=0

    // A flap first, so the attempt count (and delay) is elevated.
    opened[0]!.emitError(new Error("die"));
    await vi.advanceTimersByTimeAsync(50);
    expect(opened).toHaveLength(2); // opened[1] connected, delay would next be 100

    // opened[1] stays healthy past the stable window, then drops. The drop resets
    // the backoff, so the next reconnect is at the base delay (50), not 100.
    await vi.advanceTimersByTimeAsync(20_000);
    opened[1]!.emitError(new Error("die"));
    await vi.advanceTimersByTimeAsync(49);
    expect(opened).toHaveLength(2); // still base-delay window
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toHaveLength(3); // reconnected at +50 (reset), not +100

    ms.close();
    rand.mockRestore();
  });
});
