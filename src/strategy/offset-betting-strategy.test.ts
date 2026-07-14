import { describe, expect, it } from "vitest";
import type { OffsetQuote } from "../domain/offset-quote.js";
import type { NormalizedBook } from "../domain/normalized-book.js";
import type { Outcome, Venue } from "../domain/types.js";
import type { MarketPair, StrategyConfig } from "../repository/index.js";
import type { KillSwitchService } from "../service/index.js";
import { DefaultMarketStateStore, type UpstreamGateway } from "../state/index.js";
import { silentLogger } from "../testing/logger.js";
import {
  venueServices,
  type BalanceListener,
  type BalanceSnapshot,
  type FillListener,
  type PlaceOrderAck,
  type PlaceOrderCommand,
  type VenueFill,
  type VenueService,
  type VenueServices,
} from "../venue/index.js";
import { buildOffsetBettingDetector } from "./offset-betting-detector.js";
import { OffsetBettingStrategy } from "./offset-betting-strategy.js";
import type { QuotingExecutor } from "./offset-executor.js";

const NOW = 1_000_000;

const pair = {
  id: "pair-1",
  orientation: "aligned",
  polymarketConditionId: "pm-cond",
  polymarketYesTokenId: "pm-yes",
  polymarketNoTokenId: "pm-no",
  kalshiMarketTicker: "K-TICK",
} as MarketPair;

// Observe kalshi YES; the making venue is polymarket.
const config = {
  id: "s1",
  marketPairId: "pair-1",
  type: "offset_betting",
  enabled: true,
  minPositionSize: "0",
  maxPositionSize: "0",
  maxNotional: "0",
  params: { observingVenue: "kalshi", observingMarketSide: "YES", minEdge: "0.05" } as Record<string, unknown>,
} as StrategyConfig;

function fakeGateway() {
  const subs: string[] = [];
  const unsubs: string[] = [];
  const gateway: UpstreamGateway = {
    subscribe: (v, m, o) => subs.push(`${v}:${m}:${o}`),
    unsubscribe: (v, m, o) => unsubs.push(`${v}:${m}:${o}`),
  };
  return { gateway, subs, unsubs };
}

function fakeVenue(
  venue: Venue,
): VenueService & { emit: (f: VenueFill) => void; emitBalance: (s: BalanceSnapshot) => void } {
  const listeners = new Set<FillListener>();
  const balanceListeners = new Set<BalanceListener>();
  return {
    venue,
    async placeOrder(cmd: PlaceOrderCommand): Promise<PlaceOrderAck> {
      return { clientOrderId: cmd.clientOrderId, externalOrderId: "x", status: "open" };
    },
    async cancelOrder() {},
    async openOrders() { return []; },
    onFill(l: FillListener) { listeners.add(l); return () => listeners.delete(l); },
    availableBalance() { return null; },
    onBalanceChange(l: BalanceListener) { balanceListeners.add(l); return () => balanceListeners.delete(l); },
    async start() {},
    async close() {},
    status() { return "paper"; },
    emit(f: VenueFill) { for (const l of listeners) l(f); },
    emitBalance(s: BalanceSnapshot) { for (const l of balanceListeners) l(s); },
  };
}

function fakeExecutor() {
  const quotes: OffsetQuote[] = [];
  const fills: VenueFill[] = [];
  const balances: BalanceSnapshot[] = [];
  let killSwitchCalls = 0;
  let drainCalls = 0;
  const executor: QuotingExecutor = {
    onQuote: (q) => quotes.push(q),
    onKillSwitch: () => { killSwitchCalls += 1; },
    onBalanceChange: (s) => balances.push(s),
    onFill: (f) => fills.push(f),
    openOrders: () => [],
    drain: async () => { drainCalls += 1; },
  };
  return { executor, quotes, fills, balances, killSwitchCalls: () => killSwitchCalls, drainCalls: () => drainCalls };
}

function fakeKillSwitch() {
  const listeners = new Set<() => void>();
  let tripped = false;
  const service: KillSwitchService = {
    isTripped: () => tripped,
    trip: () => { if (tripped) return; tripped = true; for (const l of listeners) l(); },
    reset: () => { tripped = false; },
    onTrip: (l) => { listeners.add(l); return () => listeners.delete(l); },
  };
  return service;
}

