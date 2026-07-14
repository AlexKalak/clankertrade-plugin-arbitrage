import { Decimal } from "decimal.js";
import type {
  DetectionReason,
  DetectionResult,
  TargetLeg,
} from "../domain/detection.js";
import type { NormalizedBook, PriceLevel } from "../domain/normalized-book.js";
import type { Orientation, Outcome, Venue } from "../domain/types.js";
import { ZeroFeeModel, type FeeModel } from "./fees.js";

/** The four books a pair can present; any may be absent until it first ticks. */
export interface PairBooks {
  polymarketYes?: NormalizedBook;
  polymarketNo?: NormalizedBook;
  kalshiYes?: NormalizedBook;
  kalshiNo?: NormalizedBook;
}

/** Everything the pure detector needs for one evaluation. No I/O. */
export interface DetectionInput {
  strategyId: string;
  marketPairId: string;
  orientation: Orientation;
  books: PairBooks;
  /** Evaluation time (epoch ms); freshness is measured against this. */
  now: number;
}

/** Construction-time knobs. Fee models default to zero-fee. */
export interface ArbitrageDetectorConfig {
  /** Minimum per-share net edge to emit `arb_edge` (decimal string). */
  minNetEdge: string;
  /** Reject a direction whose either book is older than this (ms). */
  freshnessMaxAgeMs: number;
  polymarketFee?: FeeModel;
  kalshiFee?: FeeModel;
  /** Which cross-venue directions to evaluate, keyed by the Polymarket outcome
   * bought. A missing key (or missing object) means enabled. */
  directions?: { polymarketYes?: boolean; polymarketNo?: boolean };
}

/** Pure cross-venue edge detector. `detect` is a total function of its input. */
export interface Detector {
  detect(input: DetectionInput): DetectionResult;
}

/** A concrete "buy both complementary claims" candidate before evaluation. */
interface Direction {
  polymarket: { book: NormalizedBook; outcome: Outcome };
  kalshi: { book: NormalizedBook; outcome: Outcome };
}

const KALSHI_VENUE: Venue = "kalshi";
const POLYMARKET_VENUE: Venue = "polymarket";
const ONE = new Decimal(1);

/**
 * Cross-venue arbitrage detector.
 *
 * A binary event's "YES" claim pays $1 iff the event happens; its "NO" claim
 * pays $1 iff it doesn't. Buying one of each — on *opposite* venues — locks a
 * $1 payout regardless of outcome, so whenever the two asks sum to less than $1
 * the difference is risk-free edge. `orientation` fixes which Kalshi side maps
 * to Polymarket-NO (`inverted` ⇒ Kalshi-YES ≙ Polymarket-NO).
 *
 * Two cross-venue directions exist; the detector evaluates both and reports the
 * richer one:
 *   1. buy Polymarket-YES  + buy Kalshi "event-doesn't-happen"
 *   2. buy Polymarket-NO   + buy Kalshi "event-happens"
 */
export class ArbitrageDetector implements Detector {
  private readonly minNetEdge: Decimal;
  private readonly freshnessMaxAgeMs: number;
  private readonly polymarketFee: FeeModel;
  private readonly kalshiFee: FeeModel;
  private readonly directionPmYes: boolean;
  private readonly directionPmNo: boolean;

  constructor(cfg: ArbitrageDetectorConfig) {
    this.minNetEdge = new Decimal(cfg.minNetEdge);
    this.freshnessMaxAgeMs = cfg.freshnessMaxAgeMs;
    this.polymarketFee = cfg.polymarketFee ?? new ZeroFeeModel();
    this.kalshiFee = cfg.kalshiFee ?? new ZeroFeeModel();
    this.directionPmYes = cfg.directions?.polymarketYes ?? true;
    this.directionPmNo = cfg.directions?.polymarketNo ?? true;
  }

