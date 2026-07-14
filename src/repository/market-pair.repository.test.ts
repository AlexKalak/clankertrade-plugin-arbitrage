import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, seedMarketPair, type TestDb } from "../testing/test-db.js";

describe("MarketPairRepository", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.cleanup();
  });

  it("creates and reads back a market pair", async () => {
    const created = await db.repositories.marketPairs.create({
      label: "Will it rain?",
      polymarketConditionId: "0xcond",
      polymarketYesTokenId: "yes-1",
      polymarketNoTokenId: "no-1",
      kalshiMarketTicker: "RAIN-24",
      orientation: "inverted",
    });

    expect(created.id).toBeTruthy();
    expect(created.createdAt).toBeInstanceOf(Date);

    const found = await db.repositories.marketPairs.findById(created.id);
    expect(found).not.toBeNull();
    expect(found?.orientation).toBe("inverted");
    expect(found?.kalshiMarketTicker).toBe("RAIN-24");
  });

  it("finds by the (conditionId, ticker) natural key", async () => {
    const pair = await seedMarketPair(db.repositories, {
      polymarketConditionId: "0xdedupe",
      kalshiMarketTicker: "DEDUPE-1",
    });
    const found = await db.repositories.marketPairs.findByKeys(
      "0xdedupe",
      "DEDUPE-1",
    );
    expect(found?.id).toBe(pair.id);
  });

  it("enforces the unique (conditionId, ticker) constraint", async () => {
    await seedMarketPair(db.repositories, {
      polymarketConditionId: "0xsame",
      kalshiMarketTicker: "SAME-1",
    });
    await expect(
      seedMarketPair(db.repositories, {
        polymarketConditionId: "0xsame",
        kalshiMarketTicker: "SAME-1",
      }),
    ).rejects.toThrow();
  });

  it("updates label and orientation only", async () => {
    const pair = await seedMarketPair(db.repositories, {
      orientation: "aligned",
    });
    const updated = await db.repositories.marketPairs.update(pair.id, {
      label: "renamed",
      orientation: "inverted",
    });
    expect(updated?.label).toBe("renamed");
    expect(updated?.orientation).toBe("inverted");
  });

  it("returns null updating a missing pair", async () => {
    const updated = await db.repositories.marketPairs.update(
      "00000000-0000-0000-0000-000000000000",
      { label: "x" },
    );
    expect(updated).toBeNull();
  });

  it("deletes a pair and reports whether a row was removed", async () => {
    const pair = await seedMarketPair(db.repositories);
    expect(await db.repositories.marketPairs.delete(pair.id)).toBe(true);
    expect(await db.repositories.marketPairs.findById(pair.id)).toBeNull();
    expect(await db.repositories.marketPairs.delete(pair.id)).toBe(false);
  });
});
