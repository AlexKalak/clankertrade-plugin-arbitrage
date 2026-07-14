import { describe, expect, it } from "vitest";
import type { OffsetQuote } from "../domain/offset-quote.js";
import type { Venue } from "../domain/types.js";
import type {
  CreateFillInput,
  CreateOrderInput,
  MarketPair,
  Order,
  StrategyConfig,
  UpdateOrderInput,
} from "../repository/index.js";
import type { KillSwitchService } from "../service/index.js";
import { silentLogger } from "../testing/logger.js";
import {
  venueServices,
  type FillListener,
  type OrderRef,
  type PlaceOrderAck,
  type PlaceOrderCommand,
  type VenueFill,
  type VenueService,
  type VenueServices,
} from "../venue/index.js";
import { OffsetExecutor } from "./offset-executor.js";

const pair = {
  id: "pair-1",
  orientation: "aligned",
  polymarketConditionId: "pm-cond",
  polymarketYesTokenId: "pm-yes",
  polymarketNoTokenId: "pm-no",
  kalshiMarketTicker: "K-TICK",
} as MarketPair;

const config = {
  id: "s1",
  marketPairId: "pair-1",
  type: "offset_betting",
  minPositionSize: "0",
  maxPositionSize: "0",
  maxNotional: "0",
} as StrategyConfig;

/** A maker quote: rest polymarket-YES, hedge kalshi-NO. */
function quote(price: string, size: string): OffsetQuote {
  return {
    strategyId: "s1",
    marketPairId: "pair-1",
    kind: "quote",
    making: { venue: "polymarket", marketKey: "pm-cond", outcome: "YES", side: "buy", price, size },
    hedge: { venue: "kalshi", marketKey: "K-TICK", outcome: "NO", side: "buy" },
    observedReferencePrice: "0.64",
    minEdge: "0.05",
    at: 1,
  };
}

const noQuote: OffsetQuote = {
  strategyId: "s1",
  marketPairId: "pair-1",
  kind: "no_quote",
  reason: "insufficient_depth",
  minEdge: "0.05",
  at: 1,
};

function fakeOrderRepo() {
  const byClient = new Map<string, Order>();
  let seq = 0;
  const repo = {
    async create(input: CreateOrderInput): Promise<Order> {
      const order = { ...input, id: `o${++seq}`, filledSize: input.filledSize ?? "0" } as unknown as Order;
      byClient.set(input.clientOrderId, order);
      return order;
    },
    async findByClientOrderId(clientOrderId: string): Promise<Order | null> {
      return byClient.get(clientOrderId) ?? null;
    },
    async updateByClientOrderId(clientOrderId: string, patch: UpdateOrderInput): Promise<Order | null> {
      const existing = byClient.get(clientOrderId);
      if (!existing) return null;
      Object.assign(existing, patch);
      return existing;
    },
    async findById() { return null; },
    async update() { return null; },
    async list() { return [...byClient.values()]; },
  };
  return { repo: repo as unknown as import("../repository/index.js").OrderRepository, byClient };
}

function fakeFillRepo() {
  const recorded: CreateFillInput[] = [];
  const repo = {
    async record(input: CreateFillInput) {
      recorded.push(input);
      return { ...input, id: `f${recorded.length}` } as never;
    },
    async findByVenueTradeId() { return null; },
    async list() { return []; },
  };
  return { repo: repo as unknown as import("../repository/index.js").FillRepository, recorded };
}

interface ControlVenue extends VenueService {
  placed: PlaceOrderCommand[];
  cancelled: OrderRef[];
  emit(fill: VenueFill): void;
  /** Push a balance snapshot to `onBalanceChange` subscribers. */
  emitBalance(snapshot: BalanceSnapshot): void;
  /** Current reported balance (decimal string), or null = unconstrained. Settable
   * so a test can shrink/grow the venue's spendable balance. */
  balance: string | null;
  ackFor: (cmd: PlaceOrderCommand) => PlaceOrderAck | "throw";
  cancelThrows: boolean;
  /** Optional gate awaited inside `placeOrder` (after recording the command) so a
   * test can suspend a placement mid-reconcile and inject a newer quote. */
  placeHook?: () => Promise<void>;
}

