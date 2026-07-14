import { describe, expect, it } from "vitest";
import type { DetectionResult } from "../domain/detection.js";
import type { NormalizedBook } from "../domain/normalized-book.js";
import type { Outcome, Venue } from "../domain/types.js";
import type { MarketPair, StrategyConfig } from "../repository/index.js";
import type { KillSwitchService } from "../service/index.js";
import {
  DefaultMarketStateStore,
  type UpstreamGateway,
} from "../state/index.js";
import { silentLogger } from "../testing/logger.js";
import type {
  FillListener,
  OpenOrderState,
  OrderRef,
  PlaceOrderAck,
  PlaceOrderCommand,
  VenueFill,
  VenueService,
  VenueServices,
} from "../venue/index.js";
import { venueServices } from "../venue/index.js";
import { ArbitrageStrategy, buildArbitrageDetector } from "./arbitrage-strategy.js";
import type { DetectionRecorder } from "./detection-recorder.js";
import type { Executor } from "./executor.js";

const NOW = 1_000_000;

const pair = {
  id: "pair-1",
  orientation: "aligned",
  polymarketConditionId: "pm-cond",
  polymarketYesTokenId: "pm-yes",
  polymarketNoTokenId: "pm-no",
  kalshiMarketTicker: "K-TICK",
} as MarketPair;

