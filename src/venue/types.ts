import type {
  OrderStatus,
  OrderType,
  Outcome,
  Side,
  TimeInForce,
  Venue,
} from "../domain/types.js";

/**
 * Venue services (`src/venue`) are the only components that talk to the trading
 * venues' *private, authenticated* APIs. They expose two responsibilities behind
 * one interface per venue:
 *
 * - **Order port** — place/cancel orders, keyed by an executor-generated
 *   `clientOrderId` for idempotency.
 * - **User-trades provider** — stream *this account's* fills (the execution
 *   feedback loop). This is entirely separate from the public order-book streams
 *   the data plugins serve over gRPC.
 *
 * Order-book data never flows through here, and this layer never makes trading
 * *decisions* — it only carries out an executor's placements and reports fills.
 */

/** A single order the executor asks a venue to place. `marketKey` is already the
 * venue-native identifier (Polymarket tokenId, Kalshi marketTicker) — the
 * executor resolves a pair's conditionId + outcome to a tokenId before calling.
 * All money fields are decimal-safe strings. */
export interface PlaceOrderCommand {
  /** Executor idempotency key; echoed back on the ack and (when possible) fills. */
  clientOrderId: string;
  /** The venue this command targets (self-describing; each `VenueService` also
   * knows its own venue). */
  venue: Venue;
  marketKey: string;
  outcome: Outcome;
  side: Side;
  orderType: OrderType;
  /**
   * How long the order may live. The *caller* decides — a venue must never infer
   * it from `orderType` (a limit order is `ioc` for an arb leg and `gtc` for a
   * maker quote) nor silently impose one, since resting an order the caller
   * meant to be immediate leaves unhedged size on the book.
   */
  timeInForce: TimeInForce;
  /** Required for `limit`; the marketable worst price to cross. Null for market. */
  limitPrice: string | null;
  size: string;
}

/** A venue's synchronous acknowledgement of a placement attempt. The definitive
 * fill state arrives asynchronously via the user-trades feed. */
export interface PlaceOrderAck {
  clientOrderId: string;
  /** Venue order id once accepted; null if the venue rejected outright. */
  externalOrderId: string | null;
  /** Post-ack status: `open` (resting/accepted), `filled` (immediate taker
   * fill), or `rejected`. `pending`/`partial` are reconciled from fills. */
  status: Extract<OrderStatus, "open" | "filled" | "rejected">;
  /** Human-readable reason when `status === "rejected"`. */
  error?: string;
  /** Exact venue response fields (verbatim), persisted to `Order.metadata`. */
  metadata?: Record<string, unknown>;
}

/** A reference to a live order, enough to cancel it at the venue. */
export interface OrderRef {
  clientOrderId: string;
  externalOrderId: string | null;
}

/** One fill from this account's user-trades feed. Money fields are decimal
 * strings. `clientOrderId`/`externalOrderId` link it back to an order the
 * executor placed; a venue that can't echo the client id leaves it null and the
 * executor matches on `externalOrderId`. */
export interface VenueFill {
  venue: Venue;
  /** Venue trade id — the dedupe key across replayed streams. */
  externalTradeId: string;
  clientOrderId: string | null;
  externalOrderId: string | null;
  marketKey: string;
  outcome: Outcome;
  side: Side;
  price: string;
  size: string;
  /** Venue fee charged on this fill. */
  fee: string;
  /** Fill time (epoch ms). */
  filledAt: number;
  /** Exact venue trade fields (verbatim), persisted to `Fill.metadata`. */
  metadata?: Record<string, unknown>;
}

/**
 * One resting order the venue currently reports as open for this account, read
 * back at startup for reconciliation. Because every strategy leg is placed
 * IOC/FAK (it fills or is dropped, never rests), any order the venue still
 * reports open at boot is an anomaly — a leftover from a previous process that
 * the executor lost track of across the restart. Money fields are decimal
 * strings. `clientOrderId` is populated when the venue echoes our idempotency
 * key (or we can resolve it from the venue id); otherwise null.
 */