/** A resolvable promise, for deterministically driving mid-flight timing. */
function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((r) => { release = r; });
  return { promise, release };
}

function fakeVenue(venue: Venue): ControlVenue {
  const listeners = new Set<FillListener>();
  const balanceListeners = new Set<BalanceListener>();
  const v: ControlVenue = {
    venue,
    placed: [],
    cancelled: [],
    cancelThrows: false,
    balance: null,
    ackFor: (cmd) => ({ clientOrderId: cmd.clientOrderId, externalOrderId: `ext-${cmd.clientOrderId}`, status: "open" }),
    async placeOrder(cmd: PlaceOrderCommand): Promise<PlaceOrderAck> {
      v.placed.push(cmd);
      if (v.placeHook) await v.placeHook();
      const ack = v.ackFor(cmd);
      if (ack === "throw") throw new Error("venue transport error");
      return ack;
    },
    async cancelOrder(ref: OrderRef): Promise<void> {
      if (v.cancelThrows) throw new Error("cancel transport error");
      v.cancelled.push(ref);
    },
    async openOrders() { return []; },
    onFill(l: FillListener) { listeners.add(l); return () => listeners.delete(l); },
    availableBalance() { return v.balance; },
    onBalanceChange(l: BalanceListener) { balanceListeners.add(l); return () => balanceListeners.delete(l); },
    async start() {},
    async close() {},
    status() { return "paper"; },
    emit(fill: VenueFill) { for (const l of listeners) l(fill); },
    emitBalance(snapshot: BalanceSnapshot) { for (const l of balanceListeners) l(snapshot); },
  };
  return v;
}

function fakeKillSwitch(): KillSwitchService & { tripped: boolean } {
  const ks = {
    tripped: false,
    isTripped() { return ks.tripped; },
    trip() { ks.tripped = true; },
    reset() { ks.tripped = false; },
    onTrip() { return () => {}; },
  };
  return ks;
}

function setup() {
  const orders = fakeOrderRepo();
  const fills = fakeFillRepo();
  const pm = fakeVenue("polymarket");
  const kalshi = fakeVenue("kalshi");
  const venues: VenueServices = venueServices(pm, kalshi);
  const killSwitch = fakeKillSwitch();
  let idSeq = 0;
  const executor = new OffsetExecutor({
    config,
    pair,
    venues,
    orders: orders.repo,
    fills: fills.repo,
    killSwitch,
    dryRun: true,
    logger: silentLogger,
    makeClientOrderId: () => `coid-${++idSeq}`,
  });
  return { executor, orders, fills, pm, kalshi, killSwitch };
}

