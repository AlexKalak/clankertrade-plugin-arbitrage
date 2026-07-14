import { randomUUID } from "node:crypto";
import { Decimal } from "decimal.js";
import type { OffsetHedgeTarget, OffsetQuote } from "../domain/offset-quote.js";
import type { Outcome, Venue } from "../domain/types.js";
import type { Logger } from "../logger.js";
import type {
  FillRepository,
  MarketPair,
  OrderRepository,
  StrategyConfig,
  UpdateOrderInput,
} from "../repository/index.js";
import type { KillSwitchService } from "../service/index.js";
import type {
  BalanceSnapshot,
  OpenOrderState,
  PlaceOrderAck,
  PlaceOrderCommand,
  VenueFill,
  VenueServices,
} from "../venue/index.js";

export type { OpenOrderState } from "../venue/index.js";

const ONE = new Decimal(1);

/** Order statuses that are still working (cancellable / not flat). Mirrors the
 * arb executor: `cancel_failed` is *live* — a cancel the venue never confirmed
 * may still rest, so we never treat it as flat. */
const LIVE_STATUSES: ReadonlySet<OpenOrderState["status"]> = new Set([
  "pending",
  "open",
  "partial",
  "cancel_failed",
]);

/**
 * Quoting executor for the offset-betting strategy. Unlike the arb executor
 * (two concurrent taker legs), this keeps **one passive maker order** resting on
 * the making venue and hedges each maker fill with a taker order on the
 * observing venue.
 *
 * - `onQuote` reconciles the resting order to the detector's latest quote:
 *   place if none rests, cancel+replace on any price/size change, cancel on a
 *   `no_quote`. (The detector already applies the size caps; the executor just
 *   tracks the target and requotes on change.)
 * - `onFill` reconciles this account's fills. A *maker* fill (making venue) is
 *   recorded and immediately triggers a hedge for the fill's size at a limit of
 *   `1 - fillPrice` (break-even: never a guaranteed loss, and it tolerates up to
 *   `minEdge` of adverse move before the hedge misses). A *hedge* fill is
 *   recorded and completes the pair.
 *
 * Safety fences:
 * - **Kill switch** — while tripped: cancel the resting order, quote nothing.
 * - **Halt on unhedgeable residual** — if a hedge is rejected (or errors), the
 *   maker leg is naked; the executor cancels the resting order and halts (no
 *   further quotes until restart) so it can't accumulate more unhedged
 *   inventory. A human unwinds. (Partial-IOC residual detection needs a venue
 *   "IOC settled" signal the port doesn't yet expose — see the note on
 *   `handleHedgeFill`; halting on a rejected hedge is the covered case for v0.)
 * - **Dry-run** — enforced by construction: dry-run strategies are built with
 *   paper venues, so nothing reaches a real venue.
 */
export interface QuotingExecutor {
  /** React to a fresh quote (fire-and-forget; work runs async). */
  onQuote(quote: OffsetQuote): void;
  /** React to the kill switch tripping: cancel the resting order immediately. */
  onKillSwitch(): void;
  /** React to a venue balance change: re-evaluate the resting maker's affordable
   * size against the latest quote and cancel/replace-down (or cancel) if the
   * hedge can no longer cover it. */
  onBalanceChange(snapshot: BalanceSnapshot): void;
  /** Reconcile one of this account's fills. */
  onFill(fill: VenueFill): void;
  /** Snapshot of orders still working (the resting maker + any in-flight hedge). */
  openOrders(): OpenOrderState[];
  /** Await all in-flight reactions. Used by graceful shutdown; a no-op if idle. */
  drain(): Promise<void>;
}

export interface OffsetExecutorDeps {
  config: StrategyConfig;
  pair: MarketPair;
  venues: VenueServices;
  orders: OrderRepository;
  fills: FillRepository;
  killSwitch: KillSwitchService;
  /** Effective dry-run (stamped on every `Order`). True whenever the runtime
   * injected paper venues. */
  dryRun: boolean;
  logger: Logger;
  now?: () => number;
  makeClientOrderId?: () => string;
}

/** The maker order the executor is currently trying to keep resting, plus the
 * hedge target that pairs with it. */
interface RestingQuote {
  state: OpenOrderState;
  price: string;
  size: string;
  hedge: OffsetHedgeTarget;
}

