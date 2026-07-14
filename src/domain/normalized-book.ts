import type { Outcome, Venue } from "./types.js";

/** A single price level. Price is normalized to the common [0,1] scale; both
 * fields are decimal-safe strings (never `number`). */
export interface PriceLevel {
  price: string;
  size: string;
}

/**
 * The single internal order-book type both venues normalize into. In-memory
 * hot-path model — never persisted. Prices are on the common [0,1] scale; both
 * data plugins already serve [0,1] over gRPC, so ingest passes them through.
 */
export interface NormalizedBook {
  venue: Venue;
  /** Polymarket `tokenId` or Kalshi `marketTicker`. */
  marketKey: string;
  outcome: Outcome;
  /** Best-first. */
  bids: PriceLevel[];
  asks: PriceLevel[];
  /** Venue-reported time (freshness signal); null if the venue sent none. */
  sourceTimestamp: string | null;
  /** Local receive time (epoch ms). */
  receivedAt: number;
}

/** The identity of a book in the store: (venue, marketKey, outcome). */
export interface MarketRef {
  venue: Venue;
  marketKey: string;
  outcome: Outcome;
}

/** Stable string key for a `MarketRef`, used to index the state store. */
export function stateKey(venue: Venue, marketKey: string, outcome: Outcome): string {
  return `${venue}:${marketKey}:${outcome}`;
}
