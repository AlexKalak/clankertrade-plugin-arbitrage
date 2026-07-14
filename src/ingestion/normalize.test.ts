import { describe, expect, it } from "vitest";
import type { OrderBook__Output as PolymarketOrderBook } from "../proto/generated/polymarketdata/v1/OrderBook.js";
import type { OrderBook__Output as KalshiOrderBook } from "../proto/generated/kalshidata/v1/OrderBook.js";
import {
  mapOutcome,
  normalizeKalshiBook,
  normalizePolymarketBook,
  toProtoOutcome,
} from "./normalize.js";

describe("outcome mapping", () => {
  it("maps proto string and numeric forms", () => {
    expect(mapOutcome("OUTCOME_SIDE_YES")).toBe("YES");
    expect(mapOutcome("OUTCOME_SIDE_NO")).toBe("NO");
    expect(mapOutcome(1)).toBe("YES");
    expect(mapOutcome(2)).toBe("NO");
  });

  it("throws on unspecified/unknown", () => {
    expect(() => mapOutcome("OUTCOME_SIDE_UNSPECIFIED")).toThrow();
    expect(() => mapOutcome(0)).toThrow();
  });

  it("round-trips to proto", () => {
    expect(toProtoOutcome("YES")).toBe("OUTCOME_SIDE_YES");
    expect(toProtoOutcome("NO")).toBe("OUTCOME_SIDE_NO");
  });
});

describe("normalizePolymarketBook", () => {
  it("keys by the subscription (conditionId, outcome) and passes [0,1] prices through", () => {
    const msg: PolymarketOrderBook = {
      tokenId: "tok-1",
      conditionId: "ignored-echo",
      marketId: "mkt-1",
      outcome: "OUTCOME_SIDE_NO", // echoed value is ignored; subscription wins
      lastUpdatedAt: "2026-07-06T00:00:00Z",
      bids: [{ price: "0.61", size: "100" }],
      asks: [{ price: "0.63", size: "80" }],
      sourceTimestamp: "2026-07-06T00:00:01Z",
    };
    const book = normalizePolymarketBook(msg, "cond-1", "YES", 1234);
    expect(book).toEqual({
      venue: "polymarket",
      marketKey: "cond-1",
      outcome: "YES",
      bids: [{ price: "0.61", size: "100" }],
      asks: [{ price: "0.63", size: "80" }],
      sourceTimestamp: "2026-07-06T00:00:01Z",
      receivedAt: 1234,
    });
  });

  it("maps empty sourceTimestamp to null", () => {
    const msg = {
      tokenId: "t",
      conditionId: "",
      marketId: "",
      outcome: "OUTCOME_SIDE_NO",
      lastUpdatedAt: "",
      bids: [],
      asks: [],
      sourceTimestamp: "",
    } satisfies PolymarketOrderBook;
    expect(normalizePolymarketBook(msg, "cond-x", "NO").sourceTimestamp).toBeNull();
  });
});

describe("normalizeKalshiBook", () => {
  it("passes through [0,1] dollar prices and sizes unchanged", () => {
    // The kalshi-data-plugin already serves dollar-denominated prices in [0,1]
    // over gRPC; the normalizer must not rescale them.
    const msg: KalshiOrderBook = {
      marketTicker: "TICK-1",
      outcome: "OUTCOME_SIDE_YES",
      lastUpdatedAt: "",
      bids: [
        { price: "0.55", size: "10" },
        { price: "0.01", size: "3" },
      ],
      asks: [{ price: "0.99", size: "7" }],
      sourceTimestamp: "2026-07-06T00:00:02Z",
    };
    const book = normalizeKalshiBook(msg, 999);
    expect(book.venue).toBe("kalshi");
    expect(book.marketKey).toBe("TICK-1");
    expect(book.outcome).toBe("YES");
    expect(book.bids).toEqual([
      { price: "0.55", size: "10" },
      { price: "0.01", size: "3" },
    ]);
    expect(book.asks).toEqual([{ price: "0.99", size: "7" }]);
    expect(book.receivedAt).toBe(999);
  });
});
