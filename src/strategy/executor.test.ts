import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import type { DetectionResult, TargetLeg } from "../domain/detection.js";
import type {
  CreateFillInput,
  CreateOrderInput,
  Fill,
  FillRepository,
  ListFillsQuery,
  ListOrdersQuery,
  MarketPair,
  Order,
  OrderRepository,
  StrategyConfig,
  UpdateOrderInput,
} from "../repository/index.js";
import type { KillSwitchService } from "../service/index.js";
import { silentLogger } from "../testing/logger.js";
import type {
  OrderRef,
  PlaceOrderAck,
  PlaceOrderCommand,
  VenueFill,
  VenueService,
} from "../venue/index.js";
import { PaperVenue, venueServices } from "../venue/index.js";
import { TradingExecutor } from "./executor.js";
import type { NakedLegPolicy } from "./params.js";
import { createPlacementBudget, type PlacementBudget } from "./placement-budget.js";

const pair = {
  id: "pair-1",
  polymarketConditionId: "pm-cond",
  polymarketYesTokenId: "pm-yes",
  polymarketNoTokenId: "pm-no",
  kalshiMarketTicker: "K-TICK",
} as MarketPair;

function makeConfig(over: Partial<StrategyConfig> = {}): StrategyConfig {
  return {
    id: "s1",
    marketPairId: pair.id,
    minPositionSize: "0",
    maxPositionSize: "1000",
    maxNotional: "1000",
    ...over,
  } as StrategyConfig;
}

const legs: TargetLeg[] = [
  { venue: "polymarket", marketKey: "pm-cond", outcome: "YES", side: "buy", price: "0.40", size: "100" },
  { venue: "kalshi", marketKey: "K-TICK", outcome: "NO", side: "buy", price: "0.55", size: "100" },
];

function arbEdge(over: Partial<DetectionResult> = {}): DetectionResult {
  return {
    strategyId: "s1",
    marketPairId: "pair-1",
    kind: "arb_edge",
    legs,
    grossEdge: "0.05",
    netEdge: "0.05",
    maxSize: "100",
    bookSourceTimestamps: { polymarket: null, kalshi: null },
    at: 1,
    ...over,
  };
}

function noEdge(): DetectionResult {
  return arbEdge({ kind: "no_edge", reason: "below_min_edge", legs: [] });
}

function killSwitch(tripped: boolean): KillSwitchService {
  return {
    isTripped: () => tripped,
    trip: () => {},
    reset: () => {},
    onTrip: () => () => {},
  };
}

/** In-memory order repository capturing what the executor persists.
 * `failCreateFor` makes `create` throw for the given client order ids (a DB blip
 * mid-placement); `failUpdate` makes every `updateByClientOrderId` throw. */
function fakeOrders(opts: { failCreateFor?: string[]; failUpdate?: boolean } = {}) {
  const failCreate = new Set(opts.failCreateFor ?? []);
  const byClient = new Map<string, Order>();
  let seq = 0;
  const repo: OrderRepository = {
    async create(input: CreateOrderInput): Promise<Order> {
      if (failCreate.has(input.clientOrderId)) {
        throw new Error("db create blip");
      }
      const order = {
        id: `ord-${++seq}`,
        filledSize: "0",
        externalOrderId: null,
        error: null,
        metadata: null,
        ...input,
      } as unknown as Order;
      byClient.set(input.clientOrderId, order);
      return order;
    },
    async findById(): Promise<Order | null> {
      return null;
    },
    async findByClientOrderId(clientOrderId: string): Promise<Order | null> {
      return byClient.get(clientOrderId) ?? null;
    },
    async update(): Promise<Order | null> {
      return null;
    },
    async updateByClientOrderId(
      clientOrderId: string,
      patch: UpdateOrderInput,
    ): Promise<Order | null> {
      if (opts.failUpdate) throw new Error("db update blip");
      const order = byClient.get(clientOrderId);
      if (!order) return null;
      Object.assign(order, patch);
      return order;
    },
    async list(_q?: ListOrdersQuery): Promise<Order[]> {
      return [...byClient.values()];
    },
  };
  return { repo, byClient };
}

