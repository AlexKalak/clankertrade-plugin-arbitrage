import Decimal from "decimal.js";
import type { Outcome, Side, TimeInForce } from "../domain/types.js";
import type { Logger } from "../logger.js";
import { BalanceTracker } from "./balance-tracker.js";
import { ManagedSocket, type SocketFactory, type SocketStatus } from "./managed-socket.js";
import type { BackoffOptions } from "../util/backoff.js";
import type { KalshiRestClient } from "./kalshi-rest.js";
import type {
  BalanceListener,
  FillListener,
  OrderRef,
  PlaceOrderAck,
  PlaceOrderCommand,
  VenueFill,
  VenueOpenOrder,
  VenueService,
} from "./types.js";

/** Kalshi reports balance in whole cents. */
const CENTS_PER_DOLLAR = 100;

export interface KalshiVenueOptions {
  /** User WebSocket URL (e.g. `.../trade-api/ws/v2`). Required to arm the fill
   * feed; when absent the venue has no push feed. */
  wsUrl?: string;
  now?: () => number;
  /** Injected for tests; defaults to a real `ws` socket. */
  socketFactory?: SocketFactory;
  backoff?: BackoffOptions;
  /** Poll the account's cash balance every this-many ms. Omitted or `0` disables
   * balance tracking (`availableBalance()` → null). */
  balancePollMs?: number;
  /** What happens when an order would trade against another of *our own* orders.
   * Kalshi requires this on every placement. Defaults to `taker_at_cross`; see
   * `SELF_TRADE_PREVENTION`. Kalshi-specific — it has no Polymarket counterpart,
   * so it lives here rather than on `PlaceOrderCommand`. */
  selfTradePreventionType?: SelfTradePrevention;
}

/**
 * Kalshi's self-trade prevention modes, both of which stop us crossing with
 * ourselves — they differ in *which* order dies:
 *
 * - `taker_at_cross` — cancel the *incoming* order at the point it would self-
 *   match. Partial fills already matched still execute. Our resting quotes
 *   survive.
 * - `maker` — cancel our *resting* order and let the incoming one keep matching.
 *
 * We default to `taker_at_cross`: an arb leg is a transient IOC order, while a
 * resting order (M8's maker quotes) is a deliberate standing position. Killing
 * the transient one is the cheaper mistake — and it fails the leg loudly, which
 * the naked-leg fence already handles, rather than silently pulling a quote.
 */
export const SELF_TRADE_PREVENTION = ["taker_at_cross", "maker"] as const;
export type SelfTradePrevention = (typeof SELF_TRADE_PREVENTION)[number];

/**
 * One Kalshi order object, as returned by `POST /portfolio/events/orders`
 * (wrapped in `order`) and `GET /portfolio/orders` (in `orders[]`).
 *
 * Direction is carried three ways, and only the last two are canonical:
 * - `action` (`buy`/`sell`) + `side` (`yes`/`no`) — **deprecated** by Kalshi.
 * - `outcome_side` (`yes`/`no`) — the directional exposure. `buy-yes` and
 *   `sell-no` both produce `yes`; `buy-no` and `sell-yes` both produce `no`.
 * - `book_side` (`bid`/`ask`) — the same bit in book vocabulary: `bid` ≡
 *   `outcome_side: yes`, `ask` ≡ `outcome_side: no`.
 *
 * Because `buy-yes` and `sell-no` are indistinguishable at the venue (they *are*
 * the same position), a round-trip through Kalshi cannot recover which of the
 * two we sent. We normalize on the long form: `outcome_side: yes` reads back as
 * "buy YES".
 */
interface KalshiOrder extends KalshiMoneyFields {
  order_id?: string;
  client_order_id?: string;
  ticker?: string;
  /** `resting` | `canceled` | `executed`. */
  status?: string;
  /** Canonical direction. */
  outcome_side?: string; // "yes" | "no"
  book_side?: string; // "bid" | "ask"
  /** Deprecated direction, still sent today. */
  side?: string; // "yes" | "no"
  action?: string; // "buy" | "sell"
  initial_count_fp?: string;
  remaining_count_fp?: string;
  fill_count_fp?: string;
  /** Undocumented flat-response aliases; see `unwrapOrder`. */
  fill_count?: string;
  remaining_count?: string;
  taker_fees_dollars?: string;
  maker_fees_dollars?: string;
}

