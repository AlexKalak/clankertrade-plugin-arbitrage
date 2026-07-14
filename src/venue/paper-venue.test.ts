import { describe, expect, it } from "vitest";
import { silentLogger } from "../testing/logger.js";
import { PaperVenue } from "./paper-venue.js";
import type { PlaceOrderCommand, VenueFill } from "./types.js";

const cmd: PlaceOrderCommand = {
  clientOrderId: "c1",
  venue: "polymarket",
  marketKey: "pm-yes",
  outcome: "YES",
  side: "buy",
  orderType: "limit",
  timeInForce: "ioc",
  limitPrice: "0.40",
  size: "100",
};

/** Run scheduled fills synchronously so tests stay deterministic. */
function paper() {
  return new PaperVenue("polymarket", silentLogger, {
    now: () => 1_000,
    schedule: (fn) => fn(),
  });
}

describe("PaperVenue", () => {
  it("reports paper status", () => {
    expect(paper().status()).toBe("paper");
  });

  it("acks an order open and never rejects", async () => {
    const ack = await paper().placeOrder(cmd);
    expect(ack.status).toBe("open");
    expect(ack.externalOrderId).toBe("paper-c1");
    expect(ack.clientOrderId).toBe("c1");
  });

  it("synthesizes a full fill at the limit price", async () => {
    const venue = paper();
    const fills: VenueFill[] = [];
    venue.onFill((f) => fills.push(f));
    await venue.placeOrder(cmd);

    expect(fills).toHaveLength(1);
    expect(fills[0]).toMatchObject({
      venue: "polymarket",
      clientOrderId: "c1",
      externalOrderId: "paper-c1",
      marketKey: "pm-yes",
      outcome: "YES",
      side: "buy",
      price: "0.4",
      size: "100",
      fee: "0",
      filledAt: 1_000,
    });
    expect(fills[0]!.externalTradeId).toMatch(/^paper-trade-polymarket-/);
  });

  it("does not fill when autoFill is disabled", async () => {
    const venue = new PaperVenue("kalshi", silentLogger, {
      schedule: (fn) => fn(),
      autoFill: false,
    });
    const fills: VenueFill[] = [];
    venue.onFill((f) => fills.push(f));
    await venue.placeOrder(cmd);
    expect(fills).toHaveLength(0);
  });

  it("stops delivering fills after the listener unsubscribes", async () => {
    const venue = paper();
    const fills: VenueFill[] = [];
    const off = venue.onFill((f) => fills.push(f));
    off();
    await venue.placeOrder(cmd);
    expect(fills).toHaveLength(0);
  });
});