const config = {
  id: "strat-1",
  marketPairId: pair.id,
  type: "arbitrage",
  enabled: true,
  params: { minNetEdge: "0.01" } as Record<string, unknown>,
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

/** A controllable fake venue: records nothing, but lets the test push a fill. */
function fakeVenue(venue: Venue): VenueService & { emit: (f: VenueFill) => void } {
  const listeners = new Set<FillListener>();
  return {
    venue,
    async placeOrder(_cmd: PlaceOrderCommand): Promise<PlaceOrderAck> {
      return { clientOrderId: _cmd.clientOrderId, externalOrderId: "x", status: "open" };
    },
    async cancelOrder(_ref: OrderRef): Promise<void> {},
    async openOrders() {
      return [];
    },
    onFill(listener: FillListener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    availableBalance(): string | null {
      return null;
    },
    onBalanceChange(): () => void {
      return () => {};
    },
    async start(): Promise<void> {},
    async close(): Promise<void> {},
    status(): string {
      return "paper";
    },
    emit(f: VenueFill): void {
      for (const l of listeners) l(f);
    },
  };
}

function fakeExecutor() {
  const detections: DetectionResult[] = [];
  const fills: VenueFill[] = [];
  let killSwitchCalls = 0;
  let drainCalls = 0;
  const executor: Executor = {
    onDetection: (r) => detections.push(r),
    onKillSwitch: () => {
      killSwitchCalls += 1;
    },
    onFill: (f) => fills.push(f),
    openOrders: (): OpenOrderState[] => [],
    drain: async () => {
      drainCalls += 1;
    },
  };
  return {
    executor,
    detections,
    fills,
    killSwitchCalls: () => killSwitchCalls,
    drainCalls: () => drainCalls,
  };
}

/** A controllable kill switch: `trip()` fires subscribed `onTrip` listeners. */
function fakeKillSwitch() {
  const listeners = new Set<() => void>();
  let tripped = false;
  const service: KillSwitchService = {
    isTripped: () => tripped,
    trip: () => {
      if (tripped) return;
      tripped = true;
      for (const l of listeners) l();
    },
    reset: () => {
      tripped = false;
    },
    onTrip: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  return service;
}

function book(
  venue: Venue,
  marketKey: string,
  outcome: Outcome,
  askPrice: string,
  askSize: string,
): NormalizedBook {
  return {
    venue,
    marketKey,
    outcome,
    bids: [],
    asks: [{ price: askPrice, size: askSize }],
    sourceTimestamp: null,
    receivedAt: NOW,
  };
}

function setup() {
  const { gateway, subs, unsubs } = fakeGateway();
  const store = new DefaultMarketStateStore(gateway, silentLogger);
  const recorded: DetectionResult[] = [];
  const recorder: DetectionRecorder = { record: (r) => recorded.push(r) };
  const { executor, detections, fills, killSwitchCalls, drainCalls } = fakeExecutor();
  const killSwitch = fakeKillSwitch();
  const pm = fakeVenue("polymarket");
  const kalshi = fakeVenue("kalshi");
  const venues: VenueServices = venueServices(pm, kalshi);
  const strategy = new ArbitrageStrategy({
    config,
    pair,
    store,
    detector: buildArbitrageDetector(config, {
      minNetEdge: "0.01",
      polymarketFeeBps: 0,
      kalshiFeeModel: undefined,
    }),
    executor,
    recorder,
    killSwitch,
    venues,
    logger: silentLogger,
    now: () => NOW,
  });
  return {
    store,
    strategy,
    detections,
    fills,
    recorded,
    subs,
    unsubs,
    pm,
    kalshi,
    killSwitch,
    killSwitchCalls,
    drainCalls,
  };
}

describe("ArbitrageStrategy", () => {
  it("subscribes the pair's four markets on start and releases them on stop", () => {
    const { strategy, subs, unsubs } = setup();
    strategy.start();
    expect(subs.sort()).toEqual(
      [
        "polymarket:pm-cond:YES",
        "polymarket:pm-cond:NO",
        "kalshi:K-TICK:YES",
        "kalshi:K-TICK:NO",
      ].sort(),
    );
    expect(strategy.isRunning()).toBe(true);
    strategy.stop();
    expect(unsubs).toHaveLength(4);
    expect(strategy.isRunning()).toBe(false);
  });

  it("start and stop are idempotent", () => {
    const { strategy, subs, unsubs } = setup();
    strategy.start();
    strategy.start();
    expect(subs).toHaveLength(4);
    strategy.stop();
    strategy.stop();
    expect(unsubs).toHaveLength(4);
  });

  it("emits an arb_edge and forwards it to the executor when both legs cross", () => {
    const { store, strategy, detections, recorded } = setup();
    strategy.start();
    // aligned ⇒ direction 1 is PM-YES + Kalshi-NO. 1 - 0.40 - 0.55 = 0.05 edge.
    store.ingest(book("polymarket", "pm-cond", "YES", "0.40", "100"));
    store.ingest(book("kalshi", "K-TICK", "NO", "0.55", "100"));

    const arb = detections.find((r) => r.kind === "arb_edge");
    expect(arb).toBeDefined();
    expect(arb!.netEdge).toBe("0.05");
    expect(arb!.maxSize).toBe("100");
    expect(arb!.legs).toEqual([
      { venue: "polymarket", marketKey: "pm-cond", outcome: "YES", side: "buy", price: "0.4", size: "100" },
      { venue: "kalshi", marketKey: "K-TICK", outcome: "NO", side: "buy", price: "0.55", size: "100" },
    ]);
    expect(recorded.some((r) => r.kind === "arb_edge")).toBe(true);
  });

  it("emits only no_edge when the legs do not cross", () => {
    const { store, strategy, detections } = setup();
    strategy.start();
    store.ingest(book("polymarket", "pm-cond", "YES", "0.60", "100"));
    store.ingest(book("kalshi", "K-TICK", "NO", "0.55", "100"));

    expect(detections.every((r) => r.kind === "no_edge")).toBe(true);
  });

  it("routes venue fills to the executor while running", () => {
    const { strategy, fills, pm } = setup();
    strategy.start();
    const fill: VenueFill = {
      venue: "polymarket",
      externalTradeId: "t1",
      clientOrderId: "strat-1:leg",
      externalOrderId: "x",
      marketKey: "pm-yes",
      outcome: "YES",
      side: "buy",
      price: "0.40",
      size: "100",
      fee: "0",
      filledAt: NOW,
    };
    pm.emit(fill);
    expect(fills).toEqual([fill]);

    // After stop, the fill subscription is released.
    strategy.stop();
    pm.emit({ ...fill, externalTradeId: "t2" });
    expect(fills).toHaveLength(1);
  });

  it("drives the executor cancel-only immediately when the kill switch trips", () => {
    const { strategy, killSwitch, killSwitchCalls } = setup();
    strategy.start();
    expect(killSwitchCalls()).toBe(0);
    killSwitch.trip();
    expect(killSwitchCalls()).toBe(1);

    // After stop, the trip subscription is released — no further executor calls.
    strategy.stop();
    killSwitch.reset();
    killSwitch.trip();
    expect(killSwitchCalls()).toBe(1);
  });

  it("drain stops subscriptions, drives the executor cancel-only, and awaits it", async () => {
    const { store, strategy, detections, subs, unsubs, killSwitchCalls, drainCalls } =
      setup();
    strategy.start();
    expect(subs).toHaveLength(4);

    await strategy.drain();
    expect(unsubs).toHaveLength(4); // subscriptions released
    expect(killSwitchCalls()).toBe(1); // executor driven cancel-only
    expect(drainCalls()).toBe(1); // in-flight work awaited
    expect(strategy.isRunning()).toBe(false);

    // No evaluation after drain.
    detections.length = 0;
    store.ingest(book("polymarket", "pm-cond", "YES", "0.40", "100"));
    store.ingest(book("kalshi", "K-TICK", "NO", "0.55", "100"));
    expect(detections).toHaveLength(0);
  });

  it("does not evaluate after stop", () => {
    const { store, strategy, detections } = setup();
    strategy.start();
    strategy.stop();
    detections.length = 0;
    store.ingest(book("polymarket", "pm-cond", "YES", "0.40", "100"));
    store.ingest(book("kalshi", "K-TICK", "NO", "0.55", "100"));
    expect(detections).toHaveLength(0);
  });

  it("dedupes upstream subscriptions when two strategies share a pair", () => {
    const { gateway, subs, unsubs } = fakeGateway();
    const store = new DefaultMarketStateStore(gateway, silentLogger);
    const venues: VenueServices = venueServices(
      fakeVenue("polymarket"),
      fakeVenue("kalshi"),
    );
    const make = (id: string) =>
      new ArbitrageStrategy({
        config: { ...config, id } as StrategyConfig,
        pair,
        store,
        detector: buildArbitrageDetector(config, {
          minNetEdge: "0.01",
          polymarketFeeBps: 0,
          kalshiFeeModel: undefined,
        }),
        executor: fakeExecutor().executor,
        recorder: { record: () => {} },
        killSwitch: fakeKillSwitch(),
        venues,
        logger: silentLogger,
        now: () => NOW,
      });
    const s1 = make("s1");
    const s2 = make("s2");

    s1.start();
    s2.start();
    // Two strategies, one pair → still exactly 4 upstream subscriptions.
    expect(subs).toHaveLength(4);

    // First stop releases nothing upstream — the second strategy still holds them.
    s1.stop();
    expect(unsubs).toHaveLength(0);

    // Last strategy stops → upstream torn down.
    s2.stop();
    expect(unsubs).toHaveLength(4);
  });
});
