import type { MarketRef, NormalizedBook } from "../domain/normalized-book.js";
import type { Logger } from "../logger.js";
import type { MarketPair, StrategyConfig } from "../repository/index.js";
import type { KillSwitchService } from "../service/index.js";
import type { MarketStateStore } from "../state/index.js";
import type { OpenOrderState, VenueServices } from "../venue/index.js";
import {
  observedMarketRef,
  type OffsetDetector,
} from "./offset-betting-detector.js";
import type { QuotingExecutor } from "./offset-executor.js";
import type { Strategy } from "./strategy.js";

export interface OffsetBettingStrategyDeps {
  config: StrategyConfig;
  pair: MarketPair;
  store: MarketStateStore;
  detector: OffsetDetector;
  executor: QuotingExecutor;
  /** Global kill switch. On trip, the executor cancels its resting order at once
   * rather than waiting for the next book tick. */
  killSwitch: KillSwitchService;
  /** Venue services whose user-fill feeds drive the executor (maker fills trigger
   * hedges; hedge fills complete the pair). */
  venues: VenueServices;
  logger: Logger;
  /** Injectable clock (epoch ms) for deterministic tests. */
  now?: () => number;
}

/**
 * Offset-betting strategy for one pair. Subscribes to a *single* book — the
 * `observingMarketSide` outcome on the observing venue — and on each update runs
 * the pure detector to produce a maker quote, which it hands to the quoting
 * executor. The executor keeps the maker order resting on the making venue and
 * hedges each fill on the observing venue. Fills from *both* venues are routed to
 * the executor (the maker leg lives on one, the hedge on the other).
 *
 * In dry-run the executor's venues are paper, so the full cycle — quote → rest →
 * fill → hedge → reconcile — runs without touching a real venue.
 */
export class OffsetBettingStrategy implements Strategy {
  readonly id: string;
  readonly marketPairId: string;

  private readonly observed: MarketRef;
  private readonly handles: Array<() => void> = [];
  private readonly now: () => number;
  private running = false;

  constructor(private readonly deps: OffsetBettingStrategyDeps) {
    this.id = deps.config.id;
    this.marketPairId = deps.pair.id;
    this.now = deps.now ?? (() => Date.now());
    this.observed = observedMarketRef(deps.config, deps.pair);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    // Subscribing delivers the current snapshot synchronously (if any), so the
    // strategy quotes immediately for an already-live book.
    this.handles.push(
      this.deps.store.subscribe(
        this.observed.venue,
        this.observed.marketKey,
        this.observed.outcome,
        (book) => this.onBookUpdate(book),
      ),
    );
    // Route both venues' account fills into the executor — the maker leg fills on
    // the making venue, the hedge on the observing venue. The executor ignores
    // fills that aren't for its own orders (streams are account-wide).
    for (const venue of [this.deps.venues.polymarket, this.deps.venues.kalshi]) {
      this.handles.push(venue.onFill((fill) => this.deps.executor.onFill(fill)));
      // A balance change on either venue can make the resting maker unhedgeable
      // (or free room to grow it) — re-evaluate the quote against live balances.
      this.handles.push(
        venue.onBalanceChange((snapshot) => this.deps.executor.onBalanceChange(snapshot)),
      );
    }
    this.handles.push(
      this.deps.killSwitch.onTrip(() => this.deps.executor.onKillSwitch()),
    );
    this.deps.logger.info(
      {
        strategyId: this.id,
        marketPairId: this.marketPairId,
        observing: `${this.observed.venue}:${this.observed.marketKey}:${this.observed.outcome}`,
      },
      "offset strategy started",
    );
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    for (const release of this.handles) release();
    this.handles.length = 0;
    this.deps.logger.info({ strategyId: this.id }, "offset strategy stopped");
  }

  async drain(): Promise<void> {
    this.stop();
    // Cancel-only: tear down the resting maker order before we go.
    this.deps.executor.onKillSwitch();
    await this.deps.executor.drain();
    this.deps.logger.info({ strategyId: this.id }, "offset strategy drained");
  }

  isRunning(): boolean {
    return this.running;
  }

  openOrders(): OpenOrderState[] {
    return this.deps.executor.openOrders();
  }

  onBookUpdate(_book: NormalizedBook): void {
    if (!this.running) return;
    const quote = this.deps.detector.detect({
      strategyId: this.id,
      marketPairId: this.marketPairId,
      observed: this.deps.store.getBook(
        this.observed.venue,
        this.observed.marketKey,
        this.observed.outcome,
      ),
      now: this.now(),
    });
    this.deps.executor.onQuote(quote);
  }
}
