import { Decimal } from "decimal.js";

/**
 * Per-share (per-contract) taker fee as a pure function of fill price in [0,1].
 *
 * The detector needs fees that are linear in size so the *marginal* net edge at
 * each book level is well defined and size-independent — that is what makes the
 * depth walk exact and exhaustively testable. Venue fee schedules that round per
 * order (e.g. Kalshi's per-order cent rounding) are an execution/reconciliation
 * detail handled downstream by the executor (M6), not by the edge math here.
 */
export interface FeeModel {
  /** Fee charged per share filled at `price`. */
  perShareFee(price: Decimal): Decimal;
}

/** No fee — the default until a venue fee is configured. */
export class ZeroFeeModel implements FeeModel {
  perShareFee(_price: Decimal): Decimal {
    return new Decimal(0);
  }
}

/**
 * Notional-proportional fee in basis points: `fee = price * bps / 10000` per
 * share. Models Polymarket's taker fee (fee on notional). `bps = 0` ⇒ no fee.
 */
export class BpsFeeModel implements FeeModel {
  private readonly rate: Decimal;

  constructor(bps: number) {
    if (!Number.isFinite(bps) || bps < 0) {
      throw new Error(`invalid fee bps: ${bps}`);
    }
    this.rate = new Decimal(bps).div(10000);
  }

  perShareFee(price: Decimal): Decimal {
    return price.times(this.rate);
  }
}

/**
 * Kalshi's trading fee, per contract: `rate * price * (1 - price)`. The standard
 * general rate is 0.07. Peaks at price 0.5 and vanishes at the extremes, matching
 * Kalshi's published schedule (minus its per-order cent rounding — see `FeeModel`).
 */
export class KalshiFeeModel implements FeeModel {
  private readonly rate: Decimal;

  constructor(rate: number | string = 0.07) {
    const r = new Decimal(rate);
    if (!r.isFinite() || r.isNegative()) {
      throw new Error(`invalid Kalshi fee rate: ${String(rate)}`);
    }
    this.rate = r;
  }

  perShareFee(price: Decimal): Decimal {
    return this.rate.times(price).times(new Decimal(1).minus(price));
  }
}
