import type { Outcome } from "../domain/types.js";
import { stateKey } from "../domain/normalized-book.js";
import type { Logger } from "../logger.js";
import type { OrderBook__Output as KalshiOrderBook } from "../proto/generated/kalshidata/v1/OrderBook.js";
import { ManagedStream, type DataStream } from "./managed-stream.js";
import { normalizeKalshiBook } from "./normalize.js";
import type { BookSink, VenueDataClient, VenueIngestionHealth } from "./types.js";

/** Opens a Kalshi order-book stream for a (ticker, outcome). */
export type KalshiStreamOpener = (
  marketTicker: string,
  outcome: Outcome,
) => DataStream<KalshiOrderBook>;

/**
 * Kalshi ingestion client. Subscribes by `(marketTicker, outcome)` — Kalshi
 * has a distinct book per side — so each pair owns one reconnecting stream.
 */
export class KalshiDataClient implements VenueDataClient {
  private readonly streams = new Map<string, ManagedStream<KalshiOrderBook>>();
  private sink: BookSink = () => { };

  constructor(
    private readonly open: KalshiStreamOpener,
    private readonly logger: Logger,
  ) { }

  private key(marketTicker: string, outcome: Outcome): string {
    return stateKey("kalshi", marketTicker, outcome);
  }

  setBookSink(sink: BookSink): void {
    this.sink = sink;
  }

  subscribe(marketKey: string, outcome: Outcome): void {
    const key = this.key(marketKey, outcome);
    if (this.streams.has(key)) return; // dedupe: one stream per (ticker, outcome)
    const stream = new ManagedStream<KalshiOrderBook>({
      label: `kalshi:${marketKey}:${outcome}`,
      open: () => this.open(marketKey, outcome),
      onData: (msg) => this.sink(normalizeKalshiBook(msg)),
      logger: this.logger,
    });
    this.streams.set(key, stream);
    stream.start();
    this.logger.debug({ marketTicker: marketKey, outcome }, "kalshi subscribed");
  }

  unsubscribe(marketKey: string, outcome: Outcome): void {
    const key = this.key(marketKey, outcome);
    const stream = this.streams.get(key);
    if (!stream) return;
    stream.close();
    this.streams.delete(key);
    this.logger.debug({ marketTicker: marketKey, outcome }, "kalshi unsubscribed");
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
