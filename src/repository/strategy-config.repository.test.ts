import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestDb,
  seedMarketPair,
  seedStrategy,
  type TestDb,
} from "../testing/test-db.js";

describe("StrategyConfigRepository", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.cleanup();
  });

  it("creates with defaults and preserves decimal caps as exact strings", async () => {
    const pair = await seedMarketPair(db.repositories);
    const strat = await db.repositories.strategyConfigs.create({
      marketPairId: pair.id,
      type: "arbitrage",
      maxPositionSize: "123.456789012345678",
      maxNotional: "1000000.5",
      params: { minNetEdge: "0.02" },
    });

    // Defaults.
    expect(strat.enabled).toBe(false);
    expect(strat.dryRun).toBe(true);

    const found = await db.repositories.strategyConfigs.findById(strat.id);
    // Decimal-safe: byte-exact round-trip, no float, no scale padding.
    expect(found?.maxPositionSize).toBe("123.456789012345678");
    expect(found?.maxNotional).toBe("1000000.5");
    expect(found?.params).toEqual({ minNetEdge: "0.02" });
    // minPositionSize defaults to "0" (no floor) when omitted.
    expect(found?.minPositionSize).toBe("0");
  });

  it("round-trips minPositionSize as an exact decimal string", async () => {
    const pair = await seedMarketPair(db.repositories);
    const strat = await db.repositories.strategyConfigs.create({
      marketPairId: pair.id,
      type: "arbitrage",
      minPositionSize: "0.500000000000000001",
      maxPositionSize: "100",
      maxNotional: "1000",
    });
    const found = await db.repositories.strategyConfigs.findById(strat.id);
    expect(found?.minPositionSize).toBe("0.500000000000000001");

    const updated = await db.repositories.strategyConfigs.update(strat.id, {
      minPositionSize: "25",
    });
    expect(updated?.minPositionSize).toBe("25");
  });

  it("toggles enabled and filters enabled strategies", async () => {
    const pair = await seedMarketPair(db.repositories);
    const a = await seedStrategy(db.repositories, pair.id);
    const b = await seedStrategy(db.repositories, pair.id);

    await db.repositories.strategyConfigs.setEnabled(a.id, true);

    const enabled = await db.repositories.strategyConfigs.findEnabled();
    const enabledIds = enabled.map((s) => s.id);
    expect(enabledIds).toContain(a.id);
    expect(enabledIds).not.toContain(b.id);
  });

  it("lists strategies by market pair", async () => {
    const pair = await seedMarketPair(db.repositories);
    const other = await seedMarketPair(db.repositories);
    await seedStrategy(db.repositories, pair.id);
    await seedStrategy(db.repositories, pair.id);
    await seedStrategy(db.repositories, other.id);

    const forPair = await db.repositories.strategyConfigs.findByMarketPairId(
      pair.id,
    );
    expect(forPair).toHaveLength(2);
    expect(forPair.every((s) => s.marketPairId === pair.id)).toBe(true);
  });

  it("updates caps and dryRun", async () => {
    const pair = await seedMarketPair(db.repositories);
    const strat = await seedStrategy(db.repositories, pair.id);
    const updated = await db.repositories.strategyConfigs.update(strat.id, {
      maxNotional: "42",
      dryRun: false,
    });
    expect(updated?.maxNotional).toBe("42");
    expect(updated?.dryRun).toBe(false);
  });

  it("cascades delete from its market pair", async () => {
    const pair = await seedMarketPair(db.repositories);
    const strat = await seedStrategy(db.repositories, pair.id);

    await db.repositories.marketPairs.delete(pair.id);

    expect(await db.repositories.strategyConfigs.findById(strat.id)).toBeNull();
  });
});
