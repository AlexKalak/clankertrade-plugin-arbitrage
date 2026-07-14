import { describe, expect, it } from "vitest";
import { fakeSocketFactory } from "../testing/fake-socket.js";
import { silentLogger } from "../testing/logger.js";
import type { KalshiRestClient } from "./kalshi-rest.js";
import { KalshiVenue } from "./kalshi-venue.js";
import type { PlaceOrderCommand, VenueFill } from "./types.js";

const WS_URL = "wss://api.elections.kalshi.com/trade-api/ws/v2";

/** Fake KalshiRestClient: `fills` seeds the dedupe set, `orders` answers
 * `/portfolio/orders`; records signHeaders args. */
function fakeRest() {
  const state = {
    fills: [] as { trade_id: string }[],
    orders: [] as Record<string, unknown>[],
    /** What `POST /portfolio/orders` answers, and an error to throw instead. */
    orderResponse: {} as Record<string, unknown>,
    postError: null as Error | null,
  };
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const signCalls: { method: string; path: string }[] = [];
  const rest = {
    async get(path: string) {
      return path === "/portfolio/orders"
        ? { orders: state.orders }
        : { fills: state.fills };
    },
    async post(path: string, body: Record<string, unknown>) {
      posts.push({ path, body });
      if (state.postError) throw state.postError;
      return state.orderResponse;
    },
    async delete() { },
    signHeaders(method: string, path: string): Record<string, string> {
      signCalls.push({ method, path });
      return {
        "KALSHI-ACCESS-KEY": "kid",
        "KALSHI-ACCESS-SIGNATURE": "sig",
        "KALSHI-ACCESS-TIMESTAMP": "123",
      };
    },
  } as unknown as KalshiRestClient;
  return { rest, state, signCalls, posts };
}

/** A fill frame in Kalshi's *current* wire format: decimal-dollar prices, a
 * fixed-point count, and `ts_ms`. Note it quotes only `yes_price_dollars`, as
 * the real feed does. */
function fillMsg(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "fill",
    sid: 13,
    msg: {
      trade_id: "tr1",
      order_id: "ord1",
      market_ticker: "MKT-TICKER",
      is_taker: true,
      side: "yes",
      action: "buy",
      yes_price_dollars: "0.750",
      count_fp: "278.00",
      ts: 1_700_000_000,
      ts_ms: 1_700_000_000_000,
      post_position_fp: "500.00",
      purchased_side: "yes",
      ...over,
    },
  };
}


async function startVenue(rest: KalshiRestClient) {
  const { factory, last } = fakeSocketFactory();
  const venue = new KalshiVenue(rest, silentLogger, {
    now: () => 1_000,
    wsUrl: WS_URL,
    socketFactory: factory,
  });
  const fills: VenueFill[] = [];
  venue.onFill((f) => fills.push(f));
  await venue.start();
  return {
    venue,
    fills,
    deliver: (m: unknown) => last().fireMessage(JSON.stringify(m)),
    socket: last,
  };
}

const flush = () => new Promise((r) => setImmediate(r));