/** In-memory fill repository with (venue, externalTradeId) dedupe. */
function fakeFills() {
  const rows: Fill[] = [];
  const repo: FillRepository = {
    async record(input: CreateFillInput): Promise<Fill> {
      const existing = rows.find(
        (f) => f.venue === input.venue && f.externalTradeId === input.externalTradeId,
      );
      if (existing) return existing;
      const fill = { id: `fill-${rows.length + 1}`, ...input } as unknown as Fill;
      rows.push(fill);
      return fill;
    },
    async findByVenueTradeId(venue, externalTradeId): Promise<Fill | null> {
      return (
        rows.find((f) => f.venue === venue && f.externalTradeId === externalTradeId) ??
        null
      );
    },
    async list(_q?: ListFillsQuery): Promise<Fill[]> {
      return [...rows];
    },
  };
  return { repo, rows };
}

interface FakeVenueOpts {
  reject?: boolean;
  throwOnPlace?: boolean;
  throwOnCancel?: boolean;
  ackStatus?: PlaceOrderAck["status"];
  /** Spendable balance this venue reports (decimal string), or null = unconstrained. */
  availableBalance?: string;
}

function fakeVenue(venue: "polymarket" | "kalshi", opts: FakeVenueOpts = {}) {
  const placed: PlaceOrderCommand[] = [];
  const cancelled: OrderRef[] = [];
  const svc: VenueService = {
    venue,
    async placeOrder(cmd: PlaceOrderCommand): Promise<PlaceOrderAck> {
      placed.push(cmd);
      if (opts.throwOnPlace) throw new Error("venue exploded");
      if (opts.reject) {
        return {
          clientOrderId: cmd.clientOrderId,
          externalOrderId: null,
          status: "rejected",
          error: "rejected by venue",
        };
      }
      return {
        clientOrderId: cmd.clientOrderId,
        externalOrderId: `ext-${cmd.clientOrderId}`,
        status: opts.ackStatus ?? "open",
      };
    },
    async cancelOrder(ref: OrderRef): Promise<void> {
      cancelled.push(ref);
      if (opts.throwOnCancel) throw new Error("cancel exploded");
    },
    async openOrders() {
      return [];
    },
    onFill(): () => void {
      return () => {};
    },
    availableBalance(): string | null {
      return opts.availableBalance ?? null;
    },
    onBalanceChange(): () => void {
      return () => {};
    },
    async start(): Promise<void> {},
    async close(): Promise<void> {},
    status(): string {
      return "paper";
    },
  };
  return { svc, placed, cancelled };
}

function setup(opts: {
  config?: StrategyConfig;
  tripped?: boolean;
  dryRun?: boolean;
  nakedLegPolicy?: NakedLegPolicy;
  placementBudget?: PlacementBudget;
  polymarket?: FakeVenueOpts;
  kalshi?: FakeVenueOpts;
  orders?: { failCreateFor?: string[]; failUpdate?: boolean };
} = {}) {
  const orders = fakeOrders(opts.orders);
  const fills = fakeFills();
  const pm = fakeVenue("polymarket", opts.polymarket);
  const kalshi = fakeVenue("kalshi", opts.kalshi);
  let n = 0;
  const executor = new TradingExecutor({
    config: opts.config ?? makeConfig(),
    pair,
    venues: venueServices(pm.svc, kalshi.svc),
    orders: orders.repo,
    fills: fills.repo,
    killSwitch: killSwitch(opts.tripped ?? false),
    dryRun: opts.dryRun ?? true,
    nakedLegPolicy: opts.nakedLegPolicy,
    placementBudget: opts.placementBudget,
    logger: silentLogger,
    makeClientOrderId: () => `c${++n}`,
  });
  return { executor, orders, fills, pm, kalshi };
}

/** Size of the executor's private working-order map — to assert terminal orders
 * are dropped, not merely filtered out of `openOrders()`. */
function openMapSize(executor: TradingExecutor): number {
  return (executor as unknown as { open: Map<string, unknown> }).open.size;
}

