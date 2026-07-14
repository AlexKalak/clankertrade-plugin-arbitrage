import type { Outcome, Side, Venue } from "./types.js";

/**
 * An intended order the detector says the strategy *would* place to capture an
 * edge. Pure description — the detector never places it; the executor (M6) does.
 * All money fields are decimal-safe strings.
 */
export interface TargetLeg {
  venue: Venue;
  /** Polymarket `conditionId` or Kalshi `marketTicker`; with `outcome` it
   * identifies the book. The executor resolves the Polymarket conditionId +
   * outcome to a token id at placement time. */
  marketKey: string;
  outcome: Outcome;
  /** For cross-venue arbitrage both legs are always `buy` (long both claims). */
  side: Side;
  /** Marketable limit price: the worst level crossed to fill `size`. */
  price: string;
  /** Depth-bounded size for this leg (equal across the two legs of one arb). */
  size: string;
}

/** Detection kinds emitted by strategies. Arbitrage uses the first two. */
export type DetectionKind = "arb_edge" | "no_edge";

/**
 * Why a `no_edge` result carries no actionable legs. Distinguishes "there is a
 * spread but it isn't worth acting on" from "we couldn't even look".
 * - `no_book` — a required leg book was missing or empty.
 * - `stale` — the freshest usable direction relied on a book older than the
 *   freshness bound; a stale book can't be trusted.
 * - `unprofitable` — best direction's net edge is <= 0.
 * - `below_min_edge` — net edge is positive but under the configured minimum.
 */
export type DetectionReason =
  | "no_book"
  | "stale"
  | "unprofitable"
  | "below_min_edge";

/**
 * Pure output of a detector on a book update. Emitted by the strategy (M5),
 * persisted debounced, and surfaced for observability. Produced with zero I/O.
 *
 * Edge conventions (per-share, decimal strings):
 * - `grossEdge` — best (top-of-book) per-share edge before fees:
 *   `1 - bestAsk_polymarketLeg - bestAsk_kalshiLeg`.
 * - `netEdge` — `grossEdge` minus per-share fees on each leg at those prices.
 * - `maxSize` — depth-bounded size for which the *marginal* net edge stays
 *   at or above the configured minimum (walk both books together).
 */
export interface DetectionResult {
  strategyId: string;
  marketPairId: string;
  kind: DetectionKind;
  /** Present only when `kind === "no_edge"`. */
  reason?: DetectionReason;
  /** Intended legs for an `arb_edge`; empty for `no_edge`. */
  legs: TargetLeg[];
  grossEdge: string;
  netEdge: string;
  maxSize: string;
  /** Venue-reported freshness of the two books backing the chosen direction. */
  bookSourceTimestamps: {
    polymarket: string | null;
    kalshi: string | null;
  };
  /** Detection time (epoch ms). */
  at: number;
}