describe("KalshiVenue fill feed (WS)", () => {
  it("maps a YES buy fill from the current dollars/fixed-point format", async () => {
    const { rest } = fakeRest();
    const { venue, fills, deliver } = await startVenue(rest);
    deliver(fillMsg());
    expect(fills).toHaveLength(1);
    const f = fills[0]!;
    expect(f.venue).toBe("kalshi");
    expect(f.externalTradeId).toBe("tr1");
    expect(f.externalOrderId).toBe("ord1");
    expect(f.marketKey).toBe("MKT-TICKER");
    expect(f.outcome).toBe("YES");
    expect(f.side).toBe("buy");
    expect(f.price).toBe("0.75");
    expect(f.size).toBe("278");
    expect(f.filledAt).toBe(1_700_000_000_000);
    await venue.close();
  });

  it("derives the NO price as the complement when only yes_price_dollars is quoted", async () => {
    const { rest } = fakeRest();
    const { venue, fills, deliver } = await startVenue(rest);
    deliver(fillMsg({ trade_id: "tr2", side: "no", action: "sell" }));
    const f = fills[0]!;
    expect(f.outcome).toBe("NO");
    expect(f.side).toBe("sell");
    expect(f.price).toBe("0.25"); // 1 − 0.750
    await venue.close();
  });

  it("prefers an explicit no_price_dollars over the complement", async () => {
    const { rest } = fakeRest();
    const { venue, fills, deliver } = await startVenue(rest);
    deliver(fillMsg({ trade_id: "tr3", side: "no", no_price_dollars: "0.2400" }));
    expect(fills[0]!.price).toBe("0.24");
    await venue.close();
  });

  it("falls back to ts when ts_ms is absent", async () => {
    const { rest } = fakeRest();
    const { venue, fills, deliver } = await startVenue(rest);
    deliver(fillMsg({ ts_ms: undefined }));
    expect(fills[0]!.filledAt).toBe(1_700_000_000 * 1000);
    await venue.close();
  });

  it("drops an unpriced fill rather than inventing a price, and never marks it seen", async () => {
    const { rest } = fakeRest();
    const { venue, fills, deliver } = await startVenue(rest);
    deliver(fillMsg({ yes_price_dollars: undefined }));
    expect(fills).toHaveLength(0);
    // Not deduped away: a corrected re-delivery of the same trade still lands.
    deliver(fillMsg());
    expect(fills).toHaveLength(1);
    await venue.close();
  });

  it("dedupes against the REST seed and ignores non-fill frames", async () => {
    const { rest, state } = fakeRest();
    state.fills = [{ trade_id: "seen" }];
    const { venue, fills, deliver, socket } = await startVenue(rest);
    deliver(fillMsg({ trade_id: "seen" })); // already seeded
    deliver({ type: "subscribed", sid: 1 });
    socket().fireMessage("not json");
    expect(fills).toHaveLength(0);
    await venue.close();
  });

  it("subscribes to the fill channel and signs the WS upgrade path on open", async () => {
    const { rest, signCalls } = fakeRest();
    const { venue, socket } = await startVenue(rest);
    // Headers are signed for the WS path at connect time.
    expect(socket().headers?.["KALSHI-ACCESS-KEY"]).toBe("kid");
    expect(signCalls.some((c) => c.method === "GET" && c.path === "/trade-api/ws/v2")).toBe(
      true,
    );

    socket().fireOpen();
    await flush(); // onOpen re-seeds (async) then sends
    expect(socket().sent).toHaveLength(1);
    const frame = JSON.parse(socket().sent[0]!);
    expect(frame.cmd).toBe("subscribe");
    expect(frame.params.channels).toEqual(["fill"]);
    await venue.close();
  });
});

