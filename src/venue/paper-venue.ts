import Decimal from "decimal.js";
import type { Outcome, Side, Venue } from "../domain/types.js";
import type { Logger } from "../logger.js";
import type {
  FillListener,
  OrderRef,
  PlaceOrderAck,
  PlaceOrderCommand,
  VenueFill,
  VenueOpenOrder,
  VenueService,
} from "./types.js";

export interface PaperVenueOptions {
  /** Injectable clock (epoch ms) for deterministic tests. */
  now?: () => number;
  /** Defer synthetic-fill emission so a placement's ack is processed first.
   * Defaults to `queueMicrotask`; tests can run fills synchronously. */
  schedule?: (fn: () => void) => void;
  /** If false, orders are acked but never synthetically filled (models a resting
   * order that never crosses). Defaults to true — marketable taker legs fill. */
  autoFill?: boolean;
}

/**
 * Dry-run venue. Accepts every order, then synthesizes a full fill at the limit
 * price so the paper path exercises the whole cycle — placement → ack → fill →
 * reconciliation → persisted `Order`/`Fill` — without touching a real venue or
 * needing credentials.
 *
 * This is the default whenever `EXECUTION_ENABLED` is off or a strategy config is
 * `dryRun`. The live `PolymarketVenue`/`KalshiVenue` implement the same interface
 * for the armed path.
 */
export class PaperVenue implements VenueService {
  private readonly listeners = new Set<FillListener>();
  private readonly now: () => number;
  private readonly schedule: (fn: () => void) => void;
  private readonly autoFill: boolean;
  private seq = 0;

  constructor(
    readonly venue: Venue,
    private readonly logger: Logger,
    opts: PaperVenueOptions = {},
  ) {
    this.now = opts.now ?? (() => Date.now());
    this.schedule = opts.schedule ?? queueMicrotask;
    this.autoFill = opts.autoFill ?? true;
  }

  async placeOrder(cmd: PlaceOrderCommand): Promise<PlaceOrderAck> {
    const externalOrderId = `paper-${cmd.clientOrderId}`;
    this.logger.info(
      { venue: this.venue, clientOrderId: cmd.clientOrderId, cmd },
      "[paper] order accepted (nothing sent to a venue)",
    );
    if (this.autoFill) {
      // Emit the fill after the caller has processed this ack, mirroring a real
      // venue that acks first and streams the fill moments later.
      this.schedule(() => this.emitFill(cmd, externalOrderId));
    }
    return {
      clientOrderId: cmd.clientOrderId,
      externalOrderId,
      status: "open",
      metadata: { paper: true, command: { ...cmd } },
    };
  }

  async cancelOrder(ref: OrderRef): Promise<void> {
    this.logger.info(
      { venue: this.venue, clientOrderId: ref.clientOrderId },
      "[paper] cancel (no-op)",
    );
  }

  /** Paper orders auto-fill (or are rejected) synchronously — nothing ever rests
   * at a "venue", so there is nothing to reconcile at startup. */
  async openOrders(): Promise<VenueOpenOrder[]> {
    return [];
  }

  onFill(listener: FillListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Dry-run has unlimited paper money: `null` tells executors not to clamp. */
  availableBalance(): string | null {
    return null;
  }

  /** Paper balance never changes; nothing to notify. */
  onBalanceChange(): () => void {
    return () => {};
  }

  async start(): Promise<void> {}

  async close(): Promise<void> {
    this.listeners.clear();
  }

  status(): string {
    return "paper";
  }

  private emitFill(cmd: PlaceOrderCommand, externalOrderId: string): void {
    // Marketable paper fill: the whole size at the requested limit price.
    const price = cmd.limitPrice ?? "0";
    const fill: VenueFill = {
      venue: this.venue,
      externalTradeId: `paper-trade-${this.venue}-${++this.seq}`,
      clientOrderId: cmd.clientOrderId,
      externalOrderId,
      marketKey: cmd.marketKey,
      outcome: cmd.outcome as Outcome,
      side: cmd.side as Side,
      price: new Decimal(price).toString(),
      size: cmd.size,
      fee: "0",
      filledAt: this.now(),
      metadata: { paper: true, synthetic: true },
    };
    for (const listener of this.listeners) {
      try {
        listener(fill);
      } catch (err) {
        this.logger.error({ err, venue: this.venue }, "[paper] fill listener threw");
      }
    }
  }
}
