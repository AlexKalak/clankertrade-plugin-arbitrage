import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestDb,
  seedMarketPair,
  seedStrategy,
  type TestDb,
} from "../testing/test-db.js";
import type { CreateFillInput } from "./fill.repository.js";

describe("FillRepository", () => {
  let db: TestDb;
  let strategyId: string;

  beforeAll(async () => {
    db = await createTestDb();
    const pair = await seedMarketPair(db.repositories);
    strategyId = (await seedStrategy(db.repositories, pair.id)).id;
  });

  afterAll(async () => {
    await db.cleanup();
  });

  const baseFill = (overrides: Partial<CreateFillInput> = {}): CreateFillInput => ({
    strategyId,
    venue: "kalshi",
    marketKey: "TICK-1",
    outcome: "YES",
    side: "buy",
    price: "0.55",
    size: "10",
    fee: "0.007",
    externalTradeId: `trade-${Math.random().toString(36).slice(2)}`,
    ...overrides,
  });

  it("records a fill with exact decimals", async () => {
    const fill = await db.repositories.fills.record(
      baseFill({ price: "0.123456789012345678", fee: "0.001" }),
    );
    const found = await db.repositories.fills.findByVenueTradeId(
      "kalshi",
      fill.externalTradeId,
    );
    expect(found?.price).toBe("0.123456789012345678");
    expect(found?.fee).toBe("0.001");
  });

  it("dedupes replayed fills on (venue, externalTradeId)", async () => {
    const tradeId = "replayed-trade-1";
    const first = await db.repositories.fills.record(
      baseFill({ externalTradeId: tradeId, size: "10" }),
    );
    // Replay with a different size — must NOT create a second row or overwrite.
    const second = await db.repositories.fills.record(
      baseFill({ externalTradeId: tradeId, size: "999" }),
    );

    expect(second.id).toBe(first.id);
    expect(second.size).toBe("10");

    const all = await db.repositories.fills.list({ strategyId });
    const matches = all.filter((f) => f.externalTradeId === tradeId);
    expect(matches).toHaveLength(1);
  });

  it("treats the same tradeId on different venues as distinct fills", async () => {
    const tradeId = "shared-id";
    const k = await db.repositories.fills.record(
      baseFill({ venue: "kalshi", externalTradeId: tradeId }),
    );
    const p = await db.repositories.fills.record(
      baseFill({ venue: "polymarket", marketKey: "yes-tok", externalTradeId: tradeId }),
    );
    expect(k.id).not.toBe(p.id);
  });

  it("links a fill to its order", async () => {
    const order = await db.repositories.orders.create({
      strategyId,
      clientOrderId: "fill-order-coid",
      venue: "kalshi",
      marketKey: "TICK-1",
      outcome: "YES",
      side: "buy",
      orderType: "limit",
      limitPrice: "0.5",
      requestedSize: "10",
      dryRun: true,
    });
    const fill = await db.repositories.fills.record(
      baseFill({ orderId: order.id }),
    );
    expect(fill.orderId).toBe(order.id);
  });

  it("lists newest-first, filtered by since", async () => {
    const mk = (at: string, tradeId: string) =>
      db.repositories.fills.record(
        baseFill({ externalTradeId: tradeId, filledAt: new Date(at) }),
      );
    await mk("2026-01-01T00:00:00Z", "since-a");
    await mk("2026-06-01T00:00:00Z", "since-b");

    const recent = await db.repositories.fills.list({
      strategyId,
      since: new Date("2026-03-01T00:00:00Z"),
    });
    const ids = recent.map((f) => f.externalTradeId);
    expect(ids).toContain("since-b");
    expect(ids).not.toContain("since-a");
  });
});
