import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestDb,
  seedMarketPair,
  seedStrategy,
  type TestDb,
} from "../testing/test-db.js";

describe("DetectionRepository", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.cleanup();
  });

  it("persists a detection with exact decimals, legs, and freshness", async () => {
    const pair = await seedMarketPair(db.repositories);
    const strat = await seedStrategy(db.repositories, pair.id);
    const pmTs = new Date("2026-07-01T00:00:00.000Z");

    const created = await db.repositories.detections.create({
      strategyId: strat.id,
      marketPairId: pair.id,
      kind: "arb_edge",
      grossEdge: "0.031",
      netEdge: "0.021",
      maxSize: "250",
      legs: [{ venue: "polymarket", outcome: "YES", side: "buy" }],
      polymarketSourceTs: pmTs,
      kalshiSourceTs: null,
    });

    const [row] = await db.repositories.detections.list({
      strategyId: strat.id,
    });
    expect(row?.id).toBe(created.id);
    expect(row?.grossEdge).toBe("0.031");
    expect(row?.netEdge).toBe("0.021");
    expect(row?.marketPairId).toBe(pair.id);
    expect(row?.legs).toEqual([
      { venue: "polymarket", outcome: "YES", side: "buy" },
    ]);
    expect(row?.polymarketSourceTs?.toISOString()).toBe(pmTs.toISOString());
    expect(row?.kalshiSourceTs).toBeNull();
  });

  it("defaults detectedAt to now when omitted", async () => {
    const pair = await seedMarketPair(db.repositories);
    const strat = await seedStrategy(db.repositories, pair.id);
    const before = Date.now();
    const d = await db.repositories.detections.create({
      strategyId: strat.id,
      marketPairId: pair.id,
      kind: "no_edge",
      grossEdge: "0",
      netEdge: "0",
      maxSize: "0",
      legs: [],
    });
    expect(d.detectedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it("lists newest-first, filtered by strategy and since, honoring limit", async () => {
    const pair = await seedMarketPair(db.repositories);
    const stratA = (await seedStrategy(db.repositories, pair.id)).id;
    const stratB = (await seedStrategy(db.repositories, pair.id)).id;

    const t = (iso: string) => new Date(iso);
    const mk = (strategyId: string, at: string) =>
      db.repositories.detections.create({
        strategyId,
        marketPairId: pair.id,
        kind: "arb_edge",
        grossEdge: "0.01",
        netEdge: "0.01",
        maxSize: "1",
        legs: [],
        detectedAt: t(at),
      });

    await mk(stratA, "2026-01-01T00:00:00Z");
    await mk(stratA, "2026-02-01T00:00:00Z");
    await mk(stratA, "2026-03-01T00:00:00Z");
    await mk(stratB, "2026-03-15T00:00:00Z");

    const recent = await db.repositories.detections.list({
      strategyId: stratA,
      since: t("2026-01-15T00:00:00Z"),
    });
    expect(recent.map((d) => d.detectedAt.toISOString())).toEqual([
      "2026-03-01T00:00:00.000Z",
      "2026-02-01T00:00:00.000Z",
    ]);

    const limited = await db.repositories.detections.list({
      strategyId: stratA,
      limit: 1,
    });
    expect(limited).toHaveLength(1);
    expect(limited[0]?.detectedAt.toISOString()).toBe(
      "2026-03-01T00:00:00.000Z",
    );
  });
});
