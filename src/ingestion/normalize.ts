import type { Outcome } from "../domain/types.js";
import type { NormalizedBook, PriceLevel } from "../domain/normalized-book.js";
import type { OrderBook__Output as PolymarketOrderBook } from "../proto/generated/polymarketdata/v1/OrderBook.js";
import type { OrderBook__Output as KalshiOrderBook } from "../proto/generated/kalshidata/v1/OrderBook.js";

/**
 * Proto `OutcomeSide` → domain `Outcome`. The generated `--enums=String` type
 * yields `'OUTCOME_SIDE_YES'`, but we also accept the numeric wire form (1/2)
 * defensively.
 */
export function mapOutcome(raw: string | number): Outcome {
  if (raw === "OUTCOME_SIDE_YES" || raw === 1) return "YES";
  if (raw === "OUTCOME_SIDE_NO" || raw === 2) return "NO";
  throw new Error(`unexpected outcome side: ${String(raw)}`);
}

/** Domain `Outcome` → proto `OutcomeSide` (string form) for outgoing requests. */
export function toProtoOutcome(
  outcome: Outcome,
): "OUTCOME_SIDE_YES" | "OUTCOME_SIDE_NO" {
  return outcome === "YES" ? "OUTCOME_SIDE_YES" : "OUTCOME_SIDE_NO";
}

function emptyToNull(ts: string | undefined): string | null {
  return ts && ts.length > 0 ? ts : null;
}

/** Both data plugins already emit prices on the common [0,1] scale (Polymarket
 * natively; the kalshi-data-plugin converts Kalshi's cents to dollar strings
 * before serving them over gRPC). Copy levels through unchanged. */
function passthroughLevels(
  levels: readonly { price: string; size: string }[] | undefined,
): PriceLevel[] {
  return (levels ?? []).map((l) => ({ price: l.price, size: l.size }));
}

/**
 * Normalize a Polymarket order book. The store key is `(conditionId, outcome)`
 * — the same market/side pair the subscription was opened with — so both are
 * passed in by the client rather than read from the message. This mirrors
 * Kalshi (keyed by `(ticker, outcome)`) and keeps the store key consistent with
 * the subscription regardless of which identifier the upstream book echoes back.
 */
export function normalizePolymarketBook(
  msg: PolymarketOrderBook,
  conditionId: string,
  outcome: Outcome,
  receivedAt: number = Date.now(),
): NormalizedBook {
  return {
    venue: "polymarket",
    marketKey: conditionId,
    outcome,
    bids: passthroughLevels(msg.bids),
    asks: passthroughLevels(msg.asks),
    sourceTimestamp: emptyToNull(msg.sourceTimestamp),
    receivedAt,
  };
}

/**
 * Normalize a Kalshi order book. Prices arrive from the kalshi-data-plugin as
 * dollar strings already on the [0,1] scale (its `maxPriceDollars = 1.0`), so
 * they pass through unchanged — do NOT divide by 100.
 */
export function normalizeKalshiBook(
  msg: KalshiOrderBook,
  receivedAt: number = Date.now(),
): NormalizedBook {
  return {
    venue: "kalshi",
    marketKey: msg.marketTicker,
    outcome: mapOutcome(msg.outcome),
    bids: passthroughLevels(msg.bids),
    asks: passthroughLevels(msg.asks),
    sourceTimestamp: emptyToNull(msg.sourceTimestamp),
    receivedAt,
  };
}
