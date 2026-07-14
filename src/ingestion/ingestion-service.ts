import type { Outcome, Venue } from "../domain/types.js";
import type { Logger } from "../logger.js";
import type { MarketStateStore, UpstreamGateway } from "../state/index.js";
import type { VenueDataClient, VenueIngestionHealth } from "./types.js";

export interface IngestionHealth {
  polymarket: VenueIngestionHealth;
  kalshi: VenueIngestionHealth;
}

/**
 * Routes the store's `UpstreamGateway` calls to the right venue client and
 * exposes aggregate ingestion health. Also binds each client's book sink to the
 * store's `ingest`, closing the loop: books flow client → store, subscriptions
 * flow store → client.
 */
export class IngestionService implements UpstreamGateway {
  constructor(
    private readonly polymarket: VenueDataClient,
    private readonly kalshi: VenueDataClient,
    private readonly logger: Logger,
  ) {}

  /** Wire book delivery into the store. Call once after the store is built. */
  bindStore(store: MarketStateStore): void {
    this.polymarket.setBookSink((book) => store.ingest(book));
    this.kalshi.setBookSink((book) => store.ingest(book));
  }

  private clientFor(venue: Venue): VenueDataClient {
    return venue === "polymarket" ? this.polymarket : this.kalshi;
  }

  subscribe(venue: Venue, marketKey: string, outcome: Outcome): void {
    this.clientFor(venue).subscribe(marketKey, outcome);
    this.logger.debug({ venue, marketKey, outcome }, "upstream subscribe");
  }

  unsubscribe(venue: Venue, marketKey: string, outcome: Outcome): void {
    this.clientFor(venue).unsubscribe(marketKey, outcome);
    this.logger.debug({ venue, marketKey, outcome }, "upstream unsubscribe");
  }

  health(): IngestionHealth {
    return {
      polymarket: this.polymarket.health(),
      kalshi: this.kalshi.health(),
    };
  }

  close(): void {
    this.polymarket.close();
    this.kalshi.close();
  }
}
