import { AssetType, ClobClient, OrderType, Side as ClobSide } from "@polymarket/clob-client-v2";
import type { Trade } from "@polymarket/clob-client-v2";
import Decimal from "decimal.js";
import type { OrderStatus, Outcome, Side, TimeInForce } from "../domain/types.js";
import type { Logger } from "../logger.js";
import { BalanceTracker } from "./balance-tracker.js";
import { ManagedSocket, type SocketFactory, type SocketStatus } from "./managed-socket.js";
import type { BackoffOptions } from "../util/backoff.js";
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

/** USDC uses 6 decimals; the CLOB reports collateral in these base units. */
const COLLATERAL_DECIMALS = 6;

/**
 * Our `TimeInForce` in the CLOB's vocabulary. Note the SDK calls this enum
 * `OrderType` even though it encodes time-in-force, not limit-vs-market: `FAK`
 * is fill-and-kill (Polymarket's name for IOC), `GTD` (good-till-date) has no
 * `TimeInForce` member because nothing here sets an expiry.
 */
const POLYMARKET_TIME_IN_FORCE: Record<TimeInForce, OrderType> = {
  ioc: OrderType.FAK,
  fok: OrderType.FOK,
  gtc: OrderType.GTC,
};

/**
 * The CLOB user channel closes a connection that has sent nothing for its idle
 * window (~2 min observed). The channel keeps a silent socket alive if we send
 * the literal text `PING`; it replies `PONG`, which `handleMessage` ignores as a
 * non-JSON control frame. 30s stays comfortably inside the idle window without
 * being chatty.
 */
const POLYMARKET_HEARTBEAT = { intervalMs: 30_000, frame: "PING" } as const;

/** Polymarket L2 API credentials, used both for the CLOB REST client and the
 * user-channel WebSocket auth payload. */
export interface PolymarketApiCreds {
  key: string;
  secret: string;
  passphrase: string;
}

export interface PolymarketVenueOptions {
  /** Maker fee in basis points, sent with each order. */
  feeRateBps?: number;
  /** CLOB user-channel WebSocket URL (e.g. `.../ws/user`). Required to arm the
   * fill feed; when absent the venue has no push feed (used by tests that only
   * exercise order placement). */
  wsUrl?: string;
  /** API creds for the user-channel WS auth payload. */
  apiCreds?: PolymarketApiCreds;
  now?: () => number;
  /** Injected for tests; defaults to a real `ws` socket. */
  socketFactory?: SocketFactory;
  backoff?: BackoffOptions;
  /** Poll the account's collateral balance every this-many ms. Omitted or `0`
   * disables balance tracking entirely (`availableBalance()` → null, so executors
   * don't clamp) — the default for tests that only exercise order placement. */
  balancePollMs?: number;
}

/**
 * Live Polymarket venue (the armed path — only constructed when
 * `EXECUTION_ENABLED` and credentials are present). Order port wraps
 * `@polymarket/clob-client-v2`, placing marketable **FAK** (fill-and-kill) taker
 * orders so an arb leg either crosses immediately or is dropped — never rests.
 *
 * The user-trades provider subscribes to the CLOB **user channel** WebSocket and
 * emits `trade` events (deduped by trade id). It re-seeds `seenTradeIds` from the
 * REST `getTrades` on every (re)connect so a gap across a disconnect is
 * recovered; there is no periodic polling.
 *
 * SDK boundary note: `clob-client-v2` takes `number` price/size, so we cross from
 * decimal strings to `number` *only* at this call. Everything upstream stays
 * decimal-safe.
 */
export class PolymarketVenue implements VenueService {
  readonly venue = "polymarket" as const;

  private readonly listeners = new Set<FillListener>();
  private readonly feeRateBps: number;
  private readonly wsUrl: string | undefined;
  private readonly apiCreds: PolymarketApiCreds | undefined;
  private readonly now: () => number;
  private readonly socketFactory: SocketFactory | undefined;
  private readonly backoff: BackoffOptions | undefined;
  private readonly seenTradeIds = new Set<string>();
  /** Orders we placed: Polymarket `orderID` (from `postOrder`) → our
   * `clientOrderId`. Lets fills reconcile by our own client id and lets us
   * attribute the correct leg (taker vs maker) of a trade back to the order we
   * placed, instead of blindly trusting `taker_order_id`. */
  private readonly ourOrders = new Map<string, string>();
  private socket: ManagedSocket | null = null;
  /** Null when balance tracking is disabled (no `balancePollMs`). */
  private readonly balances: BalanceTracker | null;