describe("TradingExecutor", () => {
  it("places both legs of an arb_edge through the venue order port", async () => {
    const { executor, orders, pm, kalshi } = setup();
    executor.onDetection(arbEdge());
    await executor.drain();

    expect(pm.placed).toHaveLength(1);
    expect(kalshi.placed).toHaveLength(1);
    // Polymarket leg resolves conditionId+outcome to the YES token id.
    expect(pm.placed[0]!.marketKey).toBe("pm-yes");
    expect(kalshi.placed[0]!.marketKey).toBe("K-TICK");

    const open = executor.openOrders();
    expect(open).toHaveLength(2);
    expect(open.every((o) => o.status === "open")).toBe(true);
    expect(orders.byClient.get("c1")!.dryRun).toBe(true);
    expect(orders.byClient.get("c1")!.status).toBe("open");
  });

  it("ignores no_edge detections", async () => {
    const { executor, pm, kalshi } = setup();
    executor.onDetection(noEdge());
    await executor.drain();
    expect(pm.placed).toHaveLength(0);
    expect(kalshi.placed).toHaveLength(0);
  });

  it("places nothing while the kill switch is tripped", async () => {
    const { executor, pm, kalshi } = setup({ tripped: true });
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.placed).toHaveLength(0);
    expect(kalshi.placed).toHaveLength(0);
    expect(executor.openOrders()).toHaveLength(0);
  });

  it("onKillSwitch cancels working orders immediately (cancel-only)", async () => {
    const { executor, orders, pm, kalshi } = setup();
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(executor.openOrders()).toHaveLength(2);

    // Trip arrives with no further detection tick: cancel-only right away.
    executor.onKillSwitch();
    await executor.drain();

    expect(pm.cancelled).toHaveLength(1);
    expect(kalshi.cancelled).toHaveLength(1);
    expect(orders.byClient.get("c1")!.status).toBe("cancelled");
    expect(orders.byClient.get("c2")!.status).toBe("cancelled");
    expect(executor.openOrders()).toHaveLength(0);
  });

  it("onKillSwitch is a no-op when no orders are working", async () => {
    const { executor, pm, kalshi } = setup();
    executor.onKillSwitch();
    await executor.drain();
    expect(pm.cancelled).toHaveLength(0);
    expect(kalshi.cancelled).toHaveLength(0);
  });

  it("does not stack a second arb while one is in flight", async () => {
    const { executor, pm } = setup();
    executor.onDetection(arbEdge());
    executor.onDetection(arbEdge());
    await executor.drain();
    // Only the first arb placed its two legs.
    expect(pm.placed).toHaveLength(1);
  });

  it("sizes the arb down to maxPositionSize instead of dropping it", async () => {
    const { executor, pm, kalshi } = setup({
      config: makeConfig({ maxPositionSize: "50" }),
    });
    executor.onDetection(arbEdge()); // maxSize 100, cap 50
    await executor.drain();
    // Both legs placed, clamped to the cap, still hedged at the same size.
    expect(pm.placed).toHaveLength(1);
    expect(kalshi.placed).toHaveLength(1);
    expect(pm.placed[0]!.size).toBe("50");
    expect(kalshi.placed[0]!.size).toBe("50");
    // Limit prices are untouched by the trim.
    expect(pm.placed[0]!.limitPrice).toBe("0.40");
    expect(kalshi.placed[0]!.limitPrice).toBe("0.55");
  });

  it("sizes the arb down to fit maxNotional instead of dropping it", async () => {
    // Σ leg.price = 0.40 + 0.55 = 0.95, cap 50 ⇒ size = 50 / 0.95 ≈ 52.63…
    const { executor, pm, kalshi } = setup({
      config: makeConfig({ maxNotional: "50" }),
    });
    executor.onDetection(arbEdge()); // maxSize 100, notional-limited to ~52.63
    await executor.drain();
    expect(pm.placed).toHaveLength(1);
    const size = pm.placed[0]!.size;
    expect(size).toBe(kalshi.placed[0]!.size);
    // Conservative: notional at limit prices does not exceed the cap.
    const notional = new Decimal(size).times("0.40").plus(new Decimal(size).times("0.55"));
    expect(notional.lte("50")).toBe(true);
  });

  it("places the full size when both caps admit it", async () => {
    const { executor, pm } = setup(); // caps 1000/1000, maxSize 100
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.placed).toHaveLength(1);
    expect(pm.placed[0]!.size).toBe("100");
  });

  it("treats a cap of 0 as unlimited (both disabled ⇒ full size)", async () => {
    const { executor, pm } = setup({
      config: makeConfig({ maxNotional: "0", maxPositionSize: "0" }),
    });
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.placed).toHaveLength(1);
    expect(pm.placed[0]!.size).toBe("100");
  });

  it("drops the arb when the cap-clamped size falls below minPositionSize", async () => {
    // maxNotional 50 ⇒ size ≈ 52.6, but a min floor of 60 rejects it as dust.
    const { executor, pm, kalshi } = setup({
      config: makeConfig({ maxNotional: "50", minPositionSize: "60" }),
    });
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.placed).toHaveLength(0);
    expect(kalshi.placed).toHaveLength(0);
  });

  it("places when the clamped size meets minPositionSize exactly", async () => {
    const { executor, pm } = setup({
      config: makeConfig({ maxPositionSize: "40", minPositionSize: "40" }),
    });
    executor.onDetection(arbEdge()); // clamps to 40, floor 40 ⇒ placed
    await executor.drain();
    expect(pm.placed).toHaveLength(1);
    expect(pm.placed[0]!.size).toBe("40");
  });

  it("applies the tighter of the two caps", async () => {
    // maxPositionSize 30 vs notional-implied 50/0.95 ≈ 52.6 ⇒ position cap wins.
    const { executor, pm } = setup({
      config: makeConfig({ maxPositionSize: "30", maxNotional: "50" }),
    });
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.placed[0]!.size).toBe("30");
  });

  it("reconciles a fill into filled size, status, and the fills table", async () => {
    const { executor, orders, fills } = setup();
    executor.onDetection(arbEdge());
    await executor.drain();

    const fill: VenueFill = {
      venue: "polymarket",
      externalTradeId: "t1",
      clientOrderId: "c1",
      externalOrderId: "ext-c1",
      marketKey: "pm-yes",
      outcome: "YES",
      side: "buy",
      price: "0.40",
      size: "100",
      fee: "0",
      filledAt: 1,
    };
    executor.onFill(fill);
    await executor.drain();

    expect(fills.rows).toHaveLength(1);
    expect(fills.rows[0]!.orderId).toBe("ord-1");
    const order = orders.byClient.get("c1")!;
    expect(order.filledSize).toBe("100");
    expect(order.status).toBe("filled");
    // The filled leg is no longer "working".
    expect(executor.openOrders().some((o) => o.clientOrderId === "c1")).toBe(false);
  });

  it("ignores fills that do not belong to its orders", async () => {
    const { executor, fills } = setup();
    executor.onFill({
      venue: "polymarket",
      externalTradeId: "stranger",
      clientOrderId: "not-ours",
      externalOrderId: null,
      marketKey: "pm-yes",
      outcome: "YES",
      side: "buy",
      price: "0.4",
      size: "1",
      fee: "0",
      filledAt: 1,
    });
    await executor.drain();
    expect(fills.rows).toHaveLength(0);
  });

  it("on a naked leg (halt): cancels the live leg and stops the strategy", async () => {
    const { executor, orders, pm, kalshi } = setup({ kalshi: { reject: true } });
    executor.onDetection(arbEdge());
    await executor.drain();

    // Polymarket leg went live, Kalshi rejected → naked leg.
    expect(pm.placed).toHaveLength(1);
    expect(kalshi.placed).toHaveLength(1);
    expect(pm.cancelled).toHaveLength(1); // live leg unwound
    expect(orders.byClient.get("c1")!.status).toBe("cancelled");
    expect(orders.byClient.get("c2")!.status).toBe("rejected");
    expect(executor.isHalted()).toBe(true);

    // Halted: further detections do nothing.
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.placed).toHaveLength(1);
  });

  it("halts and marks cancel_failed when the venue cancel is not confirmed", async () => {
    // Kalshi rejects → naked leg; the Polymarket unwind cancel then throws.
    // Even under the `unwind` policy this must halt, and the possibly-live leg
    // must NOT be reported flat.
    const { executor, orders, pm } = setup({
      nakedLegPolicy: "unwind",
      kalshi: { reject: true },
      polymarket: { throwOnCancel: true },
    });
    executor.onDetection(arbEdge());
    await executor.drain();

    expect(pm.cancelled).toHaveLength(1); // cancel was attempted
    const pmOrder = orders.byClient.get("c1")!;
    expect(pmOrder.status).toBe("cancel_failed"); // not "cancelled"
    expect(pmOrder.error).toMatch(/cancel failed/);
    expect(executor.isHalted()).toBe(true); // escalated despite unwind policy

    // The unconfirmed leg is still surfaced as working, never flat.
    const open = executor.openOrders();
    expect(open.map((o) => o.clientOrderId)).toContain("c1");

    // Halted: further detections do nothing.
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.placed).toHaveLength(1);
  });

  it("on a naked leg (unwind): unwinds but keeps trading", async () => {
    const { executor, pm } = setup({
      nakedLegPolicy: "unwind",
      kalshi: { reject: true },
    });
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.cancelled).toHaveLength(1);
    expect(executor.isHalted()).toBe(false);

    // Not halted: a later detection can place again (legs are flat now).
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.placed).toHaveLength(2);
  });

  it("drops detections that arrive while an arb is executing (no stale queue)", async () => {
    const orders = fakeOrders();
    const fills = fakeFills();
    // A polymarket venue whose placeOrder blocks until we release the gate, so
    // the first arb stays "executing" while we fire a second detection.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const placedPm: PlaceOrderCommand[] = [];
    const pmSvc: VenueService = {
      venue: "polymarket",
      async placeOrder(cmd: PlaceOrderCommand): Promise<PlaceOrderAck> {
        placedPm.push(cmd);
        await gate;
        return { clientOrderId: cmd.clientOrderId, externalOrderId: "e", status: "open" };
      },
      async cancelOrder(): Promise<void> {},
      async openOrders() {
        return [];
      },
      onFill: () => () => {},
      availableBalance: () => null,
      onBalanceChange: () => () => {},
      async start(): Promise<void> {},
      async close(): Promise<void> {},
      status: () => "paper",
    };
    const kalshi = fakeVenue("kalshi");
    let n = 0;
    const executor = new TradingExecutor({
      config: makeConfig(),
      pair,
      venues: venueServices(pmSvc, kalshi.svc),
      orders: orders.repo,
      fills: fills.repo,
      killSwitch: killSwitch(false),
      dryRun: true,
      logger: silentLogger,
      makeClientOrderId: () => `c${++n}`,
    });

    executor.onDetection(arbEdge()); // starts executing; pm leg blocks on the gate
    // A second detection arrives mid-execution — must be dropped, not queued.
    executor.onDetection(arbEdge({ netEdge: "0.99", legs }));
    release();
    await executor.drain();

    // Only the first arb's polymarket leg was placed; the mid-flight detection
    // was dropped rather than executed on its (now stale) snapshot.
    expect(placedPm).toHaveLength(1);
    expect(kalshi.placed).toHaveLength(1);
  });

  it("full dry-run cycle with PaperVenue: places both legs and records synthetic fills", async () => {
    const orders = fakeOrders();
    const fills = fakeFills();
    // Real paper venues that synthesize fills synchronously for the test.
    const pm = new PaperVenue("polymarket", silentLogger, { schedule: (fn) => fn(), now: () => 5 });
    const kalshi = new PaperVenue("kalshi", silentLogger, { schedule: (fn) => fn(), now: () => 5 });
    const venues = venueServices(pm, kalshi);
    let n = 0;
    const executor = new TradingExecutor({
      config: makeConfig(),
      pair,
      venues,
      orders: orders.repo,
      fills: fills.repo,
      killSwitch: killSwitch(false),
      dryRun: true,
      logger: silentLogger,
      makeClientOrderId: () => `c${++n}`,
    });
    // Wire the venues' fill feeds into the executor, as the strategy does.
    pm.onFill((f) => executor.onFill(f));
    kalshi.onFill((f) => executor.onFill(f));

    executor.onDetection(arbEdge());
    await executor.drain();

    // Both legs placed (dry-run), both fully filled by synthetic fills.
    expect([...orders.byClient.values()].map((o) => o.status)).toEqual([
      "filled",
      "filled",
    ]);
    expect([...orders.byClient.values()].every((o) => o.dryRun)).toBe(true);
    expect(fills.rows).toHaveLength(2);
    expect(fills.rows.map((f) => f.size)).toEqual(["100", "100"]);
    // Nothing left working.
    expect(executor.openOrders()).toHaveLength(0);
  });

  it("when orders.create fails on one leg: no phantom pending, unwinds the live sibling, keeps trading", async () => {
    // Kalshi's create throws (DB blip) *before* its venue is contacted, while the
    // polymarket leg goes live. The create failure must not escape fail-loud: it
    // yields a failed leg (naked-leg unwind of the live sibling) and leaves no
    // stranded "pending" that would block the strategy forever.
    const { executor, orders, pm, kalshi } = setup({
      nakedLegPolicy: "unwind",
      orders: { failCreateFor: ["c2"] },
    });
    executor.onDetection(arbEdge());
    await executor.drain();

    expect(pm.placed).toHaveLength(1);
    expect(kalshi.placed).toHaveLength(0); // create threw before placeOrder
    // Naked leg detected: the live polymarket leg is unwound toward flat.
    expect(pm.cancelled).toHaveLength(1);
    expect(orders.byClient.get("c1")!.status).toBe("cancelled");
    // No phantom pending stranded, nothing left working.
    expect(executor.openOrders()).toHaveLength(0);

    // Not halted (unwind) and not blocked by a phantom: a later arb places again.
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.placed).toHaveLength(2);
  });

  it("halts fail-loud when a live order's status cannot be persisted", async () => {
    // Both legs go live at their venues, but every status write throws — a
    // venue/DB divergence we can't record. Halt so no further arbs stack on a DB
    // we can't trust, while keeping the live orders tracked for a human unwind.
    const { executor, pm, kalshi } = setup({ orders: { failUpdate: true } });
    executor.onDetection(arbEdge());
    await executor.drain();

    expect(pm.placed).toHaveLength(1);
    expect(kalshi.placed).toHaveLength(1);
    expect(executor.isHalted()).toBe(true);
    // The live orders stay tracked in memory for openOrders()/human unwind.
    expect(executor.openOrders()).toHaveLength(2);

    // Halted: further detections do nothing.
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.placed).toHaveLength(1);
  });

  it("prunes fully-filled orders from the working set (bounded memory)", async () => {
    const { executor } = setup();
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(openMapSize(executor)).toBe(2); // both legs working

    for (const [coid, venue, marketKey, outcome, price] of [
      ["c1", "polymarket", "pm-yes", "YES", "0.40"],
      ["c2", "kalshi", "K-TICK", "NO", "0.55"],
    ] as const) {
      executor.onFill({
        venue,
        externalTradeId: `t-${coid}`,
        clientOrderId: coid,
        externalOrderId: `ext-${coid}`,
        marketKey,
        outcome,
        side: "buy",
        price,
        size: "100",
        fee: "0",
        filledAt: 1,
      });
    }
    await executor.drain();

    // Both fully filled ⇒ dropped from the map entirely, not just filtered out.
    expect(openMapSize(executor)).toBe(0);
    expect(executor.openOrders()).toHaveLength(0);
  });

  it("keeps a partially filled order until it completes, then prunes it", async () => {
    const { executor } = setup();
    executor.onDetection(arbEdge());
    await executor.drain();

    const leg = (size: string, tradeId: string) => ({
      venue: "polymarket" as const,
      externalTradeId: tradeId,
      clientOrderId: "c1",
      externalOrderId: "ext-c1",
      marketKey: "pm-yes",
      outcome: "YES" as const,
      side: "buy" as const,
      price: "0.40",
      size,
      fee: "0",
      filledAt: 1,
    });

    executor.onFill(leg("40", "t1")); // partial: 40 of 100
    await executor.drain();
    expect(openMapSize(executor)).toBe(2); // c1 partial (kept) + c2 still open

    executor.onFill(leg("60", "t2")); // completes c1: 100 of 100
    await executor.drain();
    expect(openMapSize(executor)).toBe(1); // c1 pruned; c2 still open
    expect(executor.openOrders().map((o) => o.clientOrderId)).toEqual(["c2"]);
  });

  it("prunes rejected and cancelled orders from the working set", async () => {
    // Kalshi rejects (→ c2 rejected), naked leg unwinds the live pm leg (→ c1
    // cancelled). Both are terminal and must leave the map.
    const { executor } = setup({ kalshi: { reject: true } });
    executor.onDetection(arbEdge());
    await executor.drain();

    expect(executor.isHalted()).toBe(true);
    expect(openMapSize(executor)).toBe(0);
    expect(executor.openOrders()).toHaveLength(0);
  });

  it("treats an all-legs-failed placement as a clean no-op (no exposure, no halt)", async () => {
    const { executor, pm, kalshi } = setup({
      polymarket: { reject: true },
      kalshi: { reject: true },
    });
    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.cancelled).toHaveLength(0);
    expect(kalshi.cancelled).toHaveLength(0);
    expect(executor.isHalted()).toBe(false);
  });
});

