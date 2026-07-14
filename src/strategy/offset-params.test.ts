import { describe, expect, it } from "vitest";
import { strategyParamsSchema } from "./params.js";
import { offsetBettingParamsSchema } from "./offset-params.js";

describe("offsetBettingParamsSchema", () => {
  it("accepts a minimal valid config", () => {
    const parsed = offsetBettingParamsSchema.parse({
      observingVenue: "kalshi",
      observingMarketSide: "YES",
      minEdge: "0.05",
    });
    expect(parsed.observingVenue).toBe("kalshi");
    expect(parsed.observingMarketSide).toBe("YES");
    expect(parsed.minEdge).toBe("0.05");
  });

  it("is selected by strategyParamsSchema for offset_betting", () => {
    expect(strategyParamsSchema("offset_betting")).toBe(offsetBettingParamsSchema);
  });

  it("requires observingVenue and observingMarketSide", () => {
    expect(offsetBettingParamsSchema.safeParse({ minEdge: "0.05" }).success).toBe(false);
    expect(
      offsetBettingParamsSchema.safeParse({
        observingVenue: "binance",
        observingMarketSide: "YES",
        minEdge: "0.05",
      }).success,
    ).toBe(false);
  });

  it("rejects a non-decimal or negative minEdge", () => {
    expect(
      offsetBettingParamsSchema.safeParse({
        observingVenue: "kalshi",
        observingMarketSide: "YES",
        minEdge: "abc",
      }).success,
    ).toBe(false);
    expect(
      offsetBettingParamsSchema.safeParse({
        observingVenue: "kalshi",
        observingMarketSide: "YES",
        minEdge: "-0.05",
      }).success,
    ).toBe(false);
  });

  it("accepts an optional freshnessMaxAgeMs and nakedLegPolicy", () => {
    const parsed = offsetBettingParamsSchema.parse({
      observingVenue: "polymarket",
      observingMarketSide: "NO",
      minEdge: "0.02",
      freshnessMaxAgeMs: 2000,
      nakedLegPolicy: "halt",
    });
    expect(parsed.freshnessMaxAgeMs).toBe(2000);
    expect(parsed.nakedLegPolicy).toBe("halt");
  });
});