/** `POST /portfolio/events/orders` answers `{ order: {...} }` per the docs, but a flat
 * order object has also been observed. `unwrapOrder` accepts either. */
interface KalshiOrderResponse {
  order?: KalshiOrder;
}

/**
 * Take the order object out of a create-order response. The documented shape
 * wraps it in `order`; a flat variant (`{order_id, fill_count, ...}`) has also
 * been seen in the wild. Guessing wrong here would read every field as
 * `undefined` and silently ack a live order as a zero-fill, so accept both.
 */
function unwrapOrder(resp: KalshiOrderResponse & KalshiOrder): KalshiOrder {
  return resp.order ?? resp;
}

/** Contracts filled, reading the documented `_fp` field then the flat alias. */
function filledCount(o: KalshiOrder): Decimal {
  return new Decimal(o.fill_count_fp ?? o.fill_count ?? "0");
}

/** Shape of a Kalshi fill from the REST `GET /portfolio/fills` seed (we only
 * read `trade_id` from it, to prime the dedupe set). */
interface KalshiRestFill {
  trade_id: string;
}

/**
 * Kalshi returns money as decimal-dollar strings (`yes_price_dollars: "0.5600"`)
 * and contract counts as fixed-point decimal strings (`remaining_count_fp:
 * "10.00"`). Both stay strings all the way into `VenueFill`/`VenueOpenOrder` —
 * parsing them to `number` here would reintroduce exactly the float rounding the
 * decimal-string contract exists to prevent.
 */
interface KalshiMoneyFields {
  yes_price_dollars?: string;
  no_price_dollars?: string;
}

/** A Kalshi fill delivered on the WS `fill` channel (fields we read). Differs
 * from the REST fill: `market_ticker` (not `ticker`), and an epoch timestamp
 * rather than `created_time`. `ts_ms` is authoritative; `ts` is the same instant
 * in whole seconds. */
interface KalshiWsFill extends KalshiMoneyFields {
  trade_id: string;
  order_id: string;
  market_ticker: string;
  side: string; // "yes" | "no" — the contract
  action: string; // "buy" | "sell" — what we did with it
  count_fp?: string;
  ts_ms?: number;
  ts?: number;
}

/**
 * The price of `outcome`, as a decimal-dollar string, or null if the payload
 * quotes neither side.
 *
 * When only the opposing side's price is present — Kalshi's fill frames quote
 * just `yes_price_dollars` — we take the binary complement, since a YES and a NO
 * contract on the same market always sum to $1.
 */
function priceOf(f: KalshiMoneyFields, outcome: Outcome): string | null {
  const dollars = outcome === "NO" ? f.no_price_dollars : f.yes_price_dollars;
  if (dollars !== undefined) return new Decimal(dollars).toString();

  const otherDollars = outcome === "NO" ? f.yes_price_dollars : f.no_price_dollars;
  if (otherDollars !== undefined) {
    return new Decimal(1).minus(otherDollars).toString();
  }
  return null;
}

/** A fixed-point contract count as a decimal string: `"10.00"` → `"10"`.
 * An absent count is `"0"`. */
function countOf(fp: string | undefined): string {
  return fp === undefined ? "0" : new Decimal(fp).toString();
}

/** Our `TimeInForce` in Kalshi's vocabulary. Exhaustive: a new member of the
 * union is a compile error here, not a silently-resting order. */
const KALSHI_TIME_IN_FORCE: Record<TimeInForce, string> = {
  ioc: "immediate_or_cancel",
  fok: "fill_or_kill",
  gtc: "good_till_canceled",
};

/**
 * The outcome an order is positioned for, preferring Kalshi's canonical
 * `outcome_side`/`book_side` over the deprecated `action`+`side` pair.
 *
 * All three agree; they just say it differently. `outcome_side: "no"` ≡
 * `book_side: "ask"` ≡ (`action: "buy"`, `side: "no"`) ≡ (`action: "sell"`,
 * `side: "yes"`). Reading the canonical fields first means we keep working when
 * the deprecated ones are removed (Kalshi says no earlier than 2026-05-14).
 */
