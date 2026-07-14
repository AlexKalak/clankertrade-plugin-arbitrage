import type { ClobClient, Trade } from "@polymarket/clob-client-v2";
import { Side as ClobSide } from "@polymarket/clob-client-v2";
import { describe, expect, it } from "vitest";
import type { Logger } from "../logger.js";
import { fakeSocketFactory } from "../testing/fake-socket.js";
import { silentLogger } from "../testing/logger.js";
import { PolymarketVenue } from "./polymarket-venue.js";
import type { PlaceOrderCommand, VenueFill } from "./types.js";

const WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/user";
const API_CREDS = { key: "k", secret: "s", passphrase: "p" };

const baseCmd: PlaceOrderCommand = {
  clientOrderId: "c1",
  venue: "polymarket",
  marketKey: "TOKEN",
  outcome: "YES",
  side: "buy",
  orderType: "limit",
  timeInForce: "ioc",
  limitPrice: "0.40",
  size: "100",
};

/** Minimal ClobClient stand-in. `postResp` drives the next postOrder ack;
 * `trades` is what getTrades returns when the venue seeds. */
function fakeClient() {
  const state = {
    trades: [] as Trade[],
    postResp: { success: true, orderID: "OID", status: "matched" } as Record<
      string,
      unknown
    >,
  };
  const client = {
    async createOrder() {
      return { signed: true };
    },
    async postOrder() {
      return state.postResp;
    },
    async cancelOrder() {},
    async getTrades() {
      return state.trades;
    },
  } as unknown as ClobClient;
  return { client, state };
}

/** Build a user-channel trade event (REST `Trade` fields + `event_type`). */
function makeTradeEvent(over: Partial<Trade> = {}): Record<string, unknown> {
  return {
    event_type: "trade",
    id: "t1",
    taker_order_id: "OID",
    market: "MKT",
    asset_id: "TOKEN",
    side: "BUY",
    size: "100",
    fee_rate_bps: "0",
    price: "0.40",
    status: "CONFIRMED",
    match_time: "0",
    last_update: "0",
    outcome: "Yes",
    bucket_index: 0,
    owner: "us",
    maker_address: "us",
    maker_orders: [],
    transaction_hash: "0x",
    trader_side: "TAKER",
    ...over,
  };
}

/** Boot the venue with an injected fake socket; returns handles to drive it. */
async function startVenue(
  client: ClobClient,
  logger: Logger = silentLogger,
): Promise<{
  venue: PolymarketVenue;
  fills: VenueFill[];
  deliver: (ev: unknown) => void;
  socket: () => import("../testing/fake-socket.js").FakeSocket;
}> {
  const { factory, last } = fakeSocketFactory();
  const venue = new PolymarketVenue(client, logger, {
    now: () => 1_000,
    wsUrl: WS_URL,
    apiCreds: API_CREDS,
    socketFactory: factory,
  });
  const fills: VenueFill[] = [];
  venue.onFill((f) => fills.push(f));
  await venue.start();
  return {
    venue,
    fills,
    deliver: (ev) => last().fireMessage(JSON.stringify(ev)),
    socket: last,
  };
}

const flush = () => new Promise((r) => setImmediate(r));

/** Logger that captures warn() calls. */
function capturingLogger(): { logger: Logger; warns: string[] } {
  const warns: string[] = [];
  const logger = {
    ...silentLogger,
    warn: (_obj: unknown, msg?: string) => {
      warns.push(msg ?? "");
    },
  } as unknown as Logger;
  return { logger, warns };
}

