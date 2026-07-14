import { describe, expect, it } from "vitest";
import type { NormalizedBook, PriceLevel } from "../domain/normalized-book.js";
import type { Outcome, Venue } from "../domain/types.js";
import {
  ArbitrageDetector,
  type ArbitrageDetectorConfig,
  type DetectionInput,
  type PairBooks,
} from "./arbitrage-detector.js";
import { BpsFeeModel, KalshiFeeModel } from "./fees.js";

const NOW = 1_000_000;

/** Build a book. `receivedAt` defaults to fresh (== NOW). */
function book(
  venue: Venue,
  marketKey: string,
  outcome: Outcome,
  asks: PriceLevel[],
  opts: { receivedAt?: number; sourceTimestamp?: string | null } = {},
): NormalizedBook {
  return {
    venue,
    marketKey,
    outcome,
    bids: [],
    asks,
    sourceTimestamp: opts.sourceTimestamp ?? null,
    receivedAt: opts.receivedAt ?? NOW,
  };
}

const lvl = (price: string, size: string): PriceLevel => ({ price, size });

function detector(
  overrides: Partial<ArbitrageDetectorConfig> = {},
): ArbitrageDetector {
  return new ArbitrageDetector({
    minNetEdge: "0.01",
    freshnessMaxAgeMs: 5_000,
    ...overrides,
  });
}

function input(
  books: PairBooks,
  overrides: Partial<DetectionInput> = {},
): DetectionInput {
  return {
    strategyId: "strat-1",
    marketPairId: "pair-1",
    orientation: "aligned",
    books,
    now: NOW,
    ...overrides,
  };
}

describe("ArbitrageDetector — aligned orientation", () => {
  it("detects an arb: buy Polymarket-YES + Kalshi-NO when asks sum < 1", () => {
    const res = detector().detect(
      input({
        polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.40", "100")]),
        kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.55", "100")]),
      }),
    );

    expect(res.kind).toBe("arb_edge");
    expect(res.reason).toBeUndefined();
    expect(res.grossEdge).toBe("0.05");
    expect(res.netEdge).toBe("0.05");
    expect(res.maxSize).toBe("100");
    expect(res.strategyId).toBe("strat-1");
    expect(res.marketPairId).toBe("pair-1");
    expect(res.at).toBe(NOW);
    expect(res.legs).toEqual([
      {
        venue: "polymarket",
        marketKey: "pm-yes",
        outcome: "YES",
        side: "buy",
        price: "0.4",
        size: "100",
      },
      {
        venue: "kalshi",
        marketKey: "TICK",
        outcome: "NO",
        side: "buy",
        price: "0.55",
        size: "100",
      },
    ]);
  });

  it("picks the richer direction (Polymarket-NO + Kalshi-YES here)", () => {
    const res = detector().detect(
      input({
        // Direction 1 net edge 0.05
        polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.40", "100")]),
        kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.55", "100")]),
        // Direction 2 net edge 0.10 — should win
        polymarketNo: book("polymarket", "pm-no", "NO", [lvl("0.30", "50")]),
        kalshiYes: book("kalshi", "TICK", "YES", [lvl("0.60", "70")]),
      }),
    );

    expect(res.kind).toBe("arb_edge");
    expect(res.grossEdge).toBe("0.1");
    expect(res.netEdge).toBe("0.1");
    expect(res.maxSize).toBe("50");
    expect(res.legs.map((l) => l.outcome)).toEqual(["NO", "YES"]);
    expect(res.legs[0]).toMatchObject({ marketKey: "pm-no", price: "0.3", size: "50" });
    expect(res.legs[1]).toMatchObject({ marketKey: "TICK", price: "0.6", size: "50" });
  });
});