function outcomeOf(o: KalshiOrder): Outcome {
  if (o.outcome_side !== undefined) return o.outcome_side === "no" ? "NO" : "YES";
  if (o.book_side !== undefined) return o.book_side === "ask" ? "NO" : "YES";
  // Deprecated pair: selling one outcome is holding the other.
  const isLongYes = (o.side !== "no") === (o.action !== "sell");
  return isLongYes ? "YES" : "NO";
}

/** Decimal places Kalshi's fixed-point request fields use (`"10.00"`, `"0.5600"`). */
const COUNT_DP = 2;
const PRICE_DP = 4;
/** Kalshi prices live on a whole-cent grid; a price is snapped to this precision
 * (2 dp) before being formatted to the wire's `PRICE_DP` width. */
const PRICE_CENTS_DP = 2;

/**
 * Translate our `(outcome, side, price)` into Kalshi's `(side, price)`.
 *
 * Kalshi's order book is quoted **entirely in YES terms**: `bid` lifts the YES
 * book, `ask` hits it, and `price` is always the YES price. There is no NO order
 * — a NO position is the short side of the same contract. So:
 *
 * ```
 *   buy  YES @ p  ->  bid, p
 *   sell YES @ p  ->  ask, p
 *   buy  NO  @ p  ->  ask, 1-p      (short YES == long NO)
 *   sell NO  @ p  ->  bid, 1-p
 * ```
 *
 * The complement is exact, not an approximation: a YES and a NO contract on one
 * market always settle to $1 between them, so paying `p` for NO is economically
 * identical to selling YES for `1-p`. Kalshi's own docs confirm the orientation
 * — `book_side: "bid"` ≡ `outcome_side: "yes"` — and that both sides of a match
 * quote the *same* price, i.e. `price` is always the YES price.
 *
 * Consequence worth knowing: **every NO leg is booked at the venue as a YES
 * order.** A fill for it comes back on the feed with `side: "yes"`, so the
 * venue's own records and ours describe the same position in different terms.
 *
 * The YES price is then snapped to Kalshi's whole-cent grid — off-grid prices
 * (e.g. `0.4280`, which the offset strategy's `observedPrice ± minEdge` readily
 * produces) are rejected with `invalid_price`. The snap direction is chosen so
 * it never worsens our economics: a `bid` (we pay for YES) rounds *down*, an
 * `ask` (we sell YES) rounds *up*. Worst case we miss a fill by a fraction of a
 * cent; we never execute past the detector's edge.
 */
function toBidAsk(
  outcome: Outcome,
  side: Side,
  limitPrice: string,
): { side: "bid" | "ask"; price: Decimal } {
  const yesPrice =
    outcome === "YES" ? new Decimal(limitPrice) : new Decimal(1).minus(limitPrice);
  // Long YES exposure (buy YES, sell NO) is a bid; short YES is an ask.
  const isBid = (outcome === "YES") === (side === "buy");
  const rounding = isBid ? Decimal.ROUND_DOWN : Decimal.ROUND_UP;
  const price = yesPrice.toDecimalPlaces(PRICE_CENTS_DP, rounding);
  return { side: isBid ? "bid" : "ask", price };
}

/**
 * Live Kalshi venue (armed path only). Order port posts marketable limit orders
 * to the Kalshi trade API (RSA-signed via `KalshiRestClient`); the user-trades
 * provider subscribes to the `fill` WebSocket channel and emits new fills
 * (deduped by trade id). It re-seeds `seenTradeIds` from REST `/portfolio/fills`
 * on every (re)connect so a gap across a disconnect is recovered; there is no
 * periodic polling.
 *
 * Money and counts cross the wire as decimal strings (`"0.5600"`, `"10.00"`), so
 * nothing here ever touches `number`. The one real translation is orientation:
 * Kalshi books everything in YES terms, so a NO leg is sent as the opposite
 * bid/ask at the complement price — see `toBidAsk`.
 */
