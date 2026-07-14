import { randomUUID } from "node:crypto";
import Decimal from "decimal.js";
import type { DetectionResult, TargetLeg } from "../domain/detection.js";
import type { Logger } from "../logger.js";
import type {
  OrderRepository,
  FillRepository,
  MarketPair,
  StrategyConfig,
  UpdateOrderInput,
} from "../repository/index.js";
import type { KillSwitchService } from "../service/index.js";
import type {
  OpenOrderState,
  PlaceOrderAck,
  PlaceOrderCommand,
  VenueFill,
  VenueServices,
} from "../venue/index.js";
import { DEFAULT_NAKED_LEG_POLICY, type NakedLegPolicy } from "./params.js";
import { createPlacementBudget, type PlacementBudget } from "./placement-budget.js";

export type { OpenOrderState } from "../venue/index.js";

/**
 * Stateful order component of a strategy. Consumes detection results and this
 * account's fills, and drives placements/cancellations through the venue order
 * port. Only the executor places orders — never the detector, controller, or
 * repository.
 */
export interface Executor {
  /** React to a fresh detection result (fire-and-forget; work runs async). */
  onDetection(result: DetectionResult): void;
  /** React to the kill switch tripping: cancel working orders immediately
   * (cancel-only), without waiting for the next detection tick. */
  onKillSwitch(): void;
  /** Reconcile one of this account's fills into open-order state + persistence. */
  onFill(fill: VenueFill): void;
  /** Snapshot of orders still working (pending/open/partial). */
  openOrders(): OpenOrderState[];
  /** Await all in-flight reactions (placements, cancels, fill reconciliation).
   * Used by graceful shutdown to drain before closing; a no-op if idle. */
  drain(): Promise<void>;
}

export interface TradingExecutorDeps {
  config: StrategyConfig;
  pair: MarketPair;
  venues: VenueServices;
  orders: OrderRepository;
  fills: FillRepository;
  killSwitch: KillSwitchService;
  /** Effective dry-run: `EXECUTION_ENABLED` off OR the strategy config's
   * `dryRun`. Stamped on every `Order`. When true the runtime injects paper
   * venues, so "dry-run" is enforced by construction, not by branching here. */
  dryRun: boolean;
  /** What to do on a naked leg (see `NakedLegPolicy`). Defaults to `halt`. */
  nakedLegPolicy?: NakedLegPolicy;
  /** Process-wide cap on how many arbs may ever be placed. The *same* instance
   * must be shared by every executor. Defaults to unlimited. */
  placementBudget?: PlacementBudget;
  logger: Logger;
  /** Injectable clock (epoch ms) for deterministic tests. */
  now?: () => number;
  /** Injectable client-order-id generator for deterministic tests. */
  makeClientOrderId?: () => string;
}

/** Order statuses that are still working and thus cancellable. `cancel_failed`
 * is included: a cancel the venue never confirmed leaves the leg possibly live,
 * so we must keep treating it as working (never flat) until a human resolves it. */
const LIVE_STATUSES: ReadonlySet<OpenOrderState["status"]> = new Set([
  "pending",
  "open",
  "partial",
  "cancel_failed",
]);

/** The independent outcome of placing one leg. */
type LegVerdict = "live" | "failed";

/**
 * The M6 executor. On an `arb_edge` it places both legs as marketable limit
 * orders through the venue order port, mirrors them into the `orders` table, and
 * reconciles the venue's fills into `fills` + open-order state. The same class
 * serves the paper and live paths — the difference is purely which `VenueService`
 * the runtime injects.
 *
 * Each leg is placed as its **own independent pipeline** (create → place →
 * update status) and the legs run concurrently, so a slow venue never delays the
 * other leg's recording or widens the one-leg-live window. The only join is the
 * naked-leg safety decision, taken once both pipelines have settled.
 *
 * Safety fences (all mandatory):
 * - **Kill switch** — while tripped: cancel working orders, place nothing.
 * - **Process placement budget** — a process-wide cap on how many arbs may ever
 *   be placed (see `PlacementBudget`). Exhausting it stops all placement until
 *   the process restarts.
 * - **Per-strategy caps** — the arb is sized down to the largest position that
 *   fits `maxPositionSize`/`maxNotional`; only a cap that admits no size at all
 *   drops the detection (and surfaces loudly).
 * - **One arb in flight** — never stack a second arb while legs are still
 *   working (v0 keeps position management trivial and avoids runaway exposure).
 * - **No naked legs, fail loud** — if one leg goes live and the other fails, the
 *   executor unwinds the live leg toward flat and applies `nakedLegPolicy`
 *   (`halt` stops the strategy; `unwind` keeps it running). It never blindly
 *   retries the missing leg.
 */
