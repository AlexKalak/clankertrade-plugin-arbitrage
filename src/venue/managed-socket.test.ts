import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSocketFactory } from "../testing/fake-socket.js";
import { silentLogger } from "../testing/logger.js";
import { ManagedSocket } from "./managed-socket.js";

describe("ManagedSocket", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(opts?: {
    headers?: () => Record<string, string>;
    heartbeat?: { intervalMs: number; frame: string };
  }) {
    const { factory, sockets, last } = fakeSocketFactory();
    const messages: string[] = [];
    const opens: number[] = [];
    const ms = new ManagedSocket({
      label: "test",
      url: "wss://example/ws",
      logger: silentLogger,
      backoff: { baseMs: 100, maxMs: 1000 },
      socketFactory: factory,
      headers: opts?.headers,
      heartbeat: opts?.heartbeat,
      onOpen: (send) => {
        opens.push(sockets.length);
        send("SUBSCRIBE");
      },
      onMessage: (raw) => messages.push(raw),
    });
    return { ms, sockets, last, messages, opens };
  }

  it("connects, sends the subscription frame on open, and forwards messages", () => {
    const { ms, last, messages } = setup();
    ms.start();
    expect(ms.status()).toBe("reconnecting"); // not usable until open
    last().fireOpen();
    expect(ms.status()).toBe("connected");
    expect(last().sent).toEqual(["SUBSCRIBE"]);

    last().fireMessage(Buffer.from('{"a":1}'));
    last().fireMessage('{"b":2}');
    expect(messages).toEqual(['{"a":1}', '{"b":2}']);
    ms.close();
  });

  it("reconnects after close and re-runs onOpen (resubscribe)", async () => {
    const { ms, sockets, last } = setup();
    ms.start();
    last().fireOpen();
    expect(sockets).toHaveLength(1);

    last().fireClose();
    expect(ms.status()).toBe("reconnecting");
    expect(sockets).toHaveLength(1); // not yet reopened

    await vi.advanceTimersByTimeAsync(1500);
    expect(sockets).toHaveLength(2); // reopened
    last().fireOpen();
    expect(last().sent).toEqual(["SUBSCRIBE"]); // resubscribed on the new socket
    expect(ms.status()).toBe("connected");
    ms.close();
  });

  it("recomputes headers on every (re)connect", async () => {
    let n = 0;
    const { ms, sockets, last } = setup({ headers: () => ({ ts: String(++n) }) });
    ms.start();
    expect(sockets[0]!.headers).toEqual({ ts: "1" });
    last().fireError(new Error("boom"));
    await vi.advanceTimersByTimeAsync(1500);
    expect(sockets[1]!.headers).toEqual({ ts: "2" }); // fresh signature
    ms.close();
  });

  it("stops reconnecting once closed", async () => {
    const { ms, sockets, last } = setup();
    ms.start();
    ms.close();
    expect(sockets[0]!.closed).toBe(true);
    expect(ms.status()).toBe("disconnected");

    // A late terminal event after close must not schedule a reconnect.
    last().fireError(new Error("late"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(sockets).toHaveLength(1);
  });

  it("sends the heartbeat frame on an interval while connected", async () => {
    const { ms, last } = setup({ heartbeat: { intervalMs: 30_000, frame: "PING" } });
    ms.start();
    last().fireOpen();
    expect(last().sent).toEqual(["SUBSCRIBE"]); // no heartbeat yet

    await vi.advanceTimersByTimeAsync(30_000);
    expect(last().sent).toEqual(["SUBSCRIBE", "PING"]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(last().sent).toEqual(["SUBSCRIBE", "PING", "PING"]);
    ms.close();
  });

  it("stops the heartbeat on drop and restarts it on the new socket", async () => {
    const { ms, sockets, last } = setup({ heartbeat: { intervalMs: 30_000, frame: "PING" } });
    ms.start();
    last().fireOpen();
    const first = last();
    first.fireClose();

    // No heartbeat fires against the dead socket while reconnecting.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.sent).toEqual(["SUBSCRIBE"]);

    last().fireOpen(); // new socket connected
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(last().sent).toEqual(["SUBSCRIBE", "PING"]);
    ms.close();
  });

  it("does not send a heartbeat when none is configured", async () => {
    const { ms, last } = setup();
    ms.start();
    last().fireOpen();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(last().sent).toEqual(["SUBSCRIBE"]);
    ms.close();
  });

  it("stops the heartbeat after close", async () => {
    const { ms, last } = setup({ heartbeat: { intervalMs: 30_000, frame: "PING" } });
    ms.start();
    last().fireOpen();
    ms.close();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(last().sent).toEqual(["SUBSCRIBE"]); // no PING after close
  });

  it("only the first terminal event triggers a single reconnect", async () => {
    const { ms, sockets, last } = setup();
    ms.start();
    const first = last();
    first.fireError(new Error("a"));
    first.fireClose(); // ignored (already settled)
    first.fireError(new Error("b")); // ignored
    await vi.advanceTimersByTimeAsync(1500);
    expect(sockets).toHaveLength(2); // exactly one reconnect
    ms.close();
  });
});