export class KalshiVenue implements VenueService {
  readonly venue = "kalshi" as const;

  private readonly listeners = new Set<FillListener>();
  private readonly wsUrl: string | undefined;
  private readonly now: () => number;
  private readonly socketFactory: SocketFactory | undefined;
  private readonly backoff: BackoffOptions | undefined;
  private readonly seenTradeIds = new Set<string>();
  private readonly selfTradePreventionType: SelfTradePrevention;
  private socket: ManagedSocket | null = null;
  private subId = 0;
  /** Null when balance tracking is disabled (no `balancePollMs`). */
  private readonly balances: BalanceTracker | null;

  constructor(
    private readonly rest: KalshiRestClient,
    private readonly logger: Logger,
    opts: KalshiVenueOptions = {},
  ) {
    this.wsUrl = opts.wsUrl;
    this.now = opts.now ?? (() => Date.now());
    this.socketFactory = opts.socketFactory;
    this.backoff = opts.backoff;
    this.selfTradePreventionType = opts.selfTradePreventionType ?? "taker_at_cross";
    this.balances =
      opts.balancePollMs && opts.balancePollMs > 0
        ? new BalanceTracker({
            venue: this.venue,
            pollMs: opts.balancePollMs,
            logger,
            now: this.now,
            fetch: () => this.fetchBalance(),
          })
        : null;
  }

  /** Spendable cash, as a decimal-dollar string. Kalshi's `/portfolio/balance`
   * already nets resting-order escrow, and reports whole cents. */
  private async fetchBalance(): Promise<string> {
    const resp = await this.rest.get<{ balance?: number }>("/portfolio/balance");
    return new Decimal(resp.balance ?? 0).div(CENTS_PER_DOLLAR).toString();
  }

