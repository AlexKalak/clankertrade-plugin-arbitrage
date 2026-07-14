import type { Outcome } from "../domain/types.js";
import { stateKey } from "../domain/normalized-book.js";
import type { Logger } from "../logger.js";
import type { OrderBook__Output as PolymarketOrderBook } from "../proto/generated/polymarketdata/v1/OrderBook.js";
import { ManagedStream, type DataStream } from "./managed-stream.js";
import { normalizePolymarketBook } from "./normalize.js";
import type { BookSink, VenueDataClient, VenueIngestionHealth } from "./types.js";

/** Opens a Polymarket order-book stream for a (conditionId, outcome). */
export type PolymarketStreamOpener = (
  conditionId: string,
  outcome: Outcome,
) => DataStream<PolymarketOrderBook>;

/**
 * Polymarket ingestion client. Subscribes by `(conditionId, outcome)` via the
 * data plugin's `SubscribeToOrderBook` RPC — the same shape as Kalshi — so each
 * market side owns one reconnecting stream. The subscription's conditionId and
 * outcome are stamped onto every normalized book, keeping the store key aligned
 * with the subscription.
 */
export class PolymarketDataClient implements VenueDataClient {
  private readonly streams = new Map<string, ManagedStream<PolymarketOrderBook>>();
  private sink: BookSink = () => {};

  constructor(
    private readonly open: PolymarketStreamOpener,
    private readonly logger: Logger,
  ) {}

  private key(conditionId: string, outcome: Outcome): string {
    return stateKey("polymarket", conditionId, outcome);
  }

  setBookSink(sink: BookSink): void {
    this.sink = sink;
  }

  subscribe(marketKey: string, outcome: Outcome): void {
    const key = this.key(marketKey, outcome);
    if (this.streams.has(key)) return; // dedupe: one stream per (conditionId, outcome)
    const stream = new ManagedStream<PolymarketOrderBook>({
      label: `polymarket:${marketKey}:${outcome}`,
      open: () => this.open(marketKey, outcome),
      onData: (msg) => this.sink(normalizePolymarketBook(msg, marketKey, outcome)),
      logger: this.logger,
    });
    this.streams.set(key, stream);
    stream.start();
    this.logger.debug({ conditionId: marketKey, outcome }, "polymarket subscribed");
  }

  unsubscribe(marketKey: string, outcome: Outcome): void {
    const key = this.key(marketKey, outcome);
    const stream = this.streams.get(key);
    if (!stream) return;
    stream.close();
    this.streams.delete(key);
    this.logger.debug({ conditionId: marketKey, outcome }, "polymarket unsubscribed");
  }

  health(): VenueIngestionHealth {
    let reconnecting = 0;
    for (const stream of this.streams.values()) {
      if (stream.isReconnecting()) reconnecting++;
    }
    return {
      subscriptions: this.streams.size,
      connected: this.streams.size - reconnecting,
      reconnecting,
    };
  }

  close(): void {
    for (const stream of this.streams.values()) stream.close();
    this.streams.clear();
  }
}