describe("KalshiVenue.openOrders", () => {
  /** A resting order exactly as the documented `/portfolio/orders` returns it:
   * canonical `outcome_side`/`book_side` alongside the deprecated pair. */
  const restingOrder = {
    order_id: "ord-1",
    client_order_id: "c1",
    ticker: "MKT-TICKER",
    status: "resting",
    outcome_side: "yes",
    book_side: "bid",
    side: "yes",
    action: "buy",
    yes_price_dollars: "0.5600",
    no_price_dollars: "0.4400",
    initial_count_fp: "10.00",
    remaining_count_fp: "4.00",
    fill_count_fp: "6.00",
  };

  it("maps the documented dollars/fixed-point order shape", async () => {
    const { rest, state } = fakeRest();
    state.orders = [restingOrder];
    const venue = new KalshiVenue(rest, silentLogger);

    const [o] = await venue.openOrders();
    expect(o).toMatchObject({
      venue: "kalshi",
      externalOrderId: "ord-1",
      clientOrderId: "c1",
      marketKey: "MKT-TICKER",
      outcome: "YES",
      side: "buy",
      limitPrice: "0.56",
      requestedSize: "10",
      filledSize: "6",
    });
    expect(o!.raw).toMatchObject({ fill_count_fp: "6.00" });
  });

  it("reads the NO price for an outcome_side=no order", async () => {
    const { rest, state } = fakeRest();
    state.orders = [{ ...restingOrder, outcome_side: "no", book_side: "ask" }];
    const venue = new KalshiVenue(rest, silentLogger);
    const [o] = await venue.openOrders();
    expect(o!.outcome).toBe("NO");
    expect(o!.limitPrice).toBe("0.44");
  });

  it("prefers outcome_side over a contradicting deprecated side/action", async () => {
    const { rest, state } = fakeRest();
    // Canonical says NO; the deprecated pair says buy-YES. Canonical wins.
    state.orders = [
      { ...restingOrder, outcome_side: "no", book_side: "ask", side: "yes", action: "buy" },
    ];
    const venue = new KalshiVenue(rest, silentLogger);
    expect((await venue.openOrders())[0]!.outcome).toBe("NO");
  });

  it("falls back to book_side when outcome_side is absent", async () => {
    const { rest, state } = fakeRest();
    const { outcome_side: _o, side: _s, action: _a, ...rest_ } = restingOrder;
    state.orders = [{ ...rest_, book_side: "ask" }];
    const venue = new KalshiVenue(rest, silentLogger);
    expect((await venue.openOrders())[0]!.outcome).toBe("NO");
  });

  /** buy-yes ≡ sell-no, and buy-no ≡ sell-yes: both collapse to one exposure. */
  it.each([
    { side: "yes", action: "buy", want: "YES" },
    { side: "no", action: "sell", want: "YES" },
    { side: "no", action: "buy", want: "NO" },
    { side: "yes", action: "sell", want: "NO" },
  ] as const)(
    "collapses deprecated $action-$side to outcome $want",
    async ({ side, action, want }) => {
      const { rest, state } = fakeRest();
      const { outcome_side: _o, book_side: _b, ...legacy } = restingOrder;
      state.orders = [{ ...legacy, side, action }];
      const venue = new KalshiVenue(rest, silentLogger);
      expect((await venue.openOrders())[0]!.outcome).toBe(want);
    },
  );

  it("prefers the venue's fill_count_fp over initial − remaining", async () => {
    const { rest, state } = fakeRest();
    // Deliberately inconsistent: if we derived, we'd report 9, not 6.
    state.orders = [{ ...restingOrder, remaining_count_fp: "1.00" }];
    const venue = new KalshiVenue(rest, silentLogger);
    const [o] = await venue.openOrders();
    expect(o!.filledSize).toBe("6");
  });

  it("derives the fill count when the venue omits it", async () => {
    const { rest, state } = fakeRest();
    const { fill_count_fp: _omitted, ...withoutFillCount } = restingOrder;
    state.orders = [withoutFillCount];
    const venue = new KalshiVenue(rest, silentLogger);
    const [o] = await venue.openOrders();
    expect(o!.filledSize).toBe("6"); // 10 − 4
  });

  it("reports a null price when the order quotes neither side", async () => {
    const { rest, state } = fakeRest();
    const {
      yes_price_dollars: _y,
      no_price_dollars: _n,
      ...unpriced
    } = restingOrder;
    state.orders = [unpriced];
    const venue = new KalshiVenue(rest, silentLogger);
    const [o] = await venue.openOrders();
    expect(o!.limitPrice).toBeNull();
  });
});