  detect(input: DetectionInput): DetectionResult {
    const { books, orientation } = input;

    // Kalshi leg per direction depends on orientation. "event-happens" is the
    // claim that pays $1 when the real-world event occurs (== Polymarket-YES).
    const kalshiEventHappens: Outcome = orientation === "inverted" ? "NO" : "YES";
    const kalshiEventDoesnt: Outcome = orientation === "inverted" ? "YES" : "NO";

    const directions: Direction[] = [];
    // Direction 1: Polymarket-YES + Kalshi "event-doesn't-happen".
    if (this.directionPmYes) {
      const d1 = buildDirection(
        books.polymarketYes,
        "YES",
        kalshiBook(books, kalshiEventDoesnt),
        kalshiEventDoesnt,
      );
      if (d1) directions.push(d1);
    }
    // Direction 2: Polymarket-NO + Kalshi "event-happens".
    if (this.directionPmNo) {
      const d2 = buildDirection(
        books.polymarketNo,
        "NO",
        kalshiBook(books, kalshiEventHappens),
        kalshiEventHappens,
      );
      if (d2) directions.push(d2);
    }

    if (directions.length === 0) {
      return this.noEdge(input, "no_book", null, null, ZERO, ZERO);
    }

    const evaluated = directions.map((d) => ({
      direction: d,
      topGross: this.topGrossEdge(d),
      topNet: this.topNetEdge(d),
      fresh:
        !this.isStale(d.polymarket.book, input.now) &&
        !this.isStale(d.kalshi.book, input.now),
    }));

    // Prefer fresh directions; a stale book can't back a live arb. Only when
    // every viable direction is stale do we report `stale`.
    const fresh = evaluated.filter((e) => e.fresh);
    const pool = fresh.length > 0 ? fresh : evaluated;
    pool.sort((a, b) => b.topNet.comparedTo(a.topNet));
    const best = pool[0]!;
    const { direction, topGross, topNet } = best;

    const pmTs = direction.polymarket.book.sourceTimestamp;
    const kTs = direction.kalshi.book.sourceTimestamp;

    if (fresh.length === 0) {
      return this.noEdge(input, "stale", pmTs, kTs, topGross, topNet);
    }

    if (topNet.lessThan(this.minNetEdge)) {
      const reason: DetectionReason = topNet.greaterThan(0)
        ? "below_min_edge"
        : "unprofitable";
      return this.noEdge(input, reason, pmTs, kTs, topGross, topNet);
    }

    // Actionable: walk both books to the depth that still clears min net edge.
    const walk = this.walk(direction);
    const legs: TargetLeg[] = [
      {
        venue: POLYMARKET_VENUE,
        marketKey: direction.polymarket.book.marketKey,
        outcome: direction.polymarket.outcome,
        side: "buy",
        price: walk.polymarketLimit.toString(),
        size: walk.size.toString(),
      },
      {
        venue: KALSHI_VENUE,
        marketKey: direction.kalshi.book.marketKey,
        outcome: direction.kalshi.outcome,
        side: "buy",
        price: walk.kalshiLimit.toString(),
        size: walk.size.toString(),
      },
    ];

    return {
      strategyId: input.strategyId,
      marketPairId: input.marketPairId,
      kind: "arb_edge",
      legs,
      grossEdge: topGross.toString(),
      netEdge: topNet.toString(),
      maxSize: walk.size.toString(),
      bookSourceTimestamps: { polymarket: pmTs, kalshi: kTs },
      at: input.now,
    };
  }

  /** Top-of-book gross edge: `1 - bestAsk_pm - bestAsk_kalshi`. */
  private topGrossEdge(d: Direction): Decimal {
    const pm = bestAsk(d.polymarket.book)!;
    const k = bestAsk(d.kalshi.book)!;
    return ONE.minus(pm.price).minus(k.price);
  }

  /** Top-of-book net edge: gross minus per-share fee on each leg. */
  private topNetEdge(d: Direction): Decimal {
    const pm = bestAsk(d.polymarket.book)!;
    const k = bestAsk(d.kalshi.book)!;
    const fee = this.polymarketFee
      .perShareFee(pm.price)
      .plus(this.kalshiFee.perShareFee(k.price));
    return ONE.minus(pm.price).minus(k.price).minus(fee);
  }

