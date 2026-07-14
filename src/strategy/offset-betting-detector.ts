import { Decimal } from "decimal.js";
import type {
  OffsetHedgeTarget,
  OffsetNoQuoteReason,
  OffsetQuote,
} from "../domain/offset-quote.js";
import type { NormalizedBook } from "../domain/normalized-book.js";
import type { Orientation, Outcome, Venue } from "../domain/types.js";
import type { MarketPair, StrategyConfig } from "../repository/index.js";
import { offsetBettingParamsSchema } from "./offset-params.js";

/** Default freshness bound (ms): reject an observed book older than this.
 * Overridable per strategy via `params.freshnessMaxAgeMs`. */
const DEFAULT_FRESHNESS_MAX_AGE_MS = 5_000;

/** Everything the pure offset detector needs for one evaluation. No I/O. */
export interface OffsetDetectionInput {
  strategyId: string;
  marketPairId: string;
  /** The observed side's book (observing venue, `observingMarketSide`). Absent
   * until it first ticks. */
  observed: NormalizedBook | undefined;
  /** Evaluation time (epoch ms); freshness is measured against this. */
  now: number;
}

/** Construction-time knobs, resolved from a strategy config + its pair. */
export interface OffsetBettingDetectorConfig {
  minEdge: string;
  freshnessMaxAgeMs: number;
  /** Per-strategy sizing bounds; `"0"` disables that bound (unlimited). */
  minPositionSize: string;
  maxPositionSize: string;
  maxNotional: string;
  /** The maker leg: buy the equivalent claim on the making venue. */
  making: { venue: Venue; marketKey: string; outcome: Outcome };
  /** The hedge: buy the complementary claim on the observing venue. */
  hedge: OffsetHedgeTarget;
}

export interface OffsetDetector {
  detect(input: OffsetDetectionInput): OffsetQuote;
}

const ZERO = new Decimal(0);

/**
 * Pure offset-betting detector.
 *
 * A binary event's two claims sum to $1 at settlement. If we can buy the claim
 * `C` cheaply on the making venue and its complement `¬C` on the observing
 * venue, the pair pays exactly $1 and any shortfall below $1 is edge. The
 * observing venue is treated as the fair-price reference: whatever its
 * `observingMarketSide` bid is, the complement `¬C` costs about `1 - thatBid` to
 * take. So resting a maker bid on the making venue at `observedBid - minEdge`
 * locks `minEdge` of edge *if* it fills and the observing book hasn't moved
 * (edge = 1 - makerPrice - hedgeCost = observedBid - makerPrice = minEdge).
 *
 * Sizing walks the observed bid book (deeper bids are cheaper, so the *worst*
 * bid crossed is the binding one): a single maker price of `worstBid - minEdge`
 * keeps every share at or above `minEdge`. The walk stops at `maxPositionSize`,
 * at the `maxNotional` cap, or where `worstBid - minEdge` would go non-positive.
 * A result that can't reach `minPositionSize` is dropped (`insufficient_depth`).
 *
 * `detect` is a total function of its input — zero I/O, no order placement.
 */
export class OffsetBettingDetector implements OffsetDetector {
  private readonly minEdge: Decimal;
  private readonly freshnessMaxAgeMs: number;
  private readonly minPositionSize: Decimal;
  private readonly maxPositionSize: Decimal;
  private readonly maxNotional: Decimal;

  constructor(private readonly cfg: OffsetBettingDetectorConfig) {
    this.minEdge = new Decimal(cfg.minEdge);
    this.freshnessMaxAgeMs = cfg.freshnessMaxAgeMs;
    this.minPositionSize = new Decimal(cfg.minPositionSize);
    this.maxPositionSize = new Decimal(cfg.maxPositionSize);
    this.maxNotional = new Decimal(cfg.maxNotional);
  }

  detect(input: OffsetDetectionInput): OffsetQuote {
    const { observed } = input;
    if (!observed || observed.bids.length === 0) {
      return this.noQuote(input, "no_book");
    }
    if (input.now - observed.receivedAt > this.freshnessMaxAgeMs) {
      return this.noQuote(input, "stale");
    }

    const walk = this.walk(observed);
    if (!walk) return this.noQuote(input, "price_nonpositive");

    if (this.minPositionSize.gt(0) && walk.size.lt(this.minPositionSize)) {
      return this.noQuote(input, "insufficient_depth");
    }

    return {
      strategyId: input.strategyId,
      marketPairId: input.marketPairId,
      kind: "quote",
      making: {
        venue: this.cfg.making.venue,
        marketKey: this.cfg.making.marketKey,
        outcome: this.cfg.making.outcome,
        side: "buy",
        price: walk.makerPrice.toString(),
        size: walk.size.toString(),
      },
      hedge: { ...this.cfg.hedge },
      observedReferencePrice: walk.worstBid.toString(),
      minEdge: this.minEdge.toString(),
      at: input.now,
    };
  }

