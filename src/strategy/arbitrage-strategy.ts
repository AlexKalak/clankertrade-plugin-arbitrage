import type { MarketRef, NormalizedBook } from "../domain/normalized-book.js";
import type { Logger } from "../logger.js";
import type { MarketPair, StrategyConfig } from "../repository/index.js";
import type { KillSwitchService } from "../service/index.js";
import type { MarketStateStore } from "../state/index.js";
import type { OpenOrderState, VenueServices } from "../venue/index.js";
import { ArbitrageDetector, type Detector, type PairBooks } from "./arbitrage-detector.js";
import type { DetectionRecorder } from "./detection-recorder.js";
import type { Executor } from "./executor.js";
import { BpsFeeModel, KalshiFeeModel, ZeroFeeModel } from "./fees.js";
import { arbitrageParamsSchema } from "./params.js";
import type { Strategy } from "./strategy.js";

/** Default freshness bound: reject a direction backed by a book older than this
 * (ms). Overridable per strategy via `params.freshnessMaxAgeMs`. */
const DEFAULT_FRESHNESS_MAX_AGE_MS = 5_000;

/** App-level detector inputs the runtime supplies (from `Config`). */
export interface DetectorDefaults {
  minNetEdge: string;
  polymarketFeeBps: number;
  kalshiFeeModel: string | undefined;
}

/** Build the pure detector for a strategy config, merging its params over the
 * app-level defaults. Params are validated at create/update time (see
 * `strategyParamsSchema`); the parse here is a defensive fallback for rows
 * written before validation existed. */
export function buildArbitrageDetector(
  config: StrategyConfig,
  defaults: DetectorDefaults,
): Detector {
  const params = arbitrageParamsSchema.parse(config.params ?? {});
  return new ArbitrageDetector({
    minNetEdge: params.minNetEdge ?? defaults.minNetEdge,
    freshnessMaxAgeMs: params.freshnessMaxAgeMs ?? DEFAULT_FRESHNESS_MAX_AGE_MS,
    polymarketFee: new BpsFeeModel(defaults.polymarketFeeBps),
    kalshiFee: defaults.kalshiFeeModel
      ? new KalshiFeeModel(defaults.kalshiFeeModel)
      : new ZeroFeeModel(),
    directions: params.directions,
  });
}

export interface ArbitrageStrategyDeps {
  config: StrategyConfig;
  pair: MarketPair;
  store: MarketStateStore;
  detector: Detector;
  executor: Executor;
  recorder: DetectionRecorder;
  /** Global kill switch. On trip, the strategy drives its executor cancel-only
   * immediately rather than waiting for the next book tick. */
  killSwitch: KillSwitchService;
  /** Venue services whose user-fill feeds drive the executor. Paper venues in
   * dry-run, live venues when armed. */
  venues: VenueServices;
  logger: Logger;
  /** Injectable clock (epoch ms) for deterministic tests. */
  now?: () => number;
}

/**
 * Cross-venue arbitrage strategy for one pair. Subscribes to both legs' books in
 * the shared state store; on every update it reads the *current* snapshot of all
 * four books, runs the pure detector, records the result (debounced), and hands
 * it to the executor. In M5 the executor is dry-run, so detections and would-be
 * orders are produced but nothing is placed.
 */
export class ArbitrageStrategy implements Strategy {
  readonly id: string;
  readonly marketPairId: string;

  private readonly markets: MarketRef[];
  private readonly handles: Array<() => void> = [];
  private readonly now: () => number;
  private running = false;

  constructor(private readonly deps: ArbitrageStrategyDeps) {
    this.id = deps.config.id;
    this.marketPairId = deps.pair.id;
    this.now = deps.now ?? (() => Date.now());
    this.markets = pairMarkets(deps.pair);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    // Subscribing delivers the current snapshot synchronously (if any), so the
    // strategy evaluates immediately for already-live books.
    for (const m of this.markets) {
      this.handles.push(
        this.deps.store.subscribe(m.venue, m.marketKey, m.outcome, (book) =>
          this.onBookUpdate(book),
        ),
      );
    }
    // Route each venue's account fills into the executor. The executor ignores
    // fills that aren't for its own orders (the streams are account-wide).
    for (const venue of [this.deps.venues.polymarket, this.deps.venues.kalshi]) {
      this.handles.push(venue.onFill((fill) => this.deps.executor.onFill(fill)));
    }
    // Kill switch: drive the executor cancel-only the instant it trips, rather
    // than only on the next detection tick (which may never arrive in a quiet
    // market). Released with the other handles in stop().
    this.handles.push(
      this.deps.killSwitch.onTrip(() => this.deps.executor.onKillSwitch()),
    );
    this.deps.logger.info(
      { strategyId: this.id, marketPairId: this.marketPairId },
      "strategy started",
    );
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    for (const release of this.handles) release();
    this.handles.length = 0;
    this.deps.logger.info({ strategyId: this.id }, "strategy stopped");
  }

  /**
   * Graceful drain for shutdown. Releases subscriptions first (no new detections
   * or fills), drives the executor cancel-only so no order is left resting, then
   * awaits every in-flight executor reaction. Safe to call whether or not the
   * strategy is still running.
   */
  async drain(): Promise<void> {
    this.stop();
    // Cancel-only: tear down any working order before we go. Idempotent and a
    // no-op when the executor is already flat.
    this.deps.executor.onKillSwitch();
    await this.deps.executor.drain();
    this.deps.logger.info({ strategyId: this.id }, "strategy drained");
  }

  isRunning(): boolean {
    return this.running;
  }

  openOrders(): OpenOrderState[] {
    return this.deps.executor.openOrders();
  }

  onBookUpdate(_book: NormalizedBook): void {
    if (!this.running) return;
    const result = this.deps.detector.detect({
      strategyId: this.id,
      marketPairId: this.marketPairId,
      orientation: this.deps.pair.orientation,
      books: this.currentBooks(),
      now: this.now(),
    });
    this.deps.recorder.record(result);
    this.deps.executor.onDetection(result);
  }

  /** Snapshot all four legs from the store for a single detector evaluation. */
  private currentBooks(): PairBooks {
    const { store } = this.deps;
    const pair = this.deps.pair;
    return {
      polymarketYes: store.getBook("polymarket", pair.polymarketConditionId, "YES"),
      polymarketNo: store.getBook("polymarket", pair.polymarketConditionId, "NO"),
      kalshiYes: store.getBook("kalshi", pair.kalshiMarketTicker, "YES"),
      kalshiNo: store.getBook("kalshi", pair.kalshiMarketTicker, "NO"),
    };
  }
}

/** The four books an arbitrage pair needs live: both Polymarket sides (keyed by
 * conditionId + outcome, like Kalshi's ticker + outcome) and both Kalshi sides. */
export function pairMarkets(pair: MarketPair): MarketRef[] {
  return [
    { venue: "polymarket", marketKey: pair.polymarketConditionId, outcome: "YES" },
    { venue: "polymarket", marketKey: pair.polymarketConditionId, outcome: "NO" },
    { venue: "kalshi", marketKey: pair.kalshiMarketTicker, outcome: "YES" },
    { venue: "kalshi", marketKey: pair.kalshiMarketTicker, outcome: "NO" },
  ];
}