describe("OffsetExecutor", () => {
  it("places a resting maker order on a quote, resolving the polymarket token", async () => {
    const { executor, pm } = setup();
    executor.onQuote(quote("0.59", "100"));
    await executor.drain();

    expect(pm.placed).toHaveLength(1);
    expect(pm.placed[0]).toMatchObject({
      venue: "polymarket",
      marketKey: "pm-yes", // resolved from conditionId + YES
      outcome: "YES",
      side: "buy",
      orderType: "limit",
      timeInForce: "gtc",
      limitPrice: "0.59",
      size: "100",
    });
    expect(executor.openOrders()).toHaveLength(1);
    expect(executor.openOrders()[0]).toMatchObject({ status: "open", limitPrice: "0.59" });
  });

  it("does not requote when the target price and size are unchanged", async () => {
    const { executor, pm } = setup();
    executor.onQuote(quote("0.59", "100"));
    await executor.drain();
    executor.onQuote(quote("0.59", "100"));
    await executor.drain();
    expect(pm.placed).toHaveLength(1);
    expect(pm.cancelled).toHaveLength(0);
  });

  it("cancels and replaces when the price changes", async () => {
    const { executor, pm } = setup();
    executor.onQuote(quote("0.59", "100"));
    await executor.drain();
    executor.onQuote(quote("0.58", "100"));
    await executor.drain();

    expect(pm.cancelled).toHaveLength(1);
    expect(pm.placed).toHaveLength(2);
    expect(pm.placed[1]?.limitPrice).toBe("0.58");
    // Only the new order is live.
    expect(executor.openOrders()).toHaveLength(1);
    expect(executor.openOrders()[0]?.limitPrice).toBe("0.58");
  });

  it("conflates a burst of quotes into a single reconcile against the newest", async () => {
    const { executor, pm } = setup();
    // Three quotes arrive before the chain drains; only the newest is acted on.
    executor.onQuote(quote("0.59", "100"));
    executor.onQuote(quote("0.58", "100"));
    executor.onQuote(quote("0.57", "100"));
    await executor.drain();

    expect(pm.placed).toHaveLength(1);
    expect(pm.placed[0]?.limitPrice).toBe("0.57");
    expect(pm.cancelled).toHaveLength(0); // never rested an intermediate order
    expect(executor.openOrders()[0]?.limitPrice).toBe("0.57");
  });

  it("conflates a quote that arrives mid-reconcile and requotes to the newest", async () => {
    const { executor, pm } = setup();
    const reached = deferred();
    const gate = deferred();
    // Suspend the first placement so a newer quote lands while it is in flight.
    pm.placeHook = async () => {
      reached.release();
      await gate.promise;
    };
    executor.onQuote(quote("0.59", "100"));
    await reached.promise; // first placeOrder is now suspended mid-reconcile

    executor.onQuote(quote("0.57", "100")); // arrives mid-flight → conflated pending
    pm.placeHook = undefined; // the follow-up placement won't block
    gate.release();
    await executor.drain();

    // First order placed at 0.59, then cancel+replaced to the newest 0.57.
    expect(pm.placed.map((p) => p.limitPrice)).toEqual(["0.59", "0.57"]);
    expect(pm.cancelled).toHaveLength(1);
    expect(executor.openOrders()).toHaveLength(1);
    expect(executor.openOrders()[0]?.limitPrice).toBe("0.57");
  });

  it("cancels the resting order on a no_quote", async () => {
    const { executor, pm } = setup();
    executor.onQuote(quote("0.59", "100"));
    await executor.drain();
    executor.onQuote(noQuote);
    await executor.drain();
    expect(pm.cancelled).toHaveLength(1);
    expect(executor.openOrders()).toHaveLength(0);
  });

  it("cancels and refuses to quote while the kill switch is tripped", async () => {
    const { executor, pm, killSwitch } = setup();
    executor.onQuote(quote("0.59", "100"));
    await executor.drain();
    killSwitch.trip();
    executor.onQuote(quote("0.58", "100"));
    await executor.drain();
    expect(pm.cancelled).toHaveLength(1);
    expect(pm.placed).toHaveLength(1); // no replacement placed
    expect(executor.openOrders()).toHaveLength(0);
  });

  it("hedges a maker fill on the observing venue at limit 1 - fillPrice", async () => {
    const { executor, orders, fills, pm, kalshi } = setup();
    executor.onQuote(quote("0.59", "100"));
    await executor.drain();

    // Maker partially fills 40 @ 0.59 on polymarket.
    executor.onFill({
      venue: "polymarket",
      externalTradeId: "t1",
      clientOrderId: pm.placed[0]!.clientOrderId,
      externalOrderId: `ext-${pm.placed[0]!.clientOrderId}`,
      marketKey: "pm-yes",
      outcome: "YES",
      side: "buy",
      price: "0.59",
      size: "40",
      fee: "0",
      filledAt: 2,
    });
    await executor.drain();

    // A hedge IOC was placed on kalshi for 40 @ (1 - 0.59) = 0.41, NO side.
    expect(kalshi.placed).toHaveLength(1);
    expect(kalshi.placed[0]).toMatchObject({
      venue: "kalshi",
      marketKey: "K-TICK",
      outcome: "NO",
      side: "buy",
      timeInForce: "ioc",
      limitPrice: "0.41",
      size: "40",
    });
    // The maker fill is recorded and the maker order is still partially working.
    expect(fills.recorded.some((f) => f.venue === "polymarket" && f.size === "40")).toBe(true);
    expect(orders.byClient.get(pm.placed[0]!.clientOrderId)?.status).toBe("partial");
  });

  it("retires the maker order and hedges when it fully fills", async () => {
    const { executor, pm, kalshi } = setup();
    executor.onQuote(quote("0.59", "100"));
    await executor.drain();
    executor.onFill({
      venue: "polymarket",
      externalTradeId: "t1",
      clientOrderId: pm.placed[0]!.clientOrderId,
      externalOrderId: `ext-${pm.placed[0]!.clientOrderId}`,
      marketKey: "pm-yes",
      outcome: "YES",
      side: "buy",
      price: "0.59",
      size: "100",
      fee: "0",
      filledAt: 2,
    });
    await executor.drain();
    expect(kalshi.placed).toHaveLength(1);
    expect(kalshi.placed[0]?.size).toBe("100");
    // Fully filled maker is no longer resting.
    expect(executor.openOrders().some((o) => o.venue === "polymarket")).toBe(false);
  });

  it("halts and cancels when a hedge is rejected (naked maker leg)", async () => {
    const { executor, pm, kalshi } = setup();
    executor.onQuote(quote("0.59", "100"));
    await executor.drain();
    kalshi.ackFor = (cmd) => ({ clientOrderId: cmd.clientOrderId, externalOrderId: null, status: "rejected", error: "no liquidity" });

    executor.onFill({
      venue: "polymarket",
      externalTradeId: "t1",
      clientOrderId: pm.placed[0]!.clientOrderId,
      externalOrderId: `ext-${pm.placed[0]!.clientOrderId}`,
      marketKey: "pm-yes",
      outcome: "YES",
      side: "buy",
      price: "0.59",
      size: "50",
      fee: "0",
      filledAt: 2,
    });
    await executor.drain();

    expect(executor.isHalted()).toBe(true);
    // Halting cancels the resting maker order and refuses further quotes.
    expect(pm.cancelled).toHaveLength(1);
    executor.onQuote(quote("0.58", "100"));
    await executor.drain();
    expect(pm.placed).toHaveLength(1);
  });

  it("halts on an unconfirmed cancel (maker order may be live)", async () => {
    const { executor, pm } = setup();
    executor.onQuote(quote("0.59", "100"));
    await executor.drain();
    pm.cancelThrows = true;

    executor.onQuote(quote("0.58", "100"));
    await executor.drain();

    expect(executor.isHalted()).toBe(true);
    // No replacement placed on top of a possibly-live order.
    expect(pm.placed).toHaveLength(1);
    expect(executor.openOrders()[0]?.status).toBe("cancel_failed");
  });

  it("ignores fills that aren't for one of its orders", async () => {
    const { executor, fills, pm } = setup();
    executor.onQuote(quote("0.59", "100"));
    await executor.drain();
    executor.onFill({
      venue: "polymarket",
      externalTradeId: "other",
      clientOrderId: "someone-else",
      externalOrderId: "ext-other",
      marketKey: "pm-yes",
      outcome: "YES",
      side: "buy",
      price: "0.59",
      size: "10",
      fee: "0",
      filledAt: 2,
    });
    await executor.drain();
    expect(fills.recorded).toHaveLength(0);
  });
});
