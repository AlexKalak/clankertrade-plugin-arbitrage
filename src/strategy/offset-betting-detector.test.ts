import { describe, expect, it } from "vitest";
import type { NormalizedBook, PriceLevel } from "../domain/normalized-book.js";
import type { Orientation, Outcome, Venue } from "../domain/types.js";
import type { MarketPair, StrategyConfig } from "../repository/index.js";
import {
  OffsetBettingDetector,
  buildOffsetBettingDetector,
  observedMarketRef,
  type OffsetBettingDetectorConfig,
} from "./offset-betting-detector.js";

const NOW = 1_000_000;

function observedBook(bids: PriceLevel[], receivedAt = NOW): NormalizedBook {
  return {
    venue: "kalshi",
    marketKey: "K-TICK",
    outcome: "YES",
    bids,
    asks: [],
    sourceTimestamp: null,
    receivedAt,
  };
}

function detector(
  overrides: Partial<OffsetBettingDetectorConfig> = {},
): OffsetBettingDetector {
  return new OffsetBettingDetector({
    minEdge: "0.05",
    freshnessMaxAgeMs: 5_000,
    minPositionSize: "0",
    maxPositionSize: "0",
    maxNotional: "0",
    making: { venue: "polymarket", marketKey: "pm-cond", outcome: "YES" },
    hedge: { venue: "kalshi", marketKey: "K-TICK", outcome: "NO", side: "buy" },
    ...overrides,
  });
}

function detect(d: OffsetBettingDetector, book: NormalizedBook | undefined) {
  return d.detect({
    strategyId: "s1",
    marketPairId: "pair-1",
    observed: book,
    now: NOW,
  });
}

describe("OffsetBettingDetector", () => {
  it("quotes the maker leg at observed bid minus minEdge", () => {
    // Best bid 0.64 → maker price 0.64 - 0.05 = 0.59.
    const q = detect(detector(), observedBook([{ price: "0.64", size: "100" }]));
    expect(q.kind).toBe("quote");
    expect(q.making).toMatchObject({
      venue: "polymarket",
      marketKey: "pm-cond",
      outcome: "YES",
      side: "buy",
      price: "0.59",
      size: "100",
    });
    expect(q.hedge).toEqual({
      venue: "kalshi",
      marketKey: "K-TICK",
      outcome: "NO",
      side: "buy",
    });
    expect(q.observedReferencePrice).toBe("0.64");
  });

  it("walks deeper bids to reach maxPositionSize and offsets from the worst bid", () => {
    // 20 @ 0.48 then 20 @ 0.47; need 40 → worst bid 0.47, maker 0.47 - 0.05 = 0.42.
    const q = detect(
      detector({ minPositionSize: "40", maxPositionSize: "40" }),
      observedBook([
        { price: "0.48", size: "20" },
        { price: "0.47", size: "20" },
      ]),
    );
    expect(q.kind).toBe("quote");
    expect(q.making?.size).toBe("40");
    expect(q.making?.price).toBe("0.42");
    expect(q.observedReferencePrice).toBe("0.47");
  });

  it("caps size at maxPositionSize without walking deeper than needed", () => {
    const q = detect(
      detector({ maxPositionSize: "30" }),
      observedBook([
        { price: "0.60", size: "50" },
        { price: "0.55", size: "50" },
      ]),
    );
    // 30 shares all come from the top level → worst bid stays 0.60.
    expect(q.making?.size).toBe("30");
    expect(q.observedReferencePrice).toBe("0.6");
    expect(q.making?.price).toBe("0.55");
  });

  it("clamps size to maxNotional", () => {
    // maker price 0.60 - 0.05 = 0.55; maxNotional 55 → size 100.
    const q = detect(
      detector({ maxNotional: "55" }),
      observedBook([{ price: "0.60", size: "1000" }]),
    );
    expect(q.making?.price).toBe("0.55");
    expect(q.making?.size).toBe("100");
  });

  it("drops as insufficient_depth when the book can't back minPositionSize", () => {
    const q = detect(
      detector({ minPositionSize: "40" }),
      observedBook([{ price: "0.50", size: "20" }]),
    );
    expect(q.kind).toBe("no_quote");
    expect(q.reason).toBe("insufficient_depth");
  });

  it("stops walking where maker price would go non-positive", () => {
    // minEdge 0.05: the 0.04 level would give a non-positive maker price, so it is
    // excluded and the worst usable bid is 0.06.
    const q = detect(
      detector({ maxPositionSize: "0" }),
      observedBook([
        { price: "0.06", size: "10" },
        { price: "0.04", size: "10" },
      ]),
    );
    expect(q.making?.size).toBe("10");
    expect(q.observedReferencePrice).toBe("0.06");
    expect(q.making?.price).toBe("0.01");
  });

  it("returns price_nonpositive when even the best bid is below minEdge", () => {
    const q = detect(detector(), observedBook([{ price: "0.03", size: "10" }]));
    expect(q.kind).toBe("no_quote");
    expect(q.reason).toBe("price_nonpositive");
  });

  it("returns no_book for a missing or empty book", () => {
    expect(detect(detector(), undefined).reason).toBe("no_book");
    expect(detect(detector(), observedBook([])).reason).toBe("no_book");
  });

  it("returns stale for a book older than the freshness bound", () => {
    const q = detect(
      detector({ freshnessMaxAgeMs: 1_000 }),
      observedBook([{ price: "0.64", size: "100" }], NOW - 2_000),
    );
    expect(q.kind).toBe("no_quote");
    expect(q.reason).toBe("stale");
  });
});