describe("PolymarketVenue fill reconciliation (WS user channel)", () => {
  it("stamps our clientOrderId onto a taker fill for the order we placed", async () => {
    const { client, state } = fakeClient();
    state.postResp = { success: true, orderID: "OID-1", status: "matched" };
    const { venue, fills, deliver } = await startVenue(client);

    const ack = await venue.placeOrder({ ...baseCmd, clientOrderId: "c1" });
    expect(ack.externalOrderId).toBe("OID-1");

    // The account's trade for that order arrives on the user channel.
    deliver(makeTradeEvent({ id: "t1", taker_order_id: "OID-1", trader_side: "TAKER" }));

    expect(fills).toHaveLength(1);
    expect(fills[0]!.clientOrderId).toBe("c1");
    expect(fills[0]!.externalOrderId).toBe("OID-1");
    expect(fills[0]!.size).toBe("100");
    expect(fills[0]!.side).toBe("buy");
    await venue.close();
  });

  it("attributes a maker trade to our resting order's own matched amount/price", async () => {
    const { client, state } = fakeClient();
    state.postResp = { success: true, orderID: "MOID", status: "open" };
    const { venue, fills, deliver } = await startVenue(client);

    await venue.placeOrder({ ...baseCmd, clientOrderId: "c2" });

    deliver(
      makeTradeEvent({
        id: "t2",
        trader_side: "MAKER",
        taker_order_id: "SOMEONE-ELSE",
        asset_id: "TAKER-ASSET",
        side: ClobSide.BUY,
        size: "999",
        price: "0.90",
        outcome: "Yes",
        maker_orders: [
          {
            order_id: "MOID",
            owner: "us",
            maker_address: "us",
            matched_amount: "40",
            price: "0.42",
            fee_rate_bps: "0",
            asset_id: "OUR-ASSET",
            outcome: "No",
            side: ClobSide.SELL,
          },
        ],
      }),
    );

    expect(fills).toHaveLength(1);
    const f = fills[0]!;
    expect(f.clientOrderId).toBe("c2");
    expect(f.externalOrderId).toBe("MOID");
    expect(f.size).toBe("40"); // our matched amount, not the taker's 999
    expect(f.price).toBe("0.42"); // our price, not the taker's 0.90
    expect(f.marketKey).toBe("OUR-ASSET");
    expect(f.outcome).toBe("NO");
    expect(f.side).toBe("sell");
    await venue.close();
  });

  it("warns loudly when a taker trade cannot be linked to a posted order", async () => {
    const { client } = fakeClient();
    const { logger, warns } = capturingLogger();
    const { venue, fills, deliver } = await startVenue(client, logger);

    // No placeOrder — the taker_order_id was never posted by us.
    deliver(makeTradeEvent({ id: "t3", taker_order_id: "UNKNOWN" }));

    expect(fills).toHaveLength(1);
    expect(fills[0]!.clientOrderId).toBeNull();
    expect(warns.some((m) => m.includes("not linked to a posted order id"))).toBe(true);
    await venue.close();
  });

  it("ignores non-trade events and unparseable frames", async () => {
    const { client } = fakeClient();
    const { venue, fills, deliver, socket } = await startVenue(client);
    deliver({ event_type: "order", id: "o1" });
    socket().fireMessage("PONG");
    expect(fills).toHaveLength(0);
    await venue.close();
  });

  it("seeds seenTradeIds from REST so a replayed trade of the same id is not re-emitted", async () => {
    const { client, state } = fakeClient();
    // The seed on connect already knows about t9.
    state.trades = [makeTradeEvent({ id: "t9" }) as unknown as Trade];
    const { venue, fills, deliver } = await startVenue(client);

    deliver(makeTradeEvent({ id: "t9" })); // e.g. initial_dump replay
    expect(fills).toHaveLength(0);
    await venue.close();
  });

  it("sends a user-channel subscription frame with auth on open", async () => {
    const { client } = fakeClient();
    const { venue, socket } = await startVenue(client);
    socket().fireOpen();
    await flush(); // onOpen re-seeds (async) then sends
    expect(socket().sent).toHaveLength(1);
    const frame = JSON.parse(socket().sent[0]!);
    expect(frame.type).toBe("user");
    expect(frame.markets).toEqual([]);
    expect(frame.auth).toEqual({ apiKey: "k", secret: "s", passphrase: "p" });
    await venue.close();
  });
});