export class TradingExecutor implements Executor {
  private readonly open = new Map<string, OpenOrderState>();
  private readonly nakedLegPolicy: NakedLegPolicy;
  private readonly placementBudget: PlacementBudget;
  private readonly now: () => number;
  private readonly makeClientOrderId: () => string;
  /** Serializes async reactions so a burst of ticks can't place twice. */
  private chain: Promise<void> = Promise.resolve();
  /** Set once a naked-leg `halt` fires — no further orders until restart. */
  private halted = false;
  /** True from the moment we commit to placing an arb until that placement has
   * fully settled. While set (or while orders are still working), incoming
   * detections are *dropped* rather than queued — a detection is only "the edge
   * as of right now", so a queued one would fire on a stale book. Fills are never
   * dropped; only detections are gated by this. */
  private placing = false;
  /** Latches so an exhausted budget logs once, not on every subsequent tick. */
  private budgetExhaustedLogged = false;

  constructor(private readonly deps: TradingExecutorDeps) {
    this.nakedLegPolicy = deps.nakedLegPolicy ?? DEFAULT_NAKED_LEG_POLICY;
    this.placementBudget = deps.placementBudget ?? createPlacementBudget(0);
    this.now = deps.now ?? (() => Date.now());
    // A bare UUID: Kalshi validates `client_order_id` as a UUID and rejects
    // anything else (`invalid_parameters`). The strategy id lives on its own
    // `Order.strategyId` column, so no tracing is lost by dropping the prefix,
    // and keeping one identical id across our DB, the wire, and the venue echo
    // is what the startup reconciler relies on to match orders.
    this.makeClientOrderId = deps.makeClientOrderId ?? (() => randomUUID());
  }