export class OffsetExecutor implements QuotingExecutor {
  /** All tracked orders (the maker + hedges), keyed by clientOrderId, for fill
   * matching and `openOrders()`. Terminal orders are dropped to stay bounded. */
  private readonly open = new Map<string, OpenOrderState>();
  /** The current resting maker order, or null when flat/cancelled. */
  private resting: RestingQuote | null = null;
  /** Serializes async reactions so a burst of quotes/fills can't race. */
  private chain: Promise<void> = Promise.resolve();
  /** The newest quote awaiting reconciliation. Quotes are *conflated*, not
   * queued: a burst overwrites this slot so we only ever act on the latest. */
  private pendingQuote: OffsetQuote | null = null;
  /** The latest quote seen (any kind), retained past reconciliation so a balance
   * change can re-evaluate the resting order's affordable size against it. */
  private lastQuote: OffsetQuote | null = null;
  /** Whether a reconcile task is already queued on the chain. Ensures at most one
   * pending reconcile regardless of how many quotes arrive. */
  private reconcileQueued = false;
  /** True once we've halted after an unhedgeable residual — no more quotes. */
  private halted = false;
  private readonly now: () => number;
  private readonly makeClientOrderId: () => string;

  constructor(private readonly deps: OffsetExecutorDeps) {
    this.now = deps.now ?? (() => Date.now());
    // Bare UUID — Kalshi requires `client_order_id` to be a UUID; see the note
    // in `TradingExecutor`.
    this.makeClientOrderId = deps.makeClientOrderId ?? (() => randomUUID());
  }

  /**
   * Accept a quote. Quotes are *conflated to the newest*, not queued: a maker
   * must converge its resting order to the latest fair price, so acting on every
   * intermediate quote in a burst would churn cancel/replace cycles and could
   * even rest a transient order at an already-superseded price. We stash the
   * newest quote and queue at most one reconcile; that reconcile reads whatever
   * is newest when it actually runs. (Contrast the arb executor, which *drops*
   * detections while busy — safe there because it's a one-shot taker.)
   */
  onQuote(quote: OffsetQuote): void {
    if (this.halted) return;
    this.lastQuote = quote;
    this.pendingQuote = quote;
    if (this.reconcileQueued) return;
    this.reconcileQueued = true;
    this.enqueue(() => this.runReconcile());
  }

  /**
   * A venue's spendable balance changed (a poll refresh or a realized-fill
   * decrement). Re-run reconciliation against the latest quote: `reconcileQuote`
   * recomputes the affordable maker size from current balances, so a drop that
   * makes the resting order unhedgeable cancels/replaces it down (or cancels it),
   * and a recovery lets it grow back. No-op until a first quote exists.
   */
  onBalanceChange(_snapshot: BalanceSnapshot): void {
    if (this.halted || !this.lastQuote) return;
    this.pendingQuote = this.lastQuote;
    if (this.reconcileQueued) return;
    this.reconcileQueued = true;
    this.enqueue(() => this.runReconcile());
  }

  /**
   * Reconcile against the newest pending quote. The queued flag is cleared *before*
   * the await, so a quote arriving mid-reconcile stashes itself and queues exactly
   * one follow-up (which runs after this one and after any fills that arrived in
   * between) — conflating everything else in the burst.
   */
  private async runReconcile(): Promise<void> {
    this.reconcileQueued = false;
    const quote = this.pendingQuote;
    this.pendingQuote = null;
    if (!quote) return;
    await this.reconcileQuote(quote);
  }

  onKillSwitch(): void {
    if (this.halted) return;
    if (this.resting) {
      this.enqueue(async () => {
        await this.cancelResting("kill switch tripped");
      });
    }
  }

  onFill(fill: VenueFill): void {
    this.enqueue(() => this.handleFill(fill));
  }

  openOrders(): OpenOrderState[] {
    return [...this.open.values()]
      .filter((o) => LIVE_STATUSES.has(o.status))
      .map((o) => ({ ...o }));
  }

  async drain(): Promise<void> {
    let prev: Promise<void>;
    do {
      prev = this.chain;
      await prev;
    } while (this.chain !== prev);
  }