// --- builder: outcome/venue resolution from params + orientation ---------------

function pair(orientation: Orientation): MarketPair {
  return {
    id: "pair-1",
    orientation,
    polymarketConditionId: "pm-cond",
    polymarketYesTokenId: "pm-yes",
    polymarketNoTokenId: "pm-no",
    kalshiMarketTicker: "K-TICK",
  } as MarketPair;
}

function config(observingVenue: Venue, observingMarketSide: Outcome): StrategyConfig {
  return {
    id: "s1",
    marketPairId: "pair-1",
    type: "offset_betting",
    minPositionSize: "0",
    maxPositionSize: "0",
    maxNotional: "0",
    params: { observingVenue, observingMarketSide, minEdge: "0.05" } as Record<string, unknown>,
  } as StrategyConfig;
}

describe("buildOffsetBettingDetector", () => {
  it("aligned: observe kalshi YES → make polymarket YES, hedge kalshi NO", () => {
    const d = buildOffsetBettingDetector(config("kalshi", "YES"), pair("aligned"));
    const q = d.detect({
      strategyId: "s1",
      marketPairId: "pair-1",
      observed: observedBook([{ price: "0.64", size: "10" }]),
      now: NOW,
    });
    expect(q.making).toMatchObject({ venue: "polymarket", outcome: "YES" });
    expect(q.hedge).toMatchObject({ venue: "kalshi", outcome: "NO", marketKey: "K-TICK" });
    expect(observedMarketRef(config("kalshi", "YES"), pair("aligned"))).toEqual({
      venue: "kalshi",
      marketKey: "K-TICK",
      outcome: "YES",
    });
  });

  it("inverted: observe kalshi YES → make polymarket NO (flipped), hedge kalshi NO", () => {
    const d = buildOffsetBettingDetector(config("kalshi", "YES"), pair("inverted"));
    const q = d.detect({
      strategyId: "s1",
      marketPairId: "pair-1",
      observed: observedBook([{ price: "0.64", size: "10" }]),
      now: NOW,
    });
    expect(q.making).toMatchObject({ venue: "polymarket", outcome: "NO" });
    expect(q.hedge).toMatchObject({ venue: "kalshi", outcome: "NO" });
  });

  it("observing polymarket makes on kalshi", () => {
    const q = buildOffsetBettingDetector(
      config("polymarket", "NO"),
      pair("aligned"),
    ).detect({
      strategyId: "s1",
      marketPairId: "pair-1",
      observed: { ...observedBook([{ price: "0.30", size: "10" }]), venue: "polymarket" },
      now: NOW,
    });
    expect(q.making).toMatchObject({ venue: "kalshi", marketKey: "K-TICK", outcome: "NO" });
    expect(q.hedge).toMatchObject({ venue: "polymarket", marketKey: "pm-cond", outcome: "YES" });
  });
});