describe("KalshiVenue.placeOrder", () => {
  const cmd = (over: Partial<PlaceOrderCommand> = {}): PlaceOrderCommand => ({
    clientOrderId: "c1",
    venue: "kalshi",
    marketKey: "MKT-TICKER",
    outcome: "YES",
    side: "buy",
    orderType: "limit",
    timeInForce: "ioc",
    limitPrice: "0.56",
    size: "10",
    ...over,
  });

  /** Kalshi quotes only YES: a NO order is the opposite side at the complement. */
  it.each([
    { outcome: "YES", side: "buy", limitPrice: "0.56", wantSide: "bid", wantPrice: "0.5600" },
    { outcome: "YES", side: "sell", limitPrice: "0.56", wantSide: "ask", wantPrice: "0.5600" },
    { outcome: "NO", side: "buy", limitPrice: "0.44", wantSide: "ask", wantPrice: "0.5600" },
    { outcome: "NO", side: "sell", limitPrice: "0.44", wantSide: "bid", wantPrice: "0.5600" },
    // Off-grid prices snap to the cent grid, conservatively by book side: a bid
    // (paying for YES) rounds down, an ask (selling YES) rounds up.
    { outcome: "YES", side: "buy", limitPrice: "0.428", wantSide: "bid", wantPrice: "0.4200" },
    { outcome: "YES", side: "sell", limitPrice: "0.428", wantSide: "ask", wantPrice: "0.4300" },
    // A NO buy books as a YES ask at the complement (1 - 0.572 = 0.428), rounded up.
    { outcome: "NO", side: "buy", limitPrice: "0.572", wantSide: "ask", wantPrice: "0.4300" },
    // A NO sell books as a YES bid at the complement, rounded down.
    { outcome: "NO", side: "sell", limitPrice: "0.572", wantSide: "bid", wantPrice: "0.4200" },
  ] as const)(
    "maps $side $outcome @ $limitPrice to side=$wantSide price=$wantPrice",
    async ({ outcome, side, limitPrice, wantSide, wantPrice }) => {
      const { rest, state, posts } = fakeRest();
      state.orderResponse = {
        order: { order_id: "o1", status: "executed", fill_count_fp: "10.00" },
      };
      const venue = new KalshiVenue(rest, silentLogger);

      await venue.placeOrder(cmd({ outcome, side, limitPrice }));

      expect(posts[0]!.path).toBe("/portfolio/events/orders");
      expect(posts[0]!.body).toMatchObject({
        ticker: "MKT-TICKER",
        client_order_id: "c1",
        side: wantSide,
        price: wantPrice,
        count: "10.00",
        time_in_force: "immediate_or_cancel",
        post_only: false,
      });
      // The old yes/no + action shape must be gone entirely.
      expect(posts[0]!.body).not.toHaveProperty("action");
      expect(posts[0]!.body).not.toHaveProperty("yes_price");
      expect(posts[0]!.body).not.toHaveProperty("no_price");
    },
  );

  it("reports an executed IOC as filled, unwrapping the documented `order` envelope", async () => {
    const { rest, state } = fakeRest();
    state.orderResponse = {
      order: {
        order_id: "o1",
        client_order_id: "c1",
        status: "executed",
        fill_count_fp: "10.00",
        remaining_count_fp: "0.00",
        initial_count_fp: "10.00",
      },
    };
    const venue = new KalshiVenue(rest, silentLogger);
    const ack = await venue.placeOrder(cmd());
    expect(ack).toMatchObject({ clientOrderId: "c1", externalOrderId: "o1", status: "filled" });
    expect(ack.metadata).toMatchObject({ order: { fill_count_fp: "10.00" } });
  });

  it("reports a canceled IOC with a partial fill as filled (remainder died with it)", async () => {
    const { rest, state } = fakeRest();
    state.orderResponse = {
      order: { order_id: "o1", status: "canceled", fill_count_fp: "4.00", remaining_count_fp: "6.00" },
    };
    const venue = new KalshiVenue(rest, silentLogger);
    expect((await venue.placeOrder(cmd())).status).toBe("filled");
  });

  it("reports a canceled zero-fill IOC as rejected, not open — nothing rests", async () => {
    const { rest, state } = fakeRest();
    state.orderResponse = {
      order: { order_id: "o1", status: "canceled", fill_count_fp: "0.00", remaining_count_fp: "10.00" },
    };
    const venue = new KalshiVenue(rest, silentLogger);
    const ack = await venue.placeOrder(cmd());
    expect(ack.status).toBe("rejected");
    expect(ack.externalOrderId).toBe("o1");
    expect(ack.error).toMatch(/crossed nothing/);
  });

  it("accepts a flat (unwrapped) response body with the `fill_count` alias", async () => {
    const { rest, state } = fakeRest();
    state.orderResponse = { order_id: "o1", fill_count: "10.00", remaining_count: "0.00" };
    const venue = new KalshiVenue(rest, silentLogger);
    const ack = await venue.placeOrder(cmd());
    expect(ack).toMatchObject({ externalOrderId: "o1", status: "filled" });
  });

  it("treats a statusless gtc response as live, not rejected", async () => {
    const { rest, state } = fakeRest();
    // Flat variant with no `status`: a resting gtc order is indistinguishable
    // from a dead one, so we must not report it flat and lose track of it.
    state.orderResponse = { order_id: "o1", fill_count: "0.00", remaining_count: "10.00" };
    const venue = new KalshiVenue(rest, silentLogger);
    const ack = await venue.placeOrder(cmd({ timeInForce: "gtc" }));
    expect(ack.status).toBe("open");
    expect(ack.externalOrderId).toBe("o1");
  });

  it("treats a statusless ioc response as rejected — it cannot have rested", async () => {
    const { rest, state } = fakeRest();
    state.orderResponse = { order_id: "o1", fill_count: "0.00", remaining_count: "10.00" };
    const venue = new KalshiVenue(rest, silentLogger);
    const ack = await venue.placeOrder(cmd({ timeInForce: "ioc" }));
    expect(ack.status).toBe("rejected");
    expect(ack.error).toMatch(/ioc order crossed nothing/);
  });

  it("treats a gtc with an unrecognized status as live, not rejected", async () => {
    const { rest, state } = fakeRest();
    // A status this code predates must never be read as "dead": the order may be
    // resting, and acking `rejected` would drop it from the executor's book.
    state.orderResponse = { order: { order_id: "o1", status: "pending", fill_count_fp: "0.00" } };
    const venue = new KalshiVenue(rest, silentLogger);
    const ack = await venue.placeOrder(cmd({ timeInForce: "gtc" }));
    expect(ack.status).toBe("open");
    expect(ack.externalOrderId).toBe("o1");
  });

  it("keeps a partially filled gtc open — the remainder is still resting", async () => {
    const { rest, state } = fakeRest();
    state.orderResponse = {
      order: { order_id: "o1", status: "resting", fill_count_fp: "4.00", remaining_count_fp: "6.00" },
    };
    const venue = new KalshiVenue(rest, silentLogger);
    expect((await venue.placeOrder(cmd({ timeInForce: "gtc" }))).status).toBe("open");
  });

  it("rejects an ioc with an unrecognized status — it cannot have rested", async () => {
    const { rest, state } = fakeRest();
    state.orderResponse = { order: { order_id: "o1", status: "pending", fill_count_fp: "0.00" } };
    const venue = new KalshiVenue(rest, silentLogger);
    expect((await venue.placeOrder(cmd({ timeInForce: "ioc" }))).status).toBe("rejected");
  });

  it("rejects a canceled zero-fill gtc — an explicit status beats the tif guess", async () => {
    const { rest, state } = fakeRest();
    state.orderResponse = { order: { order_id: "o1", status: "canceled", fill_count_fp: "0.00" } };
    const venue = new KalshiVenue(rest, silentLogger);
    expect((await venue.placeOrder(cmd({ timeInForce: "gtc" }))).status).toBe("rejected");
  });

  it("treats a missing fill count as a zero fill", async () => {
    const { rest, state } = fakeRest();
    state.orderResponse = { order: { order_id: "o1", status: "canceled" } };
    const venue = new KalshiVenue(rest, silentLogger);
    expect((await venue.placeOrder(cmd())).status).toBe("rejected");
  });

  it("rejects a transport failure without an order id", async () => {
    const { rest, state } = fakeRest();
    state.postError = new Error("503 upstream");
    const venue = new KalshiVenue(rest, silentLogger);
    const ack = await venue.placeOrder(cmd());
    expect(ack).toMatchObject({ status: "rejected", externalOrderId: null });
    expect(ack.error).toMatch(/503 upstream/);
  });

  it("always sends the required self_trade_prevention_type", async () => {
    const { rest, state, posts } = fakeRest();
    state.orderResponse = { order: { order_id: "o1", status: "executed", fill_count_fp: "10.00" } };
    const venue = new KalshiVenue(rest, silentLogger);
    await venue.placeOrder(cmd());
    // Kalshi's CreateOrderV2Request rejects the order outright without it.
    expect(posts[0]!.body).toMatchObject({ self_trade_prevention_type: "taker_at_cross" });
  });

  it("honours an overridden self-trade prevention mode", async () => {
    const { rest, state, posts } = fakeRest();
    state.orderResponse = { order: { order_id: "o1", status: "executed", fill_count_fp: "10.00" } };
    const venue = new KalshiVenue(rest, silentLogger, { selfTradePreventionType: "maker" });
    await venue.placeOrder(cmd());
    expect(posts[0]!.body).toMatchObject({ self_trade_prevention_type: "maker" });
  });

  it("rejects a null limit price without contacting the venue", async () => {
    const { rest, posts } = fakeRest();
    const venue = new KalshiVenue(rest, silentLogger);
    const ack = await venue.placeOrder(cmd({ limitPrice: null }));
    expect(ack.status).toBe("rejected");
    expect(posts).toHaveLength(0);
  });

  it("rejects a market order rather than sending an unverified body", async () => {
    const { rest, posts } = fakeRest();
    const venue = new KalshiVenue(rest, silentLogger);
    const ack = await venue.placeOrder(cmd({ orderType: "market" }));
    expect(ack.status).toBe("rejected");
    expect(ack.error).toMatch(/only limit orders/);
    expect(posts).toHaveLength(0);
  });

  it.each([
    { timeInForce: "ioc", want: "immediate_or_cancel" },
    { timeInForce: "fok", want: "fill_or_kill" },
    { timeInForce: "gtc", want: "good_till_canceled" },
  ] as const)("translates timeInForce=$timeInForce to $want", async ({ timeInForce, want }) => {
    const { rest, state, posts } = fakeRest();
    state.orderResponse = { order: { order_id: "o1", status: "resting" } };
    const venue = new KalshiVenue(rest, silentLogger);
    await venue.placeOrder(cmd({ timeInForce }));
    expect(posts[0]!.body).toMatchObject({ time_in_force: want });
    // No `type` field: the events/orders endpoint is limit-only and rejects
    // unknown properties with `invalid_parameters`.
    expect(posts[0]!.body).not.toHaveProperty("type");
  });

  it("acks a resting gtc order as open, quietly — resting is the point", async () => {
    const { rest, state } = fakeRest();
    state.orderResponse = { order: { order_id: "o1", status: "resting" } };
    const logs: unknown[] = [];
    const logger = { ...silentLogger, error: (o: unknown) => void logs.push(o) } as never;
    const venue = new KalshiVenue(rest, logger);
    const ack = await venue.placeOrder(cmd({ timeInForce: "gtc" }));
    expect(ack.status).toBe("open");
    expect(logs).toHaveLength(0);
  });

  it("acks a resting ioc order as open and shouts — the venue ignored time_in_force", async () => {
    const { rest, state } = fakeRest();
    state.orderResponse = { order: { order_id: "o1", status: "resting" } };
    const logs: unknown[] = [];
    const logger = { ...silentLogger, error: (o: unknown) => void logs.push(o) } as never;
    const venue = new KalshiVenue(rest, logger);
    const ack = await venue.placeOrder(cmd({ timeInForce: "ioc" }));
    expect(ack.status).toBe("open");
    expect(logs).toHaveLength(1);
  });
});