export interface VenueOpenOrder {
  venue: Venue;
  externalOrderId: string;
  clientOrderId: string | null;
  marketKey: string;
  outcome: Outcome;
  side: Side;
  limitPrice: string | null;
  requestedSize: string;
  filledSize: string;
  /** Exact venue payload (verbatim), for logging/debugging on reconciliation. */
  raw?: Record<string, unknown>;
}

export type FillListener = (fill: VenueFill) => void;

/**
 * A view of one venue's spendable balance. `fetched` is the last REST poll;
 * `available` is that minus fills realized since (see `BalanceTracker`). Both are
 * decimal-dollar strings.
 */
export interface BalanceSnapshot {
  venue: Venue;
  fetched: string;
  available: string;
}

export type BalanceListener = (snapshot: BalanceSnapshot) => void;

/**
 * One venue's order port + user-trades provider. Implemented by `PaperVenue`
 * (dry-run) and the live `PolymarketVenue` / `KalshiVenue`. Consumers depend on
 * this interface so tests inject fakes and the runtime swaps paper for live
 * purely by construction.
 */
export interface VenueService {
  readonly venue: Venue;
  /** Place one order. Rejects (throws) only on transport/unknown failure; a
   * venue-level rejection comes back as `status: "rejected"` so the executor can
   * treat it as a definite (non-naked) outcome. */
  placeOrder(cmd: PlaceOrderCommand): Promise<PlaceOrderAck>;
  /** Cancel one order. Idempotent: cancelling an unknown/already-done order is a
   * no-op, never a throw. */
  cancelOrder(ref: OrderRef): Promise<void>;
  /** This account's currently-open (resting) orders at the venue. Queried once
   * at startup for order reconciliation (see `StartupReconciler`). Rejects
   * (throws) on transport/unknown failure so the reconciler can fail loud rather
   * than assume a flat book it never confirmed. */
  openOrders(): Promise<VenueOpenOrder[]>;
  /** Subscribe to this account's fills; returns an unsubscribe function. */
  onFill(listener: FillListener): () => void;
  /**
   * Latest approximate spendable balance in quote-currency dollars (decimal
   * string), or `null` when the venue does not constrain size — paper venues, and
   * any live venue with balance tracking disabled. A live venue with tracking on
   * returns `"0"` until its first poll lands, so an executor fails closed on an
   * unknown balance rather than over-placing. Executors clamp order size to this.
   */
  availableBalance(): string | null;
  /**
   * Subscribe to approximate-balance changes — a fresh poll or a realized-fill
   * decrement. Returns an unsubscribe function. A no-op (returns a no-op
   * unsubscribe) on venues that don't track balance.
   */
  onBalanceChange(listener: BalanceListener): () => void;
  /** Begin streaming fills. Idempotent. */
  start(): Promise<void>;
  /** Stop streams and release resources. Idempotent. */
  close(): Promise<void>;
  /** Health of the fill feed: live venues report their WebSocket connection
   * state (`connected`/`reconnecting`/`disconnected`); `PaperVenue` reports
   * `paper`. Surfaced via `/healthz`. */
  status(): string;
}

/** Both venues' services, addressable by `Venue`. */
export interface VenueServices {
  readonly polymarket: VenueService;
  readonly kalshi: VenueService;
  get(venue: Venue): VenueService;
  start(): Promise<void>;
  close(): Promise<void>;
}

/** Bundle two venue services into a `VenueServices` addressable by venue. */
export function venueServices(
  polymarket: VenueService,
  kalshi: VenueService,
): VenueServices {
  return {
    polymarket,
    kalshi,
    get: (venue) => (venue === "polymarket" ? polymarket : kalshi),
    start: async () => {
      await Promise.all([polymarket.start(), kalshi.start()]);
    },
    close: async () => {
      await Promise.all([polymarket.close(), kalshi.close()]);
    },
  };
}

/**
 * The executor's in-memory view of one order it placed, reconciled from acks and
 * fills. The venue is the source of truth; this is a mirror keyed by
 * `clientOrderId`. Also mirrored to the `orders` table.
 */
export interface OpenOrderState {
  clientOrderId: string;
  externalOrderId: string | null;
  venue: Venue;
  marketKey: string;
  outcome: Outcome;
  side: Side;
  limitPrice: string | null;
  requestedSize: string;
  filledSize: string;
  status: OrderStatus;
}
