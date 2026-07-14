import type { Outcome } from "../domain/types.js";
import type { NormalizedBook } from "../domain/normalized-book.js";

/** Where a venue client pushes normalized books (wired to the state store). */
export type BookSink = (book: NormalizedBook) => void;

export interface VenueIngestionHealth {
  /** Active upstream subscriptions (one stream each). */
  subscriptions: number;
  /** Streams currently connected (not in reconnect backoff). */
  connected: number;
  /** Streams currently waiting to reconnect. */
  reconnecting: number;
}

/**
 * A per-venue ingestion client. Manages one reconnecting upstream stream per
 * subscribed market and pushes normalized books to the sink. `outcome` is part
 * of the market identity for both venues: Kalshi keys by `(ticker, outcome)`,
 * Polymarket by `(conditionId, outcome)`.
 */
export interface VenueDataClient {
  setBookSink(sink: BookSink): void;
  subscribe(marketKey: string, outcome: Outcome): void;
  unsubscribe(marketKey: string, outcome: Outcome): void;
  health(): VenueIngestionHealth;
  close(): void;
}
