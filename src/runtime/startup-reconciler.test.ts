import { describe, expect, it } from "vitest";
import type {
  ListOrdersQuery,
  Order,
  OrderRepository,
  UpdateOrderInput,
} from "../repository/index.js";
import type { KillSwitchService } from "../service/index.js";
import { silentLogger } from "../testing/logger.js";
import { venueServices } from "../venue/index.js";
import type {
  OrderRef,
  PlaceOrderAck,
  PlaceOrderCommand,
  VenueOpenOrder,
  VenueService,
} from "../venue/index.js";
import { StartupReconciler } from "./startup-reconciler.js";

function killSwitch(initial = false): KillSwitchService {
  let tripped = initial;
  return {
    isTripped: () => tripped,
    trip: () => {
      tripped = true;
    },
    reset: () => {
      tripped = false;
    },
    onTrip: () => () => {},
  };
}

/** A minimal order-repo fake backed by an array, supporting the two calls the
 * reconciler makes: `list({status})` and `updateByClientOrderId`. */
function fakeOrders(seed: Partial<Order>[] = []) {
  const rows = seed.map(
    (o, i) =>
      ({
        id: o.id ?? `id-${i}`,
        clientOrderId: o.clientOrderId ?? `c-${i}`,
        externalOrderId: o.externalOrderId ?? null,
        status: o.status ?? "open",
        error: null,
      }) as Order,
  );
  const repo: OrderRepository = {
    create: async () => {
      throw new Error("unused");
    },
    findById: async (id) => rows.find((r) => r.id === id) ?? null,
    findByClientOrderId: async (cid) =>
      rows.find((r) => r.clientOrderId === cid) ?? null,
    update: async () => null,
    updateByClientOrderId: async (cid: string, patch: UpdateOrderInput) => {
      const row = rows.find((r) => r.clientOrderId === cid);
      if (!row) return null;
      if (patch.status !== undefined) row.status = patch.status;
      if (patch.error !== undefined) row.error = patch.error;
      return row;
    },
    list: async (q: ListOrdersQuery = {}) =>
      rows.filter((r) => (q.status ? r.status === q.status : true)),
  };
  return { repo, rows };
}

function fakeVenue(
  venue: "polymarket" | "kalshi",
  open: VenueOpenOrder[],
  opts: { throwOnQuery?: boolean; throwOnCancel?: boolean } = {},
) {
  const cancelled: OrderRef[] = [];
  const svc: VenueService = {
    venue,
    async placeOrder(cmd: PlaceOrderCommand): Promise<PlaceOrderAck> {
      return { clientOrderId: cmd.clientOrderId, externalOrderId: "x", status: "open" };
    },
    async cancelOrder(ref: OrderRef): Promise<void> {
      cancelled.push(ref);
      if (opts.throwOnCancel) throw new Error("cancel failed");
    },
    async openOrders(): Promise<VenueOpenOrder[]> {
      if (opts.throwOnQuery) throw new Error("query failed");
      return open;
    },
    onFill: () => () => {},
    availableBalance: () => null,
    onBalanceChange: () => () => {},
    async start() {},
    async close() {},
    status: () => "paper",
  };
  return { svc, cancelled };
}

function restingOrder(over: Partial<VenueOpenOrder>): VenueOpenOrder {
  return {
    venue: "polymarket",
    externalOrderId: "ext-1",
    clientOrderId: null,
    marketKey: "tok",
    outcome: "YES",
    side: "buy",
    limitPrice: "0.5",
    requestedSize: "10",
    filledSize: "0",
    ...over,
  };
}