  /**
   * React to a detection. Unlike fills, detections are **not** queued: if we're
   * already executing an arb (placing, or orders still working) the detection is
   * dropped, because by the time we could act on it its book snapshot would be
   * stale. Only a fresh detection seen while idle is acted on. The kill-switch
   * cancel path stays reachable even mid-execution.
   */
  onDetection(result: DetectionResult): void {
    if (this.halted) return;

    // Kill switch: cancel-only. Checked before the busy-drop so a trip still
    // tears down working orders while an arb is mid-flight.
    if (this.deps.killSwitch.isTripped()) {
      if (this.hasLiveOrders()) {
        this.enqueue(() => this.cancelWorking("kill switch tripped"));
      }
      return;
    }

    if (result.kind !== "arb_edge" || result.legs.length === 0) return;

    // Drop the detection if an arb is already executing — never act on a stale
    // queued snapshot; wait for the next fresh detection once we're idle.
    if (this.placing || this.hasLiveOrders()) return;

    // Process-wide budget spent: place nothing, ever again, until restart. The
    // authoritative claim happens inside the task below (so an aborted task
    // refunds nothing it never spent); this is the quiet, once-logged fast path.
    if (this.placementBudget.remaining() === 0) {
      if (!this.budgetExhaustedLogged) {
        this.budgetExhaustedLogged = true;
        this.deps.logger.warn(
          { strategyId: this.deps.config.id },
          "process placement budget exhausted — placing nothing until restart",
        );
      }
      return;
    }

    // Size the arb down to the largest position the per-strategy caps admit. The
    // detector reports the *full* market opportunity (`result.maxSize`); the
    // executor is the risk fence that trims it to fit `maxPositionSize` /
    // `maxNotional`. The depth walk fills the best levels first, so any smaller
    // size is a top slice whose marginal net edge still clears the configured
    // minimum — trimming stays profitable. Drop only when no size fits at all.
    const targetSize = this.cappedSize(result);
    // Floor: a size the caps trimmed below `minPositionSize` (or to zero) is not
    // worth placing — a dust order that would likely be rejected or leave an
    // awkward residual position. Drop it rather than place it. `0` disables.
    const minSize = new Decimal(this.deps.config.minPositionSize);
    if (targetSize.lte(0) || (minSize.gt(0) && targetSize.lt(minSize))) {
      this.deps.logger.warn(
        {
          strategyId: this.deps.config.id,
          maxSize: result.maxSize,
          targetSize: targetSize.toString(),
          minPositionSize: this.deps.config.minPositionSize,
          maxPositionSize: this.deps.config.maxPositionSize,
          maxNotional: this.deps.config.maxNotional,
        },
        "cap-clamped size below minPositionSize — placing nothing",
      );
      return;
    }
    if (targetSize.lt(result.maxSize)) {
      this.deps.logger.info(
        {
          strategyId: this.deps.config.id,
          maxSize: result.maxSize,
          targetSize: targetSize.toString(),
          maxPositionSize: this.deps.config.maxPositionSize,
          maxNotional: this.deps.config.maxNotional,
        },
        "sized arb down to fit per-strategy caps",
      );
    }
    const legs = this.resizeLegs(result.legs, targetSize);

    // Commit: block further detections until this placement fully settles.
    this.placing = true;
    this.enqueue(async () => {
      try {
        // Re-check aborting guards: this task runs after any queued fills, so the
        // kill switch may have tripped (or a prior task halted us) since admission.
        if (this.halted || this.deps.killSwitch.isTripped()) return;
        // Claim the budget last, once nothing else can abort the placement, and
        // synchronously before the first `await` — the chain plus the event loop
        // make this the atomic point where an arb becomes committed.
        if (!this.placementBudget.tryConsume()) {
          this.deps.logger.warn(
            { strategyId: this.deps.config.id },
            "process placement budget exhausted — placing nothing until restart",
          );
          return;
        }
        this.deps.logger.info(
          {
            strategyId: this.deps.config.id,
            remainingBudget: this.placementBudget.remaining(),
          },
          "consumed one arb from the process placement budget",
        );
        await this.placeArb(legs);
      } finally {
        this.placing = false;
      }
    });
  }