describe("ArbitrageDetector — inverted orientation", () => {
  it("compares Polymarket-YES against Kalshi-YES", () => {
    const res = detector().detect(
      input(
        {
          polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.40", "100")]),
          kalshiYes: book("kalshi", "TICK", "YES", [lvl("0.55", "100")]),
        },
        { orientation: "inverted" },
      ),
    );

    expect(res.kind).toBe("arb_edge");
    expect(res.netEdge).toBe("0.05");
    expect(res.legs[1]).toMatchObject({ venue: "kalshi", outcome: "YES" });
  });

  it("direction 2 under inverted pairs Polymarket-NO with Kalshi-NO", () => {
    const res = detector().detect(
      input(
        {
          polymarketNo: book("polymarket", "pm-no", "NO", [lvl("0.30", "40")]),
          kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.60", "40")]),
        },
        { orientation: "inverted" },
      ),
    );

    expect(res.kind).toBe("arb_edge");
    expect(res.netEdge).toBe("0.1");
    expect(res.legs.map((l) => `${l.venue}:${l.outcome}`)).toEqual([
      "polymarket:NO",
      "kalshi:NO",
    ]);
  });
});

describe("ArbitrageDetector — depth-based sizing (walk the book)", () => {
  it("accumulates size across levels while marginal net edge clears the min", () => {
    const res = detector().detect(
      input({
        polymarketYes: book("polymarket", "pm-yes", "YES", [
          lvl("0.40", "30"),
          lvl("0.42", "100"),
        ]),
        kalshiNo: book("kalshi", "TICK", "NO", [
          lvl("0.55", "50"),
          lvl("0.56", "100"),
        ]),
      }),
    );

    // Walk: 30 @ (0.40,0.55) + 20 @ (0.42,0.55) + 80 @ (0.42,0.56) = 130.
    expect(res.kind).toBe("arb_edge");
    expect(res.grossEdge).toBe("0.05"); // top-of-book, unchanged by depth
    expect(res.maxSize).toBe("130");
    // Marketable-limit prices are the worst level crossed on each leg.
    expect(res.legs[0]).toMatchObject({ price: "0.42", size: "130" });
    expect(res.legs[1]).toMatchObject({ price: "0.56", size: "130" });
  });

  it("stops walking when the marginal net edge falls below the min", () => {
    const res = detector({ minNetEdge: "0.03" }).detect(
      input({
        polymarketYes: book("polymarket", "pm-yes", "YES", [
          lvl("0.40", "30"),
          lvl("0.45", "100"),
        ]),
        kalshiNo: book("kalshi", "TICK", "NO", [
          lvl("0.55", "30"),
          lvl("0.55", "100"),
        ]),
      }),
    );

    // Second level (0.45,0.55) nets 0.0 < 0.03 → excluded. Only 30 qualifies.
    expect(res.kind).toBe("arb_edge");
    expect(res.maxSize).toBe("30");
    expect(res.legs[0]).toMatchObject({ price: "0.4", size: "30" });
  });

  it("is bounded by the thinner leg's depth", () => {
    const res = detector().detect(
      input({
        polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.40", "10")]),
        kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.55", "1000")]),
      }),
    );

    expect(res.kind).toBe("arb_edge");
    expect(res.maxSize).toBe("10");
  });
});

describe("ArbitrageDetector — fees", () => {
  it("subtracts per-share fees from the net edge but not the gross", () => {
    const res = detector({
      polymarketFee: new BpsFeeModel(200), // 2% notional
      kalshiFee: new KalshiFeeModel(0.07),
    }).detect(
      input({
        polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.40", "100")]),
        kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.55", "100")]),
      }),
    );

    // pm fee 0.40*0.02 = 0.008; kalshi fee 0.07*0.55*0.45 = 0.017325.
    expect(res.kind).toBe("arb_edge");
    expect(res.grossEdge).toBe("0.05");
    expect(res.netEdge).toBe("0.024675");
  });

  it("reports below_min_edge when fees push net under the threshold", () => {
    const res = detector({
      minNetEdge: "0.03",
      polymarketFee: new BpsFeeModel(200),
      kalshiFee: new KalshiFeeModel(0.07),
    }).detect(
      input({
        polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.40", "100")]),
        kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.55", "100")]),
      }),
    );

    expect(res.kind).toBe("no_edge");
    expect(res.reason).toBe("below_min_edge");
    expect(res.grossEdge).toBe("0.05");
    expect(res.netEdge).toBe("0.024675");
    expect(res.legs).toEqual([]);
    expect(res.maxSize).toBe("0");
  });
});