/** Both legs ack `filled`, so the executor is idle again after `drain()` and a
 * second detection is admitted rather than dropped by the one-arb-in-flight fence. */
const settles = { ackStatus: "filled" } as const;

describe("TradingExecutor — process placement budget", () => {
  it("places one arb then nothing more once the budget is spent", async () => {
    const { executor, pm, kalshi } = setup({
      placementBudget: createPlacementBudget(1),
      polymarket: settles,
      kalshi: settles,
    });

    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.placed).toHaveLength(1);
    expect(kalshi.placed).toHaveLength(1);

    for (let i = 0; i < 5; i++) {
      executor.onDetection(arbEdge());
      await executor.drain();
    }
    expect(pm.placed).toHaveLength(1);
    expect(kalshi.placed).toHaveLength(1);
    expect(executor.isHalted()).toBe(false);
  });

  it("shares one budget across executors: N strategies still place one arb total", async () => {
    const budget = createPlacementBudget(1);
    const a = setup({ placementBudget: budget, polymarket: settles, kalshi: settles });
    const b = setup({ placementBudget: budget, polymarket: settles, kalshi: settles });

    a.executor.onDetection(arbEdge());
    b.executor.onDetection(arbEdge());
    await Promise.all([a.executor.drain(), b.executor.drain()]);

    expect(a.pm.placed.length + b.pm.placed.length).toBe(1);
    expect(budget.remaining()).toBe(0);
  });

  it("never refunds a spent unit when the placement fails", async () => {
    const budget = createPlacementBudget(1);
    const { executor, pm } = setup({
      placementBudget: budget,
      polymarket: { reject: true },
      kalshi: { reject: true },
    });

    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.placed).toHaveLength(1);
    expect(budget.remaining()).toBe(0);

    executor.onDetection(arbEdge());
    await executor.drain();
    expect(pm.placed).toHaveLength(1);
  });

  it("does not consume the budget for a detection that never places", async () => {
    const budget = createPlacementBudget(1);
    const capped = setup({ placementBudget: budget });
    capped.executor.onDetection(noEdge()); // no actionable legs ⇒ no placement
    await capped.executor.drain();
    expect(capped.pm.placed).toHaveLength(0);
    expect(budget.remaining()).toBe(1);
  });

  it("is unlimited by default (no budget injected)", async () => {
    const { executor, pm } = setup({ polymarket: settles, kalshi: settles });
    for (let i = 0; i < 3; i++) {
      executor.onDetection(arbEdge());
      await executor.drain();
    }
    expect(pm.placed).toHaveLength(3);
  });
});
