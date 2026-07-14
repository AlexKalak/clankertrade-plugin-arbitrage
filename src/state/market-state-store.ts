import type { Outcome, Venue } from "../domain/types.js";
import {
  stateKey,
  type MarketRef,
  type NormalizedBook,
} from "../domain/normalized-book.js";
import type { Logger } from "../logger.js";

export type BookListener = (book: NormalizedBook) => void;

/**
 * Port the store uses to open/close upstream subscriptions. Implemented by the
 * ingestion layer. Defined here (by the consumer) so the store never depends on
 * gRPC — dependency inversion. The store calls `subscribe` on the first local
 * subscriber for a market and `unsubscribe` when the last one leaves.
 */
export interface UpstreamGateway {
  subscribe(venue: Venue, marketKey: string, outcome: Outcome): void;
  unsubscribe(venue: Venue, marketKey: string, outcome: Outcome): void;
}

/**
 * Shared, in-memory hot path. Holds the latest `NormalizedBook` per
 * (venue, marketKey, outcome) and fans out updates to local subscribers.
 * **Dedupes upstream subscriptions**: N local subscribers for the same market
 * share one upstream stream. No database access.
 */
export interface MarketStateStore {
  /** Called by ingestion with each normalized book; updates latest + notifies. */
  ingest(book: NormalizedBook): void;
  getBook(venue: Venue, marketKey: string, outcome: Outcome): NormalizedBook | undefined;
  /** Subscribe to a market; returns an unsubscribe function. The current
   * snapshot (if any) is delivered synchronously to the new listener. */
  subscribe(
    venue: Venue,
    marketKey: string,
    outcome: Outcome,
    listener: BookListener,
  ): () => void;
  /** All markets with at least one active local subscription. */
  subscribedMarkets(): MarketRef[];
}

/** One local subscription. Wrapped so that two subscriptions sharing the same
 * listener function are still counted (and released) independently. */
interface Subscription {
  listener: BookListener;
}

export class DefaultMarketStateStore implements MarketStateStore {
  private readonly latest = new Map<string, NormalizedBook>();
  private readonly subscriptions = new Map<string, Set<Subscription>>();
  private readonly refs = new Map<string, MarketRef>();

  constructor(
    private readonly gateway: UpstreamGateway,
    private readonly logger: Logger,
  ) { }

  ingest(book: NormalizedBook): void {
    const key = stateKey(book.venue, book.marketKey, book.outcome);
    this.latest.set(key, book);
    const set = this.subscriptions.get(key);
    if (!set) return;
    for (const sub of set) {
      try {
        sub.listener(book);
      } catch (err) {
        this.logger.error({ err, key }, "book listener threw");
      }
    }
  }

  getBook(
    venue: Venue,
    marketKey: string,
    outcome: Outcome,
  ): NormalizedBook | undefined {
    return this.latest.get(stateKey(venue, marketKey, outcome));
  }

  subscribe(
    venue: Venue,
    marketKey: string,
    outcome: Outcome,
    listener: BookListener,
  ): () => void {
    const key = stateKey(venue, marketKey, outcome);
    let set = this.subscriptions.get(key);
    if (!set) {
      set = new Set();
      this.subscriptions.set(key, set);
      this.refs.set(key, { venue, marketKey, outcome });
      // First local subscriber for this market → open the single upstream stream.
      this.gateway.subscribe(venue, marketKey, outcome);
    }
    const sub: Subscription = { listener };
    set.add(sub);

    // Deliver the current snapshot so late subscribers aren't blind until the
    // next tick.
    const snapshot = this.latest.get(key);
    if (snapshot) {
      try {
        listener(snapshot);
      } catch (err) {
        this.logger.error({ err, key }, "book listener threw on snapshot");
      }
    }

    let released = false;
    return () => {
      if (released) return; // idempotent unsubscribe
      released = true;
      const current = this.subscriptions.get(key);
      if (!current) return;
      current.delete(sub);
      if (current.size === 0) {
        this.subscriptions.delete(key);
        this.refs.delete(key);
        // Last local subscriber gone → close the upstream stream.
        this.gateway.unsubscribe(venue, marketKey, outcome);
      }
    };
  }

  subscribedMarkets(): MarketRef[] {
    return [...this.refs.values()];
  }
}
