import type { Outcome, Venue } from "./types.js";

/**
 * Pure output of the offset-betting detector on an observed-book update.
 *
 * The strategy watches one side (`observingMarketSide`) of a market on the
 * *observing* venue and quotes a passive bid for the equivalent claim on the
 * *making* venue, offset below the observed price by `minEdge`. When that maker
 * bid fills, the strategy immediately hedges the *complementary* claim on the
 * observing venue (a taker order), locking a per-share edge.
 *
 * The detector is pure: it computes the maker quote (price + depth-walked size)
 * and names the hedge target, but places nothing. The executor owns all order
 * mechanics — including the hedge price, which is only knowable at fill time.
 * All money fields are decimal-safe strings.
 */
export type OffsetQuoteKind = "quote" | "no_quote";

/**
 * Why a `no_quote` result carries no maker order.
 * - `no_book` — the observed side's book was missing or had no bids.
 * - `stale` — the observed book is older than the freshness bound.
 * - `price_nonpositive` — even the best observed bid minus `minEdge` is <= 0,
 *   so there is no non-negative price to quote at.
 * - `insufficient_depth` — the observed book can't back at least
 *   `minPositionSize` shares (after the offset/notional caps), so a quote would
 *   be dust.
 */
export type OffsetNoQuoteReason =
  | "no_book"
  | "stale"
  | "price_nonpositive"
  | "insufficient_depth";

/** The passive maker order the detector wants resting on the making venue.
 * `marketKey` is the pair-level key (Polymarket conditionId or Kalshi ticker);
 * the executor resolves it to a venue-native id (token) at placement time. */
export interface OffsetMakingLeg {
  venue: Venue;
  marketKey: string;
  outcome: Outcome;
  /** Always `buy` — the strategy accumulates a long position it then hedges. */
  side: "buy";
  /** `observedReferencePrice - minEdge`, the passive bid price. */
  price: string;
  /** Depth-walked, cap-bounded size for the resting order. */
  size: string;
}

/** Where a maker fill is hedged: the complementary claim on the observing venue.
 * No price/size — those are derived per fill by the executor (limit
 * `1 - fillPrice`, size = the fill's size). */
export interface OffsetHedgeTarget {
  venue: Venue;
  marketKey: string;
  outcome: Outcome;
  side: "buy";
}

export interface OffsetQuote {
  strategyId: string;
  marketPairId: string;
  kind: OffsetQuoteKind;
  /** Present only when `kind === "no_quote"`. */
  reason?: OffsetNoQuoteReason;
  /** The maker order to rest; present only when `kind === "quote"`. */
  making?: OffsetMakingLeg;
  /** Where to hedge a maker fill; present only when `kind === "quote"`. */
  hedge?: OffsetHedgeTarget;
  /** The worst (deepest) observed bid crossed to size the quote. */
  observedReferencePrice?: string;
  /** The configured offset, echoed for observability. */
  minEdge: string;
  /** Detection time (epoch ms). */
  at: number;
}