  constructor(
    private readonly client: ClobClient,
    private readonly logger: Logger,
    opts: PolymarketVenueOptions = {},
  ) {
    this.feeRateBps = opts.feeRateBps ?? 0;
    this.wsUrl = opts.wsUrl;
    this.apiCreds = opts.apiCreds;
    this.now = opts.now ?? (() => Date.now());
    this.socketFactory = opts.socketFactory;
    this.backoff = opts.backoff;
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

  /** Spendable USDC collateral, as a decimal-dollar string (base units → dollars). */
  private async fetchBalance(): Promise<string> {
    const resp = await this.client.getBalanceAllowance({ asset_type: AssetType.COLLATERAL });
    return new Decimal(resp.balance).div(new Decimal(10).pow(COLLATERAL_DECIMALS)).toString();
  }

  async placeOrder(cmd: PlaceOrderCommand): Promise<PlaceOrderAck> {
    const side = cmd.side === "buy" ? ClobSide.BUY : ClobSide.SELL;
    const price = cmd.limitPrice;
    // The CLOB signs a price into every order; a true market order would need
    // `createMarketOrder` and is untested here, so refuse rather than guess.
    if (cmd.orderType !== "limit") {
      return {
        clientOrderId: cmd.clientOrderId,
        externalOrderId: null,
        status: "rejected",
        error: `polymarket supports only limit orders (got "${cmd.orderType}")`,
      };
    }
    if (price === null) {
      return {
        clientOrderId: cmd.clientOrderId,
        externalOrderId: null,
        status: "rejected",
        error: "polymarket requires a marketable limit price",
      };
    }

    const signed = await this.client.createOrder({
      tokenID: cmd.marketKey,
      price: Number(price),
      size: Number(cmd.size),
      side,
      // feeRateBps: this.feeRateBps,
    });
    const resp = await this.client.postOrder(signed, POLYMARKET_TIME_IN_FORCE[cmd.timeInForce]);

    const metadata = { ...resp } as Record<string, unknown>;
    if (!resp?.success) {
      return {
        clientOrderId: cmd.clientOrderId,
        externalOrderId: resp?.orderID ?? null,
        status: "rejected",
        error: resp?.errorMsg || "polymarket rejected order",
        metadata,
      };
    }
    // Remember the venue id we got back so its fills can be attributed to this
    // client order (see `resolveOurLeg`).
    this.ourOrders.set(resp.orderID, cmd.clientOrderId);
    return {
      clientOrderId: cmd.clientOrderId,
      externalOrderId: resp.orderID,
      status: mapAckStatus(resp.status),
      metadata,
    };
  }

  async cancelOrder(ref: OrderRef): Promise<void> {
    if (!ref.externalOrderId) return;
    await this.client.cancelOrder({ orderID: ref.externalOrderId });
  }

  /** This account's resting CLOB orders, for startup reconciliation. Maps each
   * back to our `clientOrderId` when we recognise its venue id from a prior
   * `postOrder`; otherwise `clientOrderId` is null (a truly orphaned order). */
  async openOrders(): Promise<VenueOpenOrder[]> {
    const open = await this.client.getOpenOrders();
    return open.map((o) => ({
      venue: this.venue,
      externalOrderId: o.id,
      clientOrderId: this.ourOrders.get(o.id) ?? null,
      marketKey: o.asset_id,
      outcome: normalizeOutcome(o.outcome),
      side: o.side?.toUpperCase() === "SELL" ? "sell" : "buy",
      limitPrice: o.price,
      requestedSize: o.original_size,
      filledSize: o.size_matched ?? "0",
      raw: { ...o } as Record<string, unknown>,
    }));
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
    // Arm balance polling before the fill feed so the first poll (awaited) is the
    // baseline the fill decrements adjust. Independent of the WS below.
    if (this.balances) await this.balances.start();
    if (this.socket) return;
    // Seed the seen-set so neither the WS `initial_dump` replay nor a fill
    // predating this connection is re-emitted as new.
    await this.seed();
    if (!this.wsUrl) {
      this.logger.warn("polymarket: no wsUrl configured; fill feed disabled");
      return;
    }
    this.socket = new ManagedSocket({
      label: "polymarket-user",
      url: this.wsUrl,
      logger: this.logger,
      backoff: this.backoff,
      heartbeat: POLYMARKET_HEARTBEAT,
      socketFactory: this.socketFactory,
      // Reconnect == resubscribe. Re-seed from REST first so a gap across the
      // disconnect is recovered before we start trusting the live feed again.
      onOpen: (send) => {
        void this.seed().finally(() => send(this.subscriptionFrame()));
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

  /** Re-seed `seenTradeIds` from the account's REST trade history. */
  private async seed(): Promise<void> {
    try {
      const existing = await this.client.getTrades();
      for (const t of existing) this.seenTradeIds.add(t.id);
    } catch (err) {
      this.logger.error({ err }, "polymarket: failed to seed trade history");
    }
  }

  /** The user-channel subscription frame. Empty `markets` subscribes to *all*
   * of this account's markets — matching the all-account `getTrades()` we seed
   * from (the venue only knows tokenIds, not the condition IDs the channel keys
   * on). */
  private subscriptionFrame(): string {
    const creds = this.apiCreds;
    return JSON.stringify({
      type: "user",
      markets: [],
      auth: creds
        ? { apiKey: creds.key, secret: creds.secret, passphrase: creds.passphrase }
        : undefined,
    });
  }

  /** Handle a raw user-channel frame: parse, keep `trade` events, dedupe, emit. */
  private handleMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return; // non-JSON control frames (e.g. "PONG") are ignored
    }
    console.log("New event: ", parsed)
    const events = Array.isArray(parsed) ? parsed : [parsed];
    for (const ev of events) {
      if (!isTradeEvent(ev)) continue;
      const trade = normalizeUserTrade(ev);
      if (!trade.id || this.seenTradeIds.has(trade.id)) continue;
      this.seenTradeIds.add(trade.id);
      this.emit(this.toFill(trade, ev));
    }
  }

  private emit(fill: VenueFill): void {
    // Decrement the balance approximation from the same account-wide fill feed
    // that reconciles orders, so a spend is reflected long before the next poll.
    this.balances?.applyFill(fill);
    for (const listener of this.listeners) {
      try {
        listener(fill);
      } catch (err) {
        this.logger.error({ err }, "polymarket: fill listener threw");
      }
    }
  }

  private toFill(t: Trade, raw?: unknown): VenueFill {
    const leg = this.resolveOurLeg(t);
    const price = new Decimal(leg.price);
    const size = new Decimal(leg.size);
    // fee_rate_bps is charged on proceeds (price * size).
    const fee = price.times(size).times(new Decimal(leg.feeRateBps)).div(10000);
    return {
      venue: this.venue,
      externalTradeId: t.id,
      clientOrderId: leg.clientOrderId,
      externalOrderId: leg.externalOrderId,
      marketKey: leg.assetId,
      outcome: normalizeOutcome(leg.outcome),
      side: leg.side === ClobSide.BUY ? "buy" : "sell",
      price: price.toString(),
      size: size.toString(),
      fee: fee.toString(),
      filledAt: parseMatchTime(t.match_time, this.now()),
      metadata: { ...(raw ?? t) } as Record<string, unknown>,
    };
  }

  /**
   * Attribute a trade to *our* order and *our* side of it. `getTrades` reports
   * every trade from the taker's perspective, so trusting `taker_order_id` +
   * the top-level fields is only correct when we are the taker. We place FAK
   * taker orders, so that is the normal path — but resolving it explicitly lets
   * us (a) reconcile by our own `clientOrderId` when we recognise the order,
   * (b) attribute a maker trade to the right resting order and its own matched
   * amount/price should one ever appear, and (c) warn loudly when a trade cannot
   * be linked to an order we placed, so a broken `taker_order_id === orderID`
   * assumption surfaces as an alarm instead of silently stranding the order.
   */
  private resolveOurLeg(t: Trade): OurLeg {
    if (t.trader_side === "MAKER") {
      const mine = t.maker_orders.find((m) => this.ourOrders.has(m.order_id));
      if (mine) {
        return {
          externalOrderId: mine.order_id,
          clientOrderId: this.ourOrders.get(mine.order_id) ?? null,
          assetId: mine.asset_id,
          outcome: mine.outcome,
          // A maker order's side is the opposite of the taker-perspective
          // `t.side`; the SDK marks `MakerOrder.side` optional, so infer it when
          // the payload omits it.
          side: mine.side ?? oppositeSide(t.side),
          size: mine.matched_amount,
          price: mine.price,
          feeRateBps: mine.fee_rate_bps === '' ? '0' : mine.fee_rate_bps,
        };
      }
      // A maker trade with none of our orders on the maker side. We only place
      // FAK taker orders, so this should never be ours; fall through to the
      // taker view (it won't match any open order and is ignored), but note it.
      this.logger.warn(
        { tradeId: t.id, takerOrderId: t.taker_order_id },
        "polymarket: maker trade not linked to any posted order",
      );
    } else if (!this.ourOrders.has(t.taker_order_id)) {
      // Taker trade whose taker_order_id is not one we posted. Either the trade
      // belongs to another session, or the id relationship we rely on does not
      // hold — surface it so fills that fail to reconcile are never silent.
      this.logger.warn(
        { tradeId: t.id, takerOrderId: t.taker_order_id },
        "polymarket: taker trade not linked to a posted order id — fill may not reconcile",
      );
    }
    return {
      externalOrderId: t.taker_order_id,
      clientOrderId: this.ourOrders.get(t.taker_order_id) ?? null,
      assetId: t.asset_id,
      outcome: t.outcome,
      side: t.side,
      size: t.size,
      price: t.price,
      feeRateBps: t.fee_rate_bps,
    };
  }
}

/** Our side of a trade — which order it fills and that order's own fill terms. */
interface OurLeg {
  externalOrderId: string;
  clientOrderId: string | null;
  assetId: string;
  outcome: string;
  side: ClobSide;
  size: string;
  price: string;
  feeRateBps: string;
}

/** True for a user-channel `trade` event (vs `order` events and control frames).
 * The channel tags trades via `event_type: "trade"` (older payloads use
 * `type: "TRADE"`); accept either. */
function isTradeEvent(ev: unknown): ev is Record<string, unknown> {
  if (typeof ev !== "object" || ev === null) return false;
  const tag = (ev as Record<string, unknown>).event_type ?? (ev as Record<string, unknown>).type;
  return typeof tag === "string" && tag.toLowerCase() === "trade";
}

/** Normalize a user-channel trade event into the REST `Trade` shape our
 * reconciliation logic expects. The only field that differs is the match time
 * (`matchtime` on the WS payload vs `match_time` on REST). */
function normalizeUserTrade(ev: Record<string, unknown>): Trade {
  const matchTime = ev.match_time ?? ev.matchtime ?? ev.timestamp ?? "0";
  return { ...ev, match_time: matchTime } as unknown as Trade;
}

/** Map a Polymarket order status string to our post-ack status. */
function mapAckStatus(status: string | undefined): Extract<OrderStatus, "open" | "filled"> {
  return status === "matched" ? "filled" : "open";
}

/** The opposite book side — a maker fills against the taker's side. */
function oppositeSide(side: ClobSide): ClobSide {
  return side === ClobSide.BUY ? ClobSide.SELL : ClobSide.BUY;
}

function normalizeOutcome(raw: string): Outcome {
  return raw.trim().toUpperCase() === "NO" ? "NO" : "YES";
}

/** `match_time` is epoch seconds (string). Fall back to `fallback` if unparseable. */
function parseMatchTime(raw: string, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : fallback;
}