  /**
   * Walk the observed bids best-first, accumulating size up to
   * `maxPositionSize` (0 = unlimited). Deepening lowers the worst bid, hence the
   * single maker price `worstBid - minEdge`; stop deepening once that price would
   * be non-positive. Then clamp the size so `size * makerPrice <= maxNotional`.
   * Returns `null` when not even the best bid yields a positive maker price.
   */
  private walk(observed: NormalizedBook): {
    size: Decimal;
    worstBid: Decimal;
    makerPrice: Decimal;
  } | null {
    const posCap = this.maxPositionSize.gt(0) ? this.maxPositionSize : null;
    let size = ZERO;
    let worstBid: Decimal | null = null;

    for (const level of observed.bids) {
      if (posCap && size.gte(posCap)) break;
      const price = new Decimal(level.price);
      // Including this level would set the maker price to `price - minEdge`; if
      // that is non-positive there is nothing to quote at this depth or beyond.
      if (price.minus(this.minEdge).lte(0)) break;
      const room = posCap ? posCap.minus(size) : null;
      const take = room ? Decimal.min(level.size, room) : new Decimal(level.size);
      if (take.lte(0)) break;
      size = size.plus(take);
      worstBid = price;
    }

    if (!worstBid) return null;
    const makerPrice = worstBid.minus(this.minEdge);

    if (this.maxNotional.gt(0)) {
      const maxByNotional = this.maxNotional.div(makerPrice);
      if (size.gt(maxByNotional)) size = maxByNotional;
    }

    return { size, worstBid, makerPrice };
  }

  private noQuote(
    input: OffsetDetectionInput,
    reason: OffsetNoQuoteReason,
  ): OffsetQuote {
    return {
      strategyId: input.strategyId,
      marketPairId: input.marketPairId,
      kind: "no_quote",
      reason,
      minEdge: this.minEdge.toString(),
      at: input.now,
    };
  }
}

/**
 * Cross-venue outcome mapping. A pair's `orientation` describes Polymarket↔Kalshi
 * alignment: `aligned` means the same outcome names the same real-world claim on
 * both venues; `inverted` means it flips. Since a pair has exactly these two
 * venues, crossing to the *other* venue flips the outcome iff inverted.
 */
function equivalentOutcome(outcome: Outcome, orientation: Orientation): Outcome {
  if (orientation === "aligned") return outcome;
  return outcome === "YES" ? "NO" : "YES";
}

function opposite(outcome: Outcome): Outcome {
  return outcome === "YES" ? "NO" : "YES";
}

/** The pair-level market key for a venue (Polymarket conditionId or Kalshi
 * ticker). The executor resolves the Polymarket conditionId + outcome to a token
 * id at placement time. */
function marketKeyFor(pair: MarketPair, venue: Venue): string {
  return venue === "polymarket" ? pair.polymarketConditionId : pair.kalshiMarketTicker;
}

/**
 * Build the offset detector for a strategy config + pair, resolving the maker and
 * hedge legs from `observingVenue`/`observingMarketSide` and the pair's
 * orientation. Params are validated at create/update time; the parse here is a
 * defensive fallback for rows written before validation existed.
 */
export function buildOffsetBettingDetector(
  config: StrategyConfig,
  pair: MarketPair,
): OffsetBettingDetector {
  const params = offsetBettingParamsSchema.parse(config.params ?? {});
  const observingVenue = params.observingVenue;
  const makingVenue: Venue = observingVenue === "polymarket" ? "kalshi" : "polymarket";
  const makingOutcome = equivalentOutcome(params.observingMarketSide, pair.orientation);
  const hedgeOutcome = opposite(params.observingMarketSide);

  return new OffsetBettingDetector({
    minEdge: params.minEdge,
    freshnessMaxAgeMs: params.freshnessMaxAgeMs ?? DEFAULT_FRESHNESS_MAX_AGE_MS,
    minPositionSize: config.minPositionSize,
    maxPositionSize: config.maxPositionSize,
    maxNotional: config.maxNotional,
    making: {
      venue: makingVenue,
      marketKey: marketKeyFor(pair, makingVenue),
      outcome: makingOutcome,
    },
    hedge: {
      venue: observingVenue,
      marketKey: marketKeyFor(pair, observingVenue),
      outcome: hedgeOutcome,
      side: "buy",
    },
  });
}

/** The single book an offset strategy observes: the `observingMarketSide` outcome
 * on the observing venue, keyed by that venue's pair-level market key. */
export function observedMarketRef(
  config: StrategyConfig,
  pair: MarketPair,
): { venue: Venue; marketKey: string; outcome: Outcome } {
  const params = offsetBettingParamsSchema.parse(config.params ?? {});
  return {
    venue: params.observingVenue,
    marketKey: marketKeyFor(pair, params.observingVenue),
    outcome: params.observingMarketSide,
  };
}