function observedBook(bidPrice: string, bidSize: string): NormalizedBook {
  return {
    venue: "kalshi",
    marketKey: "K-TICK",
    outcome: "YES",
    bids: [{ price: bidPrice, size: bidSize }],
    asks: [],
    sourceTimestamp: null,
    receivedAt: NOW,
  };
}

function setup() {
  const { gateway, subs, unsubs } = fakeGateway();
  const store = new DefaultMarketStateStore(gateway, silentLogger);
  const { executor, quotes, fills, killSwitchCalls, drainCalls } = fakeExecutor();
  const killSwitch = fakeKillSwitch();
  const pm = fakeVenue("polymarket");
  const kalshi = fakeVenue("kalshi");
  const venues: VenueServices = venueServices(pm, kalshi);
  const strategy = new OffsetBettingStrategy({
    config,
    pair,
    store,
    detector: buildOffsetBettingDetector(config, pair),
    executor,
    killSwitch,
    venues,
    logger: silentLogger,
    now: () => NOW,
  });
  return { store, strategy, quotes, fills, subs, unsubs, pm, kalshi, killSwitch, killSwitchCalls, drainCalls };
}

describe("OffsetBettingStrategy", () => {
  it("subscribes only the observed book on start and releases it on stop", () => {
    const { strategy, subs, unsubs } = setup();
    strategy.start();
    expect(subs).toEqual(["kalshi:K-TICK:YES"]);
    expect(strategy.isRunning()).toBe(true);
    strategy.stop();
    expect(unsubs).toEqual(["kalshi:K-TICK:YES"]);
    expect(strategy.isRunning()).toBe(false);
  });

  it("start and stop are idempotent", () => {
    const { strategy, subs, unsubs } = setup();
    strategy.start();
    strategy.start();
    expect(subs).toHaveLength(1);
    strategy.stop();
    strategy.stop();
    expect(unsubs).toHaveLength(1);
  });

  it("produces a maker quote and forwards it to the executor on a book update", () => {
    const { store, strategy, quotes } = setup();
    strategy.start();
    store.ingest(observedBook("0.64", "100"));

    const q = quotes.find((r) => r.kind === "quote");
    expect(q).toBeDefined();
    expect(q!.making).toMatchObject({
      venue: "polymarket",
      outcome: "YES",
      price: "0.59",
      size: "100",
    });
    expect(q!.hedge).toMatchObject({ venue: "kalshi", outcome: "NO" });
  });

  it("routes both venues' fills to the executor while running", () => {
    const { strategy, fills, pm, kalshi } = setup();
    strategy.start();
    const makerFill: VenueFill = {
      venue: "polymarket",
      externalTradeId: "t1",
      clientOrderId: "s1:m",
      externalOrderId: "x",
      marketKey: "pm-yes",
      outcome: "YES",
      side: "buy",
      price: "0.59",
      size: "100",
      fee: "0",
      filledAt: NOW,
    };
    pm.emit(makerFill);
    kalshi.emit({ ...makerFill, venue: "kalshi", externalTradeId: "t2", marketKey: "K-TICK", outcome: "NO" });
    expect(fills).toHaveLength(2);

    strategy.stop();
    pm.emit({ ...makerFill, externalTradeId: "t3" });
    expect(fills).toHaveLength(2);
  });

  it("drives the executor cancel-only immediately when the kill switch trips", () => {
    const { strategy, killSwitch, killSwitchCalls } = setup();
    strategy.start();
    expect(killSwitchCalls()).toBe(0);
    killSwitch.trip();
    expect(killSwitchCalls()).toBe(1);

    strategy.stop();
    killSwitch.reset();
    killSwitch.trip();
    expect(killSwitchCalls()).toBe(1);
  });

  it("drain stops subscriptions, drives the executor cancel-only, and awaits it", async () => {
    const { store, strategy, quotes, unsubs, killSwitchCalls, drainCalls } = setup();
    strategy.start();
    await strategy.drain();
    expect(unsubs).toHaveLength(1);
    expect(killSwitchCalls()).toBe(1);
    expect(drainCalls()).toBe(1);
    expect(strategy.isRunning()).toBe(false);

    quotes.length = 0;
    store.ingest(observedBook("0.64", "100"));
    expect(quotes).toHaveLength(0);
  });

  it("does not evaluate after stop", () => {
    const { store, strategy, quotes } = setup();
    strategy.start();
    strategy.stop();
    quotes.length = 0;
    store.ingest(observedBook("0.64", "100"));
    expect(quotes).toHaveLength(0);
  });
});
