import { describe, expect, it, vi } from "vitest";
import type { NormalizedBook } from "../domain/normalized-book.js";
import { silentLogger } from "../testing/logger.js";
import { DefaultMarketStateStore, type UpstreamGateway } from "./market-state-store.js";

function fakeGateway() {
  const calls: string[] = [];
  const gateway: UpstreamGateway = {
    subscribe: (v, m, o) => calls.push(`sub:${v}:${m}:${o}`),
    unsubscribe: (v, m, o) => calls.push(`unsub:${v}:${m}:${o}`),
  };
  return { gateway, calls };
}

function book(
  overrides: Partial<NormalizedBook> = {},
): NormalizedBook {
  return {
    venue: "polymarket",
    marketKey: "tok-1",
    outcome: "YES",
    bids: [{ price: "0.6", size: "10" }],
    asks: [{ price: "0.62", size: "8" }],
    sourceTimestamp: null,
    receivedAt: 1,
    ...overrides,
  };
}

describe("DefaultMarketStateStore", () => {
  it("opens one upstream subscription per market and dedupes", () => {
    const { gateway, calls } = fakeGateway();
    const store = new DefaultMarketStateStore(gateway, silentLogger);

    const un1 = store.subscribe("polymarket", "tok-1", "YES", () => {});
    const un2 = store.subscribe("polymarket", "tok-1", "YES", () => {});
    expect(calls).toEqual(["sub:polymarket:tok-1:YES"]); // deduped

    un1();
    expect(calls).toEqual(["sub:polymarket:tok-1:YES"]); // still one subscriber
    un2();
    expect(calls).toEqual([
      "sub:polymarket:tok-1:YES",
      "unsub:polymarket:tok-1:YES",
    ]);
  });

  it("stores latest and notifies all listeners on ingest", () => {
    const { gateway } = fakeGateway();
    const store = new DefaultMarketStateStore(gateway, silentLogger);
    const a = vi.fn();
    const b = vi.fn();
    store.subscribe("polymarket", "tok-1", "YES", a);
    store.subscribe("polymarket", "tok-1", "YES", b);

    const update = book({ receivedAt: 2 });
    store.ingest(update);

    expect(a).toHaveBeenCalledWith(update);
    expect(b).toHaveBeenCalledWith(update);
    expect(store.getBook("polymarket", "tok-1", "YES")).toEqual(update);
  });

  it("delivers the current snapshot to a late subscriber", () => {
    const { gateway } = fakeGateway();
    const store = new DefaultMarketStateStore(gateway, silentLogger);
    store.ingest(book({ receivedAt: 5 }));

    const late = vi.fn();
    store.subscribe("polymarket", "tok-1", "YES", late);
    expect(late).toHaveBeenCalledTimes(1);
    expect(late.mock.calls[0]?.[0]?.receivedAt).toBe(5);
  });

  it("does not cross markets", () => {
    const { gateway } = fakeGateway();
    const store = new DefaultMarketStateStore(gateway, silentLogger);
    const yes = vi.fn();
    store.subscribe("polymarket", "tok-1", "YES", yes);
    store.ingest(book({ outcome: "NO" }));
    expect(yes).not.toHaveBeenCalled();
    expect(store.getBook("polymarket", "tok-1", "NO")).toBeDefined();
  });

  it("unsubscribe is idempotent and isolates listeners", () => {
    const { gateway, calls } = fakeGateway();
    const store = new DefaultMarketStateStore(gateway, silentLogger);
    const a = vi.fn();
    const b = vi.fn();
    const unA = store.subscribe("kalshi", "TICK", "NO", a);
    store.subscribe("kalshi", "TICK", "NO", b);

    unA();
    unA(); // no-op
    store.ingest(book({ venue: "kalshi", marketKey: "TICK", outcome: "NO" }));
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
    expect(calls.filter((c) => c.startsWith("unsub"))).toHaveLength(0);
  });

  it("tracks subscribed markets", () => {
    const { gateway } = fakeGateway();
    const store = new DefaultMarketStateStore(gateway, silentLogger);
    store.subscribe("polymarket", "a", "YES", () => {});
    store.subscribe("kalshi", "b", "NO", () => {});
    expect(store.subscribedMarkets()).toHaveLength(2);
  });
});