describe("StartupReconciler", () => {
  it("is a flat no-op when both venues report no resting orders and no working rows", async () => {
    const pm = fakeVenue("polymarket", []);
    const kalshi = fakeVenue("kalshi", []);
    const orders = fakeOrders();
    const ks = killSwitch();
    const r = new StartupReconciler({
      venues: venueServices(pm.svc, kalshi.svc),
      orders: orders.repo,
      killSwitch: ks,
      logger: silentLogger,
    });

    const summary = await r.reconcile();
    expect(summary).toEqual({
      queried: true,
      restingCancelled: 0,
      cancelFailures: 0,
      orphanedOrders: 0,
      killSwitchTripped: false,
    });
    expect(pm.cancelled).toHaveLength(0);
  });

  it("cancels a resting venue order and reconciles its DB row to cancelled", async () => {
    const resting = restingOrder({ externalOrderId: "ext-9", clientOrderId: "c-0" });
    const pm = fakeVenue("polymarket", [resting]);
    const kalshi = fakeVenue("kalshi", []);
    const orders = fakeOrders([
      { clientOrderId: "c-0", externalOrderId: "ext-9", status: "open" },
    ]);
    const ks = killSwitch();
    const r = new StartupReconciler({
      venues: venueServices(pm.svc, kalshi.svc),
      orders: orders.repo,
      killSwitch: ks,
      logger: silentLogger,
    });

    const summary = await r.reconcile();
    expect(pm.cancelled).toEqual([{ clientOrderId: "c-0", externalOrderId: "ext-9" }]);
    expect(orders.rows[0]!.status).toBe("cancelled");
    expect(summary.restingCancelled).toBe(1);
    expect(summary.orphanedOrders).toBe(0);
    expect(ks.isTripped()).toBe(false);
  });

  it("marks orphaned working rows (no venue twin) as error", async () => {
    const pm = fakeVenue("polymarket", []);
    const kalshi = fakeVenue("kalshi", []);
    const orders = fakeOrders([
      { clientOrderId: "c-a", status: "partial" },
      { clientOrderId: "c-b", status: "pending" },
    ]);
    const ks = killSwitch();
    const r = new StartupReconciler({
      venues: venueServices(pm.svc, kalshi.svc),
      orders: orders.repo,
      killSwitch: ks,
      logger: silentLogger,
    });

    const summary = await r.reconcile();
    expect(summary.orphanedOrders).toBe(2);
    expect(orders.rows.map((o) => o.status)).toEqual(["error", "error"]);
  });

  it("reconciles a working row by external id when the resting order has no client id", async () => {
    const resting = restingOrder({ externalOrderId: "ext-x", clientOrderId: null });
    const pm = fakeVenue("polymarket", [resting]);
    const kalshi = fakeVenue("kalshi", []);
    const orders = fakeOrders([
      { clientOrderId: "c-0", externalOrderId: "ext-x", status: "open" },
    ]);
    const r = new StartupReconciler({
      venues: venueServices(pm.svc, kalshi.svc),
      orders: orders.repo,
      killSwitch: killSwitch(),
      logger: silentLogger,
    });

    const summary = await r.reconcile();
    expect(orders.rows[0]!.status).toBe("cancelled");
    expect(summary.orphanedOrders).toBe(0);
    expect(summary.restingCancelled).toBe(1);
  });

  it("trips the kill switch when a resting order cannot be cancelled", async () => {
    const pm = fakeVenue("polymarket", [restingOrder({})], { throwOnCancel: true });
    const kalshi = fakeVenue("kalshi", []);
    const ks = killSwitch();
    const r = new StartupReconciler({
      venues: venueServices(pm.svc, kalshi.svc),
      orders: fakeOrders().repo,
      killSwitch: ks,
      logger: silentLogger,
    });

    const summary = await r.reconcile();
    expect(summary.cancelFailures).toBe(1);
    expect(summary.killSwitchTripped).toBe(true);
    expect(ks.isTripped()).toBe(true);
  });

  it("trips the kill switch and skips cancellation when a venue query fails", async () => {
    const pm = fakeVenue("polymarket", [], { throwOnQuery: true });
    const kalshi = fakeVenue("kalshi", []);
    const orders = fakeOrders([{ clientOrderId: "c-a", status: "open" }]);
    const ks = killSwitch();
    const r = new StartupReconciler({
      venues: venueServices(pm.svc, kalshi.svc),
      orders: orders.repo,
      killSwitch: ks,
      logger: silentLogger,
    });

    const summary = await r.reconcile();
    expect(summary.queried).toBe(false);
    expect(ks.isTripped()).toBe(true);
    // DB left untouched — we never confirmed venue state.
    expect(orders.rows[0]!.status).toBe("open");
  });
});