  private isStale(book: NormalizedBook, now: number): boolean {
    return now - book.receivedAt > this.freshnessMaxAgeMs;
  }

  /**
   * Walk both ask books share-for-share, consuming depth while the *marginal*
   * net edge at the current pair of levels stays >= `minNetEdge`. Returns the
   * total executable size and the worst (last) price crossed on each leg —
   * exactly the marketable-limit price that would fill that whole size.
   */
  private walk(d: Direction): {
    size: Decimal;
    polymarketLimit: Decimal;
    kalshiLimit: Decimal;
  } {
    const pmAsks = d.polymarket.book.asks;
    const kAsks = d.kalshi.book.asks;

    let i = 0;
    let j = 0;
    let remPm = new Decimal(pmAsks[0]!.size);
    let remK = new Decimal(kAsks[0]!.size);
    let size = new Decimal(0);
    let pmLimit = new Decimal(pmAsks[0]!.price);
    let kLimit = new Decimal(kAsks[0]!.price);

    while (i < pmAsks.length && j < kAsks.length) {
      const pmPrice = new Decimal(pmAsks[i]!.price);
      const kPrice = new Decimal(kAsks[j]!.price);
      const fee = this.polymarketFee
        .perShareFee(pmPrice)
        .plus(this.kalshiFee.perShareFee(kPrice));
      const marginalNet = ONE.minus(pmPrice).minus(kPrice).minus(fee);
      if (marginalNet.lessThan(this.minNetEdge)) break;

      const take = Decimal.min(remPm, remK);
      size = size.plus(take);
      pmLimit = pmPrice;
      kLimit = kPrice;

      remPm = remPm.minus(take);
      remK = remK.minus(take);
      if (remPm.isZero()) {
        i += 1;
        if (i < pmAsks.length) remPm = new Decimal(pmAsks[i]!.size);
      }
      if (remK.isZero()) {
        j += 1;
        if (j < kAsks.length) remK = new Decimal(kAsks[j]!.size);
      }
    }

    return { size, polymarketLimit: pmLimit, kalshiLimit: kLimit };
  }

  private noEdge(
    input: DetectionInput,
    reason: DetectionReason,
    pmTs: string | null,
    kTs: string | null,
    gross: Decimal,
    net: Decimal,
  ): DetectionResult {
    return {
      strategyId: input.strategyId,
      marketPairId: input.marketPairId,
      kind: "no_edge",
      reason,
      legs: [],
      grossEdge: gross.toString(),
      netEdge: net.toString(),
      maxSize: "0",
      bookSourceTimestamps: { polymarket: pmTs, kalshi: kTs },
      at: input.now,
    };
  }
}

const ZERO = new Decimal(0);

/** The Kalshi book for an outcome — Kalshi keys YES/NO under one ticker. */
function kalshiBook(books: PairBooks, outcome: Outcome): NormalizedBook | undefined {
  return outcome === "YES" ? books.kalshiYes : books.kalshiNo;
}

/** Best (first) ask level, or `undefined` if the book has no asks. */
function bestAsk(book: NormalizedBook): { price: Decimal } | undefined {
  const top: PriceLevel | undefined = book.asks[0];
  return top ? { price: new Decimal(top.price) } : undefined;
}

/** Assemble a direction only if both legs have a usable (non-empty ask) book. */
function buildDirection(
  pmBook: NormalizedBook | undefined,
  pmOutcome: Outcome,
  kBook: NormalizedBook | undefined,
  kOutcome: Outcome,
): Direction | null {
  if (!pmBook || !kBook) return null;
  if (!bestAsk(pmBook) || !bestAsk(kBook)) return null;
  return {
    polymarket: { book: pmBook, outcome: pmOutcome },
    kalshi: { book: kBook, outcome: kOutcome },
  };
}