  async placeOrder(cmd: PlaceOrderCommand): Promise<PlaceOrderAck> {
    // Market orders are untested against Kalshi (the create-order body always
    // carries a `price`), so refuse rather than send something unverified.
    if (cmd.orderType !== "limit") {
      return {
        clientOrderId: cmd.clientOrderId,
        externalOrderId: null,
        status: "rejected",
        error: `kalshi supports only limit orders (got "${cmd.orderType}")`,
      };
    }
    if (cmd.limitPrice === null) {
      return {
        clientOrderId: cmd.clientOrderId,
        externalOrderId: null,
        status: "rejected",
        error: "kalshi requires a marketable limit price",
      };
    }
    const { side, price } = toBidAsk(cmd.outcome, cmd.side, cmd.limitPrice);
    const requested = new Decimal(cmd.size);
    // No `type` field: `/portfolio/events/orders` is limit-only (price is always
    // required, side is bid/ask), and sending an unknown property makes Kalshi
    // reject the whole request with `invalid_parameters`. The `orderType` guard
    // above already rejects anything but a limit order.
    const body = {
      ticker: cmd.marketKey,
      client_order_id: cmd.clientOrderId,
      side,
      count: requested.toFixed(COUNT_DP),
      price: price.toFixed(PRICE_DP),
      time_in_force: KALSHI_TIME_IN_FORCE[cmd.timeInForce],
      // Required by `CreateOrderV2Request` despite being documented as nullable.
      self_trade_prevention_type: this.selfTradePreventionType,
      // Maker-only is a third, independent axis (a marketable `gtc` order
      // legitimately crosses and then rests), so it is not inferred from
      // `timeInForce`. Nothing needs it yet; when M8 does, it becomes a field on
      // `PlaceOrderCommand` rather than a guess made here.
      post_only: false,
    };
    this.logger.debug({ clientOrderId: cmd.clientOrderId, body }, "kalshi: placing order");

    let resp: KalshiOrderResponse;
    try {
      resp = await this.rest.post<KalshiOrderResponse>("/portfolio/events/orders", body);
    } catch (err) {
      // Log the body too: Kalshi's 400 is an opaque `invalid_parameters`, so the
      // request payload is the only way to see which field it rejected.
      this.logger.error(
        { clientOrderId: cmd.clientOrderId, body, err },
        "kalshi: place order failed",
      );
      return {
        clientOrderId: cmd.clientOrderId,
        externalOrderId: null,
        status: "rejected",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const order = unwrapOrder(resp);
    const orderId = order.order_id ?? null;
    const filled = filledCount(order);
    const metadata = { ...resp, request: body } as Record<string, unknown>;

    const mayRest = cmd.timeInForce === "gtc";
    const provenDead = order.status === "canceled" || order.status === "executed";

    if (order.status === "resting" || (mayRest && !provenDead)) {
      if (!mayRest) {
        this.logger.error(
          { clientOrderId: cmd.clientOrderId, orderId, timeInForce: cmd.timeInForce },
          "kalshi: non-resting order is resting — venue ignored time_in_force",
        );
      } else if (order.status !== "resting") {
        this.logger.warn(
          { clientOrderId: cmd.clientOrderId, orderId, status: order.status ?? null },
          "kalshi: unrecognized order status — assuming the gtc order is live",
        );
      }
      return {
        clientOrderId: cmd.clientOrderId,
        externalOrderId: orderId,
        status: "open",
        metadata,
      };
    }

    if (filled.lte(0)) {
      return {
        clientOrderId: cmd.clientOrderId,
        externalOrderId: orderId,
        status: "rejected",
        error:
          `kalshi ${cmd.timeInForce} order crossed nothing ` +
          `(status: ${order.status ?? "unknown"})`,
        metadata,
      };
    }

    if (filled.lt(requested)) {
      this.logger.warn(
        {
          clientOrderId: cmd.clientOrderId,
          orderId,
          status: order.status,
          timeInForce: cmd.timeInForce,
          requested: requested.toString(),
          filled: filled.toString(),
        },
        "kalshi: order partially filled; remainder cancelled",
      );
    }
    return {
      clientOrderId: cmd.clientOrderId,
      externalOrderId: orderId,
      status: "filled",
      metadata,
    };
  }

  async cancelOrder(ref: OrderRef): Promise<void> {
    if (!ref.externalOrderId) return;
    await this.rest.delete(`/portfolio/events/orders/${ref.externalOrderId}`);
  }

  /** This account's resting orders, for startup reconciliation. Kalshi echoes
   * our `client_order_id`, so each maps straight back to the leg we placed. */
  async openOrders(): Promise<VenueOpenOrder[]> {
    const resp = await this.rest.get<{ orders?: KalshiOrder[] }>("/portfolio/orders", {
      status: "resting",
    });
    return (resp.orders ?? []).map((o) => {
      const outcome = outcomeOf(o);
      const requested = countOf(o.initial_count_fp);
      // Prefer the venue's own fill count; only derive it when absent, since
      // initial − remaining silently reads 0 when neither field is present.
      const filled =
        o.fill_count_fp !== undefined
          ? new Decimal(o.fill_count_fp).toString()
          : Decimal.max(
            new Decimal(requested).minus(countOf(o.remaining_count_fp)),
            0,
          ).toString();
      return {
        venue: this.venue,
        externalOrderId: o.order_id ?? "",
        clientOrderId: o.client_order_id ?? null,
        marketKey: o.ticker ?? "",
        outcome,
        // `outcome` already carries the direction (Kalshi cannot distinguish
        // buy-YES from sell-NO), so a resting order is always the long form.
        side: "buy",
        limitPrice: priceOf(o, outcome),
        requestedSize: requested,
        filledSize: filled,
        raw: { ...o } as Record<string, unknown>,
      };
    });
  }

  onFill(listener: FillListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  availableBalance(): string | null {
    if (!this.balances) return null;
    // Tracking on but no poll yet ⇒ "0": fail closed on an unknown balance.
    return this.balances.available() ?? "0";
  }

  onBalanceChange(listener: BalanceListener): () => void {
    return this.balances?.onChange(listener) ?? (() => {});
  }

  status(): SocketStatus {
    return this.socket?.status() ?? "disconnected";
  }

  async start(): Promise<void> {
    if (this.balances) await this.balances.start();
    if (this.socket) return;
    await this.seed();
    if (!this.wsUrl) {
      this.logger.warn("kalshi: no wsUrl configured; fill feed disabled");
      return;
    }
    const wsUrl = this.wsUrl;
    // Kalshi signs the WS upgrade path (no query, no host).
    const signedPath = new URL(wsUrl).pathname;
    this.socket = new ManagedSocket({
      label: "kalshi-fills",
      url: wsUrl,
      logger: this.logger,
      backoff: this.backoff,
      socketFactory: this.socketFactory,
      // Fresh signature per (re)connect.
      headers: () => this.rest.signHeaders("GET", signedPath),
      onOpen: (send) => {
        // Reconnect == resubscribe. Re-seed first so a gap is recovered.
        void this.seed().finally(() => {
          send(
            JSON.stringify({
              id: ++this.subId,
              cmd: "subscribe",
              params: { channels: ["fill"] },
            }),
          );
        });
      },
      onMessage: (raw) => this.handleMessage(raw),
    });
    this.socket.start();
  }

  async close(): Promise<void> {
    if (this.socket) this.socket.close();
    this.socket = null;
    this.balances?.stop();
    this.listeners.clear();
  }

  /** Re-seed `seenTradeIds` from REST fill history. */
  private async seed(): Promise<void> {
    try {
      const seed = await this.rest.get<{ fills?: KalshiRestFill[] }>("/portfolio/fills");
      for (const f of seed.fills ?? []) this.seenTradeIds.add(f.trade_id);
    } catch (err) {
      this.logger.error({ err }, "kalshi: failed to seed fill history");
    }
  }

  /** Handle a raw WS frame: keep `fill` messages, dedupe, emit. */
  private handleMessage(raw: string): void {
    let msg: { type?: string; msg?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.type === "error") {
      this.logger.error({ msg: msg.msg }, "kalshi: ws error frame");
      return;
    }
    if (msg.type !== "fill" || typeof msg.msg !== "object" || msg.msg === null) {
      return; // subscribed/ok/heartbeat and other channels
    }
    const f = msg.msg as KalshiWsFill;
    if (!f.trade_id || this.seenTradeIds.has(f.trade_id)) return;

    const fill = this.toFill(f);
    if (!fill) {
      // An unpriced fill can't be recorded honestly, and inventing a price would
      // corrupt the order's average fill. Drop it *without* marking it seen, and
      // shout: the leg stays "working" in the executor, which keeps the strategy
      // from stacking another arb on top of a position it can't account for.
      this.logger.error(
        { tradeId: f.trade_id, orderId: f.order_id, raw: f },
        "kalshi: fill frame carries no usable price — dropped, order left working",
      );
      return;
    }
    this.seenTradeIds.add(f.trade_id);
    this.emit(fill);
  }

  private emit(fill: VenueFill): void {
    // Decrement the balance approximation from the same fill feed that reconciles
    // orders, so a spend is reflected before the next poll.
    this.balances?.applyFill(fill);
    for (const listener of this.listeners) {
      try {
        listener(fill);
      } catch (err) {
        this.logger.error({ err }, "kalshi: fill listener threw");
      }
    }
  }

  /** Map a WS fill frame, or `null` when its price can't be determined — see
   * `handleMessage` for why an unpriced fill is dropped rather than guessed. */
  private toFill(f: KalshiWsFill): VenueFill | null {
    const outcome: Outcome = f.side === "no" ? "NO" : "YES";
    const price = priceOf(f, outcome);
    if (price === null) return null;
    const side: Side = f.action === "sell" ? "sell" : "buy";
    return {
      venue: this.venue,
      externalTradeId: f.trade_id,
      clientOrderId: null,
      externalOrderId: f.order_id,
      marketKey: f.market_ticker,
      outcome,
      side,
      price,
      size: countOf(f.count_fp),
      fee: "0", // Kalshi fills don't carry a per-fill fee; reconciled separately.
      filledAt: f.ts_ms ?? (f.ts ? f.ts * 1000 : this.now()),
      metadata: { ...f } as Record<string, unknown>,
    };
  }
}