  /** Whether the executor has stopped itself after an unhedgeable residual. */
  isHalted(): boolean {
    return this.halted;
  }

  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch((err) => {
      this.deps.logger.error(
        { err, strategyId: this.deps.config.id },
        "offset executor task threw",
      );
    });
  }

  /**
   * Reconcile the resting order to the latest quote. Cancel on `no_quote` or a
   * tripped kill switch; otherwise place if nothing rests, keep the current order
   * if the target is unchanged, or cancel+replace on any price/size change.
   */
  private async reconcileQuote(quote: OffsetQuote): Promise<void> {
    if (this.halted) return;

    if (this.deps.killSwitch.isTripped()) {
      if (this.resting) await this.cancelResting("kill switch tripped");
      return;
    }

    if (quote.kind !== "quote" || !quote.making || !quote.hedge) {
      if (this.resting) await this.cancelResting(`no quote (${quote.reason ?? "none"})`);
      return;
    }

    const { price } = quote.making;
    // Clamp the detector's size to what the balances can actually back — the
    // maker leg on its venue and, crucially, the *hedge* on the observing venue.
    // Comparing the resting order against this (not the raw quote size) is what
    // makes a balance drop trigger a cancel/replace even when the quote is
    // unchanged.
    const effective = this.effectiveMakingSize(quote.making, quote.hedge);
    const minStake = new Decimal(this.deps.config.minPositionSize);
    if (effective.lte(0) || (minStake.gt(0) && effective.lt(minStake))) {
      // Can't rest a size we could hedge (or it'd be dust): stay flat rather than
      // risk an unhedgeable maker fill.
      if (this.resting) {
        this.deps.logger.warn(
          {
            strategyId: this.deps.config.id,
            quotedSize: quote.making.size,
            affordableSize: effective.toString(),
            minPositionSize: this.deps.config.minPositionSize,
          },
          "balance can't back a hedgeable maker size — cancelling resting quote",
        );
        await this.cancelResting("balance below hedgeable size");
      }
      return;
    }
    const size = effective.toString();
    if (this.resting && this.resting.price === price && this.resting.size === size) {
      return; // target unchanged — leave the resting order in place.
    }

    // Any price/size change (or a fresh quote while flat) → replace. Cancel the
    // old order first so we never hold two maker orders at once.
    if (this.resting) {
      const cancelled = await this.cancelResting("requote");
      if (!cancelled) return; // cancel unconfirmed → halted; don't stack a new one.
    }
    await this.placeMaker(quote, size);
  }

  /**
   * The largest maker size both balances can back. The maker leg pays
   * `size * price` on its venue; a maker fill is later hedged at ~`1 - price` per
   * share on the observing venue, so the hedge budget usually binds. Uses the
   * approximate (poll − fills-since) balance, and treats a null balance
   * (paper/untracked venue) as unconstrained.
   */
  private effectiveMakingSize(
    making: NonNullable<OffsetQuote["making"]>,
    hedge: NonNullable<OffsetQuote["hedge"]>,
  ): Decimal {
    let size = new Decimal(making.size);
    const makerPrice = new Decimal(making.price);

    const makerAvail = this.deps.venues.get(making.venue).availableBalance();
    if (makerAvail !== null && makerPrice.gt(0)) {
      size = Decimal.min(size, new Decimal(makerAvail).div(makerPrice));
    }

    const hedgeAvail = this.deps.venues.get(hedge.venue).availableBalance();
    const hedgePrice = ONE.minus(makerPrice); // limit ≈ 1 - fillPrice at fill time
    if (hedgeAvail !== null && hedgePrice.gt(0)) {
      size = Decimal.min(size, new Decimal(hedgeAvail).div(hedgePrice));
    }

    return Decimal.max(size, 0);
  }

  /** Place the passive maker order at `size` (balance-clamped) and record it as
   * the resting quote. */
  private async placeMaker(quote: OffsetQuote, size: string): Promise<void> {
    const making = quote.making!;
    const cmd: PlaceOrderCommand = {
      clientOrderId: this.makeClientOrderId(),
      venue: making.venue,
      marketKey: this.resolveMarketKey(making.venue, making.outcome, making.marketKey),
      outcome: making.outcome,
      side: making.side,
      orderType: "limit",
      // The maker leg *rests*: `gtc`, so it stays on the book until it fills or we
      // requote. (Contrast the arb legs, which are ioc and must never rest.)
      timeInForce: "gtc",
      limitPrice: making.price,
      size,
    };
    const state = this.newState(cmd);
    this.open.set(cmd.clientOrderId, state);
    try {
      await this.deps.orders.create({
        strategyId: this.deps.config.id,
        clientOrderId: cmd.clientOrderId,
        venue: cmd.venue,
        marketKey: cmd.marketKey,
        outcome: cmd.outcome,
        side: cmd.side,
        orderType: cmd.orderType,
        limitPrice: cmd.limitPrice,
        requestedSize: cmd.size,
        dryRun: this.deps.dryRun,
        status: "pending",
      });
    } catch (err) {
      this.open.delete(cmd.clientOrderId);
      this.deps.logger.error(
        { err, strategyId: this.deps.config.id, clientOrderId: cmd.clientOrderId },
        "failed to persist maker order — not placed",
      );
      return;
    }

    let ack: PlaceOrderAck;
    try {
      ack = await this.deps.venues.get(cmd.venue).placeOrder(cmd);
    } catch (err) {
      await this.markError(state, err);
      return;
    }
    if (ack.status === "rejected") {
      await this.markRejected(state, ack);
      return;
    }
    await this.applyAck(state, ack);
    this.resting = { state, price: making.price, size, hedge: quote.hedge! };
    this.deps.logger.info(
      {
        strategyId: this.deps.config.id,
        clientOrderId: cmd.clientOrderId,
        price: making.price,
        size,
        quotedSize: making.size,
        dryRun: this.deps.dryRun,
      },
      "maker quote resting",
    );
  }

  /** Reconcile one fill: route maker fills to the hedge trigger, hedge fills to
   * completion, and ignore fills that aren't for one of our orders. */
  private async handleFill(fill: VenueFill): Promise<void> {
    const state = this.matchOrder(fill);
    if (!state) return; // shared account stream — not one of our orders.

    // Capture the maker/hedge decision *before* recording, which may clear
    // `this.resting` when the maker order fully fills. `hedgeTarget` is snapshotted
    // for the same reason: a full fill must still hedge.
    const restingId = this.resting?.state.clientOrderId;
    const hedgeTarget = this.resting?.hedge;
    const isMaker = restingId === state.clientOrderId;

    await this.recordFill(state, fill);

    if (isMaker && hedgeTarget) {
      await this.hedge(fill, hedgeTarget);
    } else {
      this.handleHedgeFill(state);
    }
  }

  /** Persist the fill and advance the order's filled size / status. */
  private async recordFill(state: OpenOrderState, fill: VenueFill): Promise<void> {
    const order = await this.deps.orders.findByClientOrderId(state.clientOrderId);
    await this.deps.fills.record({
      orderId: order?.id ?? null,
      strategyId: this.deps.config.id,
      venue: fill.venue,
      marketKey: fill.marketKey,
      outcome: fill.outcome,
      side: fill.side,
      price: fill.price,
      size: fill.size,
      fee: fill.fee,
      externalTradeId: fill.externalTradeId,
      filledAt: new Date(fill.filledAt),
      metadata: fill.metadata ?? null,
    });

    state.filledSize = new Decimal(state.filledSize).plus(fill.size).toString();
    const complete = new Decimal(state.filledSize).gte(state.requestedSize);
    state.status = complete ? "filled" : "partial";
    await this.persistUpdate(state.clientOrderId, {
      filledSize: state.filledSize,
      status: state.status,
    });
    this.deps.logger.info(
      {
        strategyId: this.deps.config.id,
        clientOrderId: state.clientOrderId,
        filledSize: state.filledSize,
        status: state.status,
      },
      "fill reconciled",
    );
    // A fully-filled maker order is no longer resting; drop it so a later requote
    // places fresh. Fully-filled orders are terminal for tracking.
    if (complete) {
      if (this.resting?.state.clientOrderId === state.clientOrderId) this.resting = null;
      this.open.delete(state.clientOrderId);
    }
  }

  /**
   * Hedge a maker fill: take the complementary claim on the observing venue for
   * the fill's size, at a limit of `1 - fillPrice`. That break-even cap means we
   * never lock a guaranteed loss on the pair, and — since the observing complement
   * ordinarily costs about `1 - observedBid` and the maker filled at
   * `observedBid - minEdge` — the IOC crosses with `minEdge` of slack in a stable
   * market. A rejected/errored hedge leaves the maker leg naked → halt.
   */
  private async hedge(fill: VenueFill, target: OffsetHedgeTarget): Promise<void> {
    const limit = ONE.minus(fill.price);
    if (limit.lte(0)) {
      // Maker filled at >= $1 — impossible on a [0,1] book, but guard anyway:
      // there is no non-negative hedge price, so the leg is naked.
      await this.haltNaked(fill.size, "maker fill price >= 1; cannot hedge");
      return;
    }
    const cmd: PlaceOrderCommand = {
      clientOrderId: this.makeClientOrderId(),
      venue: target.venue,
      marketKey: this.resolveMarketKey(target.venue, target.outcome, target.marketKey),
      outcome: target.outcome,
      side: target.side,
      orderType: "limit",
      // The hedge must not rest — it fills what it can now or is dropped.
      timeInForce: "ioc",
      limitPrice: limit.toString(),
      size: fill.size,
    };
    const state = this.newState(cmd);
    this.open.set(cmd.clientOrderId, state);
    try {
      await this.deps.orders.create({
        strategyId: this.deps.config.id,
        clientOrderId: cmd.clientOrderId,
        venue: cmd.venue,
        marketKey: cmd.marketKey,
        outcome: cmd.outcome,
        side: cmd.side,
        orderType: cmd.orderType,
        limitPrice: cmd.limitPrice,
        requestedSize: cmd.size,
        dryRun: this.deps.dryRun,
        status: "pending",
      });
    } catch (err) {
      this.open.delete(cmd.clientOrderId);
      this.deps.logger.error(
        { err, strategyId: this.deps.config.id, clientOrderId: cmd.clientOrderId },
        "failed to persist hedge order — maker leg is NAKED",
      );
      await this.haltNaked(fill.size, "hedge persistence failed");
      return;
    }

    let ack: PlaceOrderAck;
    try {
      ack = await this.deps.venues.get(cmd.venue).placeOrder(cmd);
    } catch (err) {
      await this.markError(state, err);
      await this.haltNaked(fill.size, "hedge placement threw");
      return;
    }
    if (ack.status === "rejected") {
      await this.markRejected(state, ack);
      await this.haltNaked(fill.size, ack.error ?? "hedge rejected");
      return;
    }
    await this.applyAck(state, ack);
    this.deps.logger.info(
      {
        strategyId: this.deps.config.id,
        clientOrderId: cmd.clientOrderId,
        size: fill.size,
        limit: cmd.limitPrice,
      },
      "hedge placed",
    );
  }

  /**
   * A hedge fill arrived. When it fully covers the hedge order's requested size
   * the pair is complete; the order is already retired by `recordFill`.
   *
   * NOTE (v0 limitation): an IOC that *partially* fills and is then dropped by the
   * venue leaves an unhedged residual, but the venue port exposes no "IOC settled
   * with X filled" signal, so we can't distinguish "more fills coming" from "done,
   * underfilled" here. We halt on the failures we *can* observe (rejected/errored
   * hedge, above); full residual reconciliation awaits a settle signal.
   */
  private handleHedgeFill(state: OpenOrderState): void {
    if (state.status === "filled") {
      this.deps.logger.info(
        { strategyId: this.deps.config.id, clientOrderId: state.clientOrderId },
        "hedge complete — pair hedged",
      );
    }
  }

  /** Cancel the resting maker order. Returns true only on a confirmed cancel; a
   * failed cancel moves it to `cancel_failed` and halts (leg may be live). */
  private async cancelResting(reason: string): Promise<boolean> {
    const resting = this.resting;
    if (!resting) return true;
    const ok = await this.cancelOne(resting.state);
    this.resting = null;
    this.deps.logger.info(
      { strategyId: this.deps.config.id, reason, confirmed: ok },
      "cancelled resting maker order",
    );
    return ok;
  }

  private async cancelOne(state: OpenOrderState): Promise<boolean> {
    if (!LIVE_STATUSES.has(state.status)) return true;
    try {
      await this.deps.venues.get(state.venue).cancelOrder({
        clientOrderId: state.clientOrderId,
        externalOrderId: state.externalOrderId,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.halted = true;
      state.status = "cancel_failed";
      await this.persistUpdate(state.clientOrderId, {
        status: "cancel_failed",
        error: `cancel failed: ${message}`,
      });
      this.deps.logger.error(
        { err, strategyId: this.deps.config.id, clientOrderId: state.clientOrderId },
        "EXECUTOR HALTED — cancel not confirmed; maker order may be live, human unwind required",
      );
      return false;
    }
    state.status = "cancelled";
    await this.persistUpdate(state.clientOrderId, { status: "cancelled" });
    this.open.delete(state.clientOrderId);
    return true;
  }

  /** Halt after an unhedged residual: cancel any resting maker order and stop
   * quoting so we accumulate no more unhedged inventory. A human unwinds. */
  private async haltNaked(size: string, reason: string): Promise<void> {
    this.halted = true;
    this.deps.logger.error(
      { strategyId: this.deps.config.id, unhedgedSize: size, reason },
      "NAKED MAKER LEG — hedge failed; EXECUTOR HALTED, human unwind required",
    );
    if (this.resting) await this.cancelResting("naked-leg halt");
  }

  private matchOrder(fill: VenueFill): OpenOrderState | undefined {
    if (fill.clientOrderId) {
      const byClient = this.open.get(fill.clientOrderId);
      if (byClient) return byClient;
    }
    if (fill.externalOrderId) {
      for (const state of this.open.values()) {
        if (state.externalOrderId === fill.externalOrderId) return state;
      }
    }
    return undefined;
  }

  private newState(cmd: PlaceOrderCommand): OpenOrderState {
    return {
      clientOrderId: cmd.clientOrderId,
      externalOrderId: null,
      venue: cmd.venue,
      marketKey: cmd.marketKey,
      outcome: cmd.outcome,
      side: cmd.side,
      limitPrice: cmd.limitPrice,
      requestedSize: cmd.size,
      filledSize: "0",
      status: "pending",
    };
  }

  /** Resolve a pair-level market key + outcome to the venue-native id. Only
   * Polymarket needs resolution (conditionId → token id); Kalshi's ticker is
   * already venue-native. */
  private resolveMarketKey(venue: Venue, outcome: Outcome, marketKey: string): string {
    if (venue !== "polymarket") return marketKey;
    return outcome === "YES"
      ? this.deps.pair.polymarketYesTokenId
      : this.deps.pair.polymarketNoTokenId;
  }

  private async applyAck(state: OpenOrderState, ack: PlaceOrderAck): Promise<void> {
    state.externalOrderId = ack.externalOrderId;
    state.status = ack.status;
    await this.persistUpdate(state.clientOrderId, {
      status: ack.status,
      externalOrderId: ack.externalOrderId,
      metadata: ack.metadata ?? null,
    });
  }

  private async markRejected(state: OpenOrderState, ack: PlaceOrderAck): Promise<void> {
    state.status = "rejected";
    state.externalOrderId = ack.externalOrderId;
    await this.persistUpdate(state.clientOrderId, {
      status: "rejected",
      externalOrderId: ack.externalOrderId,
      error: ack.error ?? "venue rejected order",
      metadata: ack.metadata ?? null,
    });
    this.open.delete(state.clientOrderId);
  }

  private async markError(state: OpenOrderState, err: unknown): Promise<void> {
    state.status = "error";
    await this.persistUpdate(state.clientOrderId, {
      status: "error",
      error: err instanceof Error ? err.message : String(err),
    });
    this.open.delete(state.clientOrderId);
  }

  /**
   * Persist an order status update. Never throws (so it can't abort a reaction
   * mid-way), but a failure means our durable state diverged from venue reality —
   * halt fail-loud so no further quotes stack on a DB we can't trust.
   */
  private async persistUpdate(
    clientOrderId: string,
    patch: UpdateOrderInput,
  ): Promise<void> {
    try {
      await this.deps.orders.updateByClientOrderId(clientOrderId, patch);
    } catch (err) {
      this.halted = true;
      this.deps.logger.error(
        { err, strategyId: this.deps.config.id, clientOrderId, patch },
        "EXECUTOR HALTED — failed to persist order status; venue/DB divergence, human unwind required",
      );
    }
  }
}
