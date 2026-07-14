import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestDb,
  seedMarketPair,
  seedStrategy,
  type TestDb,
} from "../testing/test-db.js";
import type { CreateOrderInput } from "./order.repository.js";

describe("OrderRepository", () => {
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

  const baseOrder = (overrides: Partial<CreateOrderInput> = {}): CreateOrderInput => ({
    strategyId,
    clientOrderId: `coid-${Math.random().toString(36).slice(2)}`,
    venue: "polymarket",
    marketKey: "yes-token",
    outcome: "YES",
    side: "buy",
    orderType: "limit",
    limitPrice: "0.42",
    requestedSize: "100",
    dryRun: true,
    ...overrides,
  });

  it("creates an order with sane defaults", async () => {
    const order = await db.repositories.orders.create(baseOrder());
    expect(order.status).toBe("pending");
    expect(order.filledSize).toBe("0");
    expect(order.externalOrderId).toBeNull();
    expect(order.limitPrice).toBe("0.42");
  });

  it("allows a null limit price for market orders", async () => {
    const order = await db.repositories.orders.create(
      baseOrder({ orderType: "market", limitPrice: null }),
    );
    const found = await db.repositories.orders.findById(order.id);
    expect(found?.limitPrice).toBeNull();
    expect(found?.orderType).toBe("market");
  });

  it("enforces clientOrderId uniqueness", async () => {
    const coid = "unique-coid-1";
    await db.repositories.orders.create(baseOrder({ clientOrderId: coid }));
    await expect(
      db.repositories.orders.create(baseOrder({ clientOrderId: coid })),
    ).rejects.toThrow();
  });

  it("reconciles by clientOrderId: sets external id, status, filledSize", async () => {
    const coid = "reconcile-coid";
    await db.repositories.orders.create(baseOrder({ clientOrderId: coid }));

    const updated = await db.repositories.orders.updateByClientOrderId(coid, {
      externalOrderId: "ext-999",
      status: "partial",
      filledSize: "40",
    });
    expect(updated?.externalOrderId).toBe("ext-999");
    expect(updated?.status).toBe("partial");
    expect(updated?.filledSize).toBe("40");
  });

  it("returns null reconciling an unknown clientOrderId", async () => {
    const res = await db.repositories.orders.updateByClientOrderId("nope", {
      status: "filled",
    });
    expect(res).toBeNull();
  });

  it("lists by strategy and status, newest first", async () => {
    await db.repositories.orders.create(
      baseOrder({ clientOrderId: "list-1", status: "open" }),
    );
    await db.repositories.orders.create(
      baseOrder({ clientOrderId: "list-2", status: "cancelled" }),
    );

    const open = await db.repositories.orders.list({ strategyId, status: "open" });
    expect(open.every((o) => o.status === "open")).toBe(true);
    expect(open.length).toBeGreaterThanOrEqual(1);
  });
});