  /**
   * React to the kill switch tripping. Cancel-only, immediately: tear down every
   * working order without waiting for the next detection tick (which may never
   * come in a quiet market). New-order suppression is enforced separately by the
   * `isTripped()` guard in `onDetection`. Idempotent — a no-op if nothing is
   * working or the executor is already halted.
   */
  onKillSwitch(): void {
    if (this.halted) return;
    if (this.hasLiveOrders()) {
      this.enqueue(() => this.cancelWorking("kill switch tripped"));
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

  /** Await all in-flight reactions, including tasks enqueued *by* those reactions
   * (e.g. a synthetic fill emitted during a placement). Tests use this;
   * production is fire-and-forget. */
  async drain(): Promise<void> {
    let prev: Promise<void>;
    do {
      prev = this.chain;
      await prev;
    } while (this.chain !== prev);
  }

  /** Whether the executor has stopped itself after a `halt` fail-loud. */
  isHalted(): boolean {
    return this.halted;
  }

  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch((err) => {
      this.deps.logger.error(
        { err, strategyId: this.deps.config.id },
        "executor task threw",
      );
    });
  }

  /**
   * Place all legs concurrently, each as an independent pipeline, then take the
   * naked-leg decision on the settled verdicts. Some legs live + some failed ⇒
   * naked leg. Every leg failed with none live ⇒ clean no-op (no exposure).
   */
  private async placeArb(legs: TargetLeg[]): Promise<void> {
    const verdicts = await Promise.all(legs.map((leg) => this.placeLeg(leg)));

    const live = verdicts.filter((v) => v === "live").length;
    const failed = verdicts.length - live;

    if (failed > 0 && live > 0) {
      await this.handleNakedLeg(live, failed);
      return;
    }
    if (failed > 0) {
      // Every leg failed; nothing is live — safe, nothing to unwind.
      this.deps.logger.warn(
        { strategyId: this.deps.config.id, failed },
        "all arbitrage legs failed to place; no exposure",
      );
      return;
    }

    this.deps.logger.info(
      { strategyId: this.deps.config.id, dryRun: this.deps.dryRun, legs: legs.length },
      "arbitrage legs placed",
    );
  }

  /**
   * One leg's full lifecycle, independent of the sibling leg: record it pending,
   * place it, then update *its own* status from the ack/rejection/error. Returns
   * whether the leg ended up live (accepted) or failed. Never throws — every
   * failure (persistence, placement, or status update) is captured as a
   * `"failed"`/`"live"` verdict so the naked-leg join always runs and no phantom
   * `pending` is stranded in `this.open`. In-memory `open` state is the source of
   * truth for liveness; a status-update DB write that fails is logged, not fatal.
   */
  private async placeLeg(leg: TargetLeg): Promise<LegVerdict> {
    const cmd = this.toCommand(leg);
    const state: OpenOrderState = {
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
      // The venue was never contacted, so the leg carries no exposure. Drop the
      // phantom `pending` (leaving it would keep `hasLiveOrders()` true forever)
      // and fail the leg so the naked-leg join can unwind any live sibling.
      this.open.delete(cmd.clientOrderId);
      this.deps.logger.error(
        { err, strategyId: this.deps.config.id, clientOrderId: cmd.clientOrderId },
        "failed to persist pending order — leg not placed",
      );
      return "failed";
    }

    let ack: PlaceOrderAck;
    try {
      ack = await this.deps.venues.get(cmd.venue).placeOrder(cmd);
    } catch (err) {
      await this.markError(state, err);
      return "failed";
    }

    if (ack.status === "rejected") {
      await this.markRejected(state, ack);
      return "failed";
    }

    await this.applyAck(state, ack);
    return "live";
  }

  private async handleFill(fill: VenueFill): Promise<void> {
    const state = this.matchOrder(fill);
    if (!state) return; // shared account stream — not one of our orders.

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
    await this.deps.orders.updateByClientOrderId(state.clientOrderId, {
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

    // Fully filled ⇒ terminal; drop it so the map stays bounded. Partial fills
    // stay (still working, more fills expected).
    this.retireIfTerminal(state);
  }

  /** Find the open order a fill belongs to: by client id, else external id. */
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

  private hasLiveOrders(): boolean {
    for (const state of this.open.values()) {
      if (LIVE_STATUSES.has(state.status)) return true;
    }
    return false;
  }

  /**
   * Drop an order from the live map once it reaches a terminal state
   * (filled/cancelled/rejected/error — anything not in `LIVE_STATUSES`). Keeps
   * `this.open` bounded to genuinely-working orders so a long-running strategy
   * doesn't accumulate every order it ever placed, and `matchOrder`/
   * `hasLiveOrders`/`openOrders` scans stay O(working) rather than O(lifetime).
   * A `cancel_failed` leg is *not* terminal (possibly still live) and is kept.
   * Not called from `applyAck`: a `filled` ack still awaits its fill event via
   * the trades feed, so the order must remain matchable until `handleFill`.
   */
  private retireIfTerminal(state: OpenOrderState): void {
    if (!LIVE_STATUSES.has(state.status)) {
      this.open.delete(state.clientOrderId);
    }
  }

  /** Largest position size the per-strategy caps admit for this detection. Starts
   * from the detector's full depth-walked `maxSize` and clamps it down to
   * `maxPositionSize` and to the size whose two-leg notional fits `maxNotional`.
   * A cap of `0` disables that specific clamp (treated as unlimited). The result
   * is `<= 0` only when a positive cap is smaller than one unit of fill — the
   * caller drops the detection in that case. */
  private cappedSize(result: DetectionResult): Decimal {
    const { maxPositionSize, maxNotional } = this.deps.config;
    let size = new Decimal(result.maxSize);

    const posCap = new Decimal(maxPositionSize);
    if (posCap.gt(0)) size = Decimal.min(size, posCap);

    const notionalCap = new Decimal(maxNotional);
    if (notionalCap.gt(0)) {
      // Both legs share one size, so notional = size * Σ leg.price and the
      // largest size that fits is notionalCap / Σ leg.price. Uses the marketable
      // limit prices, so the estimate is conservative: real fills are <= limit,
      // so real spend is <= the cap.
      const priceSum = result.legs.reduce(
        (sum, leg) => sum.plus(leg.price),
        new Decimal(0),
      );
      if (priceSum.gt(0)) size = Decimal.min(size, notionalCap.div(priceSum));
    }

    return this.balanceClampedSize(result, size);
  }

  /**
   * Clamp the (already cap-trimmed) size so **both** legs fit their venue's
   * spendable balance — the "can I actually buy on both sides" fence. An arb pays
   * `size * leg.price` of collateral on each leg's venue, so the largest size a
   * venue admits is `availableBalance / leg.price`; the shared arb size is the
   * min across legs. `availableBalance()` is null for paper/untracked venues,
   * where we don't clamp.
   *
   * No reservation is taken: one-arb-in-flight serializes this strategy, and the
   * balance approximation is decremented on each fill, so the next arb already
   * sizes against the reduced balance. The only unshared slice is another
   * strategy's *unfilled* placement intent on the same wallet — a narrow window
   * that fails safe (over-place → venue rejection → naked-leg fence).
   */
  private balanceClampedSize(result: DetectionResult, size: Decimal): Decimal {
    let clamped = size;
    let bindingVenue: string | null = null;
    for (const leg of result.legs) {
      const available = this.deps.venues.get(leg.venue).availableBalance();
      if (available === null) continue; // paper / untracked venue: no clamp.
      const price = new Decimal(leg.price);
      const legCap = price.gt(0) ? new Decimal(available).div(price) : clamped;
      if (legCap.lt(clamped)) {
        clamped = legCap;
        bindingVenue = leg.venue;
      }
    }
    if (bindingVenue !== null) {
      this.deps.logger.info(
        {
          strategyId: this.deps.config.id,
          bindingVenue,
          preBalanceSize: size.toString(),
          balanceClampedSize: clamped.toString(),
        },
        "sized arb down to fit venue balance",
      );
    }
    return clamped;
  }

  /** Return the legs with their (shared) size replaced by `size`. Both legs of an
   * arb must carry the identical size to stay hedged; the marketable limit prices
   * are left unchanged — a smaller size against the same limit only crosses the
   * better top-of-book levels. Returns the originals untouched when no trim is
   * needed. */
  private resizeLegs(legs: TargetLeg[], size: Decimal): TargetLeg[] {
    const sized = size.toString();
    if (legs.every((leg) => leg.size === sized)) return legs;
    return legs.map((leg) => ({ ...leg, size: sized }));
  }

  /** Resolve a target leg to a venue-native placement command (marketable limit). */
  private toCommand(leg: TargetLeg): PlaceOrderCommand {
    const marketKey =
      leg.venue === "polymarket"
        ? leg.outcome === "YES"
          ? this.deps.pair.polymarketYesTokenId
          : this.deps.pair.polymarketNoTokenId
        : leg.marketKey;
    return {
      clientOrderId: this.makeClientOrderId(),
      venue: leg.venue,
      marketKey,
      outcome: leg.outcome,
      side: leg.side,
      orderType: "limit",
      // An arb leg must never rest: a resting leg leaves the other side of the
      // hedge exposed while the book moves. `ioc` (not `fok`) because the
      // detector's size is depth-walked — a partial cross at the edge price is
      // still profitable, and the naked-leg fence handles the mismatch.
      timeInForce: "ioc",
      limitPrice: leg.price,
      size: leg.size,
    };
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

  private async markRejected(
    state: OpenOrderState,
    ack: PlaceOrderAck,
  ): Promise<void> {
    state.status = "rejected";
    state.externalOrderId = ack.externalOrderId;
    await this.persistUpdate(state.clientOrderId, {
      status: "rejected",
      externalOrderId: ack.externalOrderId,
      error: ack.error ?? "venue rejected order",
      metadata: ack.metadata ?? null,
    });
    this.retireIfTerminal(state); // rejected ⇒ terminal, no fills coming
  }

  private async markError(state: OpenOrderState, err: unknown): Promise<void> {
    state.status = "error";
    await this.persistUpdate(state.clientOrderId, {
      status: "error",
      error: err instanceof Error ? err.message : String(err),
    });
    this.retireIfTerminal(state); // error ⇒ terminal (treated as flat)
  }

  /**
   * Persist an order status update. Never throws (so it can't abort the leg
   * pipeline and skip the naked-leg join), but a failure is **not** benign: the
   * verdict is set by venue reality (recorded in `state` before this call), so
   * the leg is live/rejected as tracked in memory — we just can't durably record
   * it. A live order we can't persist is a divergence between the venue and our
   * durable state, which is exactly what this executor halts on (cf. the
   * unconfirmed-cancel escalation). Halt fail-loud so no further arbs stack on
   * top of a DB we can't trust; the in-memory `state` keeps the order tracked for
   * `openOrders()` and a human unwinds.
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

  /**
   * A naked leg: some legs are live while others failed. Unwind the live legs
   * toward flat, then apply the policy — `halt` stops the strategy, `unwind`
   * lets it keep trading.
   */
  private async handleNakedLeg(live: number, failed: number): Promise<void> {
    this.deps.logger.error(
      { strategyId: this.deps.config.id, live, failed, policy: this.nakedLegPolicy },
      "NAKED LEG — one leg live, another failed; unwinding toward flat",
    );
    await this.cancelWorking("naked-leg unwind");
    if (this.nakedLegPolicy === "halt") {
      this.halted = true;
      this.deps.logger.error(
        { strategyId: this.deps.config.id },
        "EXECUTOR HALTED — no further orders until the strategy is restarted",
      );
    }
  }

  /**
   * Cancel every working order concurrently. If any cancel is *not* confirmed by
   * the venue, escalate: halt the executor (overriding `nakedLegPolicy`) and
   * surface it loudly — a leg of unknown state is strictly worse than a naked
   * leg we can account for, so we stop trading until a human unwinds it.
   */
  private async cancelWorking(reason: string): Promise<void> {
    const working = [...this.open.values()].filter((s) =>
      LIVE_STATUSES.has(s.status),
    );
    const results = await Promise.all(
      working.map((state) => this.cancelOne(state)),
    );
    const failed = results.filter((ok) => !ok).length;
    if (working.length > 0) {
      this.deps.logger.warn(
        { strategyId: this.deps.config.id, reason, count: working.length, failed },
        "cancelled working orders",
      );
    }
    if (failed > 0) {
      this.halted = true;
      this.deps.logger.error(
        { strategyId: this.deps.config.id, failed },
        "EXECUTOR HALTED — cancel not confirmed; leg may be live, human unwind required",
      );
    }
  }

  /**
   * Cancel one working order. Returns `true` only when the venue confirms the
   * cancel; on failure the order is *not* marked `cancelled` (we cannot prove it
   * is flat) — it moves to `cancel_failed` (still a live status) with the error
   * recorded, and the caller escalates to a halt.
   */
  private async cancelOne(state: OpenOrderState): Promise<boolean> {
    try {
      await this.deps.venues.get(state.venue).cancelOrder({
        clientOrderId: state.clientOrderId,
        externalOrderId: state.externalOrderId,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.logger.error(
        { err, strategyId: this.deps.config.id, clientOrderId: state.clientOrderId },
        "CANCEL FAILED — leg may still be live at the venue",
      );
      state.status = "cancel_failed";
      await this.deps.orders.updateByClientOrderId(state.clientOrderId, {
        status: "cancel_failed",
        error: `cancel failed: ${message}`,
      });
      return false;
    }
    state.status = "cancelled";
    await this.deps.orders.updateByClientOrderId(state.clientOrderId, {
      status: "cancelled",
    });
    this.retireIfTerminal(state); // confirmed cancel ⇒ terminal, drop it
    return true;
  }
}