describe("ArbitrageDetector — no-edge reasons", () => {
  it("below_min_edge: positive net but under the min, reports the best direction", () => {
    const res = detector().detect(
      input({
        // Direction 1 net 0.005
        polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.50", "100")]),
        kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.495", "100")]),
        // Direction 2 net 0.008 — richer, still below 0.01
        polymarketNo: book("polymarket", "pm-no", "NO", [lvl("0.48", "100")]),
        kalshiYes: book("kalshi", "TICK", "YES", [lvl("0.512", "100")]),
      }),
    );

    expect(res.kind).toBe("no_edge");
    expect(res.reason).toBe("below_min_edge");
    expect(res.grossEdge).toBe("0.008");
    expect(res.netEdge).toBe("0.008");
    expect(res.legs).toEqual([]);
    expect(res.maxSize).toBe("0");
  });

  it("unprofitable: asks sum above 1 gives a negative edge", () => {
    const res = detector().detect(
      input({
        polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.60", "100")]),
        kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.55", "100")]),
      }),
    );

    expect(res.kind).toBe("no_edge");
    expect(res.reason).toBe("unprofitable");
    expect(res.grossEdge).toBe("-0.15");
    expect(res.netEdge).toBe("-0.15");
    expect(res.legs).toEqual([]);
  });

  it("no_book: both legs missing", () => {
    const res = detector().detect(input({}));

    expect(res.kind).toBe("no_edge");
    expect(res.reason).toBe("no_book");
    expect(res.grossEdge).toBe("0");
    expect(res.netEdge).toBe("0");
    expect(res.maxSize).toBe("0");
    expect(res.bookSourceTimestamps).toEqual({ polymarket: null, kalshi: null });
  });

  it("no_book: a book present but with no asks is unusable", () => {
    const res = detector().detect(
      input({
        polymarketYes: book("polymarket", "pm-yes", "YES", []),
        kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.55", "100")]),
      }),
    );

    expect(res.kind).toBe("no_edge");
    expect(res.reason).toBe("no_book");
  });

  it("no_book: only one leg of a direction present", () => {
    const res = detector().detect(
      input({
        polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.40", "100")]),
        // kalshiNo absent → direction 1 incomplete; no direction 2 books either
      }),
    );

    expect(res.kind).toBe("no_edge");
    expect(res.reason).toBe("no_book");
  });
});

describe("ArbitrageDetector — direction toggles", () => {
  // Both directions have edge; Direction 2 (PM-NO) is richer and normally wins.
  const bothDirections: PairBooks = {
    polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.40", "100")]),
    kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.55", "100")]),
    polymarketNo: book("polymarket", "pm-no", "NO", [lvl("0.30", "50")]),
    kalshiYes: book("kalshi", "TICK", "YES", [lvl("0.60", "70")]),
  };

  it("evaluates both directions when directions is absent (default)", () => {
    const res = detector().detect(input(bothDirections));
    expect(res.kind).toBe("arb_edge");
    // Richer Direction 2 wins.
    expect(res.legs.map((l) => l.outcome)).toEqual(["NO", "YES"]);
  });

  it("skips Direction 2 when polymarketNo is disabled, falling back to Direction 1", () => {
    const res = detector({
      directions: { polymarketNo: false },
    }).detect(input(bothDirections));
    expect(res.kind).toBe("arb_edge");
    expect(res.legs.map((l) => l.outcome)).toEqual(["YES", "NO"]);
    expect(res.legs[0]).toMatchObject({ marketKey: "pm-yes" });
  });

  it("skips Direction 1 when polymarketYes is disabled", () => {
    const res = detector({
      directions: { polymarketYes: false },
    }).detect(input(bothDirections));
    expect(res.kind).toBe("arb_edge");
    expect(res.legs.map((l) => l.outcome)).toEqual(["NO", "YES"]);
  });

  it("an explicit true toggle is equivalent to enabled", () => {
    const res = detector({
      directions: { polymarketYes: true, polymarketNo: false },
    }).detect(input(bothDirections));
    expect(res.legs.map((l) => l.outcome)).toEqual(["YES", "NO"]);
  });

  it("reports no_book when the only edge is on a disabled direction", () => {
    const res = detector({
      directions: { polymarketNo: false },
    }).detect(
      input({
        // Only Direction 2 books present — but it's disabled.
        polymarketNo: book("polymarket", "pm-no", "NO", [lvl("0.30", "50")]),
        kalshiYes: book("kalshi", "TICK", "YES", [lvl("0.60", "70")]),
      }),
    );
    expect(res.kind).toBe("no_edge");
    expect(res.reason).toBe("no_book");
  });
});

describe("ArbitrageDetector — freshness guard", () => {
  it("reports stale when the only viable direction has an aged book", () => {
    const res = detector().detect(
      input({
        polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.40", "100")], {
          receivedAt: NOW - 6_000, // older than freshnessMaxAgeMs (5000)
          sourceTimestamp: "2026-07-07T00:00:00Z",
        }),
        kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.55", "100")], {
          receivedAt: NOW,
          sourceTimestamp: "2026-07-07T00:00:01Z",
        }),
      }),
    );

    expect(res.kind).toBe("no_edge");
    expect(res.reason).toBe("stale");
    // Edges still surfaced for observability, but nothing actionable.
    expect(res.grossEdge).toBe("0.05");
    expect(res.legs).toEqual([]);
    expect(res.maxSize).toBe("0");
    expect(res.bookSourceTimestamps).toEqual({
      polymarket: "2026-07-07T00:00:00Z",
      kalshi: "2026-07-07T00:00:01Z",
    });
  });

  it("prefers a fresh direction over a richer stale one", () => {
    const res = detector().detect(
      input({
        // Direction 1: richer (net 0.10) but stale
        polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.35", "100")], {
          receivedAt: NOW - 6_000,
        }),
        kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.55", "100")], {
          receivedAt: NOW - 6_000,
        }),
        // Direction 2: leaner (net 0.05) but fresh → should be chosen
        polymarketNo: book("polymarket", "pm-no", "NO", [lvl("0.45", "100")]),
        kalshiYes: book("kalshi", "TICK", "YES", [lvl("0.50", "100")]),
      }),
    );

    expect(res.kind).toBe("arb_edge");
    expect(res.netEdge).toBe("0.05");
    expect(res.legs[0]).toMatchObject({ marketKey: "pm-no", outcome: "NO" });
  });

  it("treats a book exactly at the age bound as fresh", () => {
    const res = detector().detect(
      input({
        polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.40", "100")], {
          receivedAt: NOW - 5_000, // age == bound, not strictly greater
        }),
        kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.55", "100")]),
      }),
    );

    expect(res.kind).toBe("arb_edge");
  });
});

describe("ArbitrageDetector — passthrough fields", () => {
  it("carries the chosen direction's source timestamps", () => {
    const res = detector().detect(
      input({
        polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.40", "100")], {
          sourceTimestamp: "2026-07-07T12:00:00Z",
        }),
        kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.55", "100")], {
          sourceTimestamp: "2026-07-07T12:00:05Z",
        }),
      }),
    );

    expect(res.bookSourceTimestamps).toEqual({
      polymarket: "2026-07-07T12:00:00Z",
      kalshi: "2026-07-07T12:00:05Z",
    });
  });

  it("stamps `at` from the input clock, doing zero I/O", () => {
    const res = detector().detect(
      input(
        {
          polymarketYes: book("polymarket", "pm-yes", "YES", [lvl("0.40", "100")]),
          kalshiNo: book("kalshi", "TICK", "NO", [lvl("0.55", "100")]),
        },
        { now: 42 },
      ),
    );
    expect(res.at).toBe(42);
  });
});
