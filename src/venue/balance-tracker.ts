import Decimal from "decimal.js";
import type { Venue } from "../domain/types.js";
import type { Logger } from "../logger.js";
import type { BalanceListener, BalanceSnapshot, VenueFill } from "./types.js";

export interface BalanceTrackerOptions {
  venue: Venue;
  /**
   * Fetch this account's spendable collateral from the venue, as a decimal-dollar
   * string (e.g. `"123.45"`). Each venue supplies its own (Polymarket
   * `getBalanceAllowance` in 6-dec base units, Kalshi `/portfolio/balance` in
   * cents) — the tracker only ever sees normalized dollars.
   */
  fetch: () => Promise<string>;
  /** Poll interval in ms. Must be > 0. */
  pollMs: number;
  logger: Logger;
  /** Injectable clock (epoch ms) for deterministic tests. */
  now?: () => number;
}

/** One fill's signed effect on the balance, tagged with when we *observed* it
 * (arrival time, not the venue's `filledAt`) — the boundary a poll reconciles
 * against. */
interface FillDelta {
  observedAt: number;
  delta: Decimal;
}

/**
 * Two-state, poll-plus-decrement view of one venue's spendable balance.
 *
 * There is no balance WebSocket, so the truth (`fetched`) is refreshed by a REST
 * poll every `pollMs`. Between polls, realized fills move the balance faster than
 * the poll can see, so the tracker keeps an **approximation**:
 *
 *   available = fetched + Σ(fills observed since the last poll)
 *
 * A buy is a negative delta (collateral spent), a sell positive. `applyFill` is
 * driven by the venue's *account-wide* fill feed (the same one that reconciles
 * orders), so every strategy sharing the venue sees every strategy's realized
 * spend — only *unfilled* placement intent is invisible across strategies, which
 * is the small, fail-safe window we accept by not reserving at placement time.
 *
 * **Boundary-guarded reset.** Each poll is stamped with the time it *started*.
 * When it returns, fills observed at or before that instant are dropped (the
 * fetched number now reflects them); fills observed *after* it are kept (the poll
 * could not have seen them). This stops approximation drift from accumulating
 * without a poll ever clobbering a fresh fill it predates — the failure mode of a
 * naive `available = fetched` reset.
 *
 * Before the first successful poll `available()` is null; a live venue maps that
 * to `"0"` so trading fails closed on an unknown balance rather than over-placing.
 */
export class BalanceTracker {
  private readonly listeners = new Set<BalanceListener>();
  private readonly now: () => number;
  /** Last polled balance; null until the first successful poll. */
  private fetched: Decimal | null = null;
  /** Fills observed since the poll that produced `fetched`. */
  private recentFills: FillDelta[] = [];
  /** Cached `max(0, fetched + Σ deltas)`; null while `fetched` is null. */
  private availableValue: Decimal | null = null;
  /** Last value we notified listeners with, to fire `onChange` only on a move. */
  private lastNotified: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(private readonly opts: BalanceTrackerOptions) {
    this.now = opts.now ?? (() => Date.now());
  }

  /** Read the approximate spendable balance as a decimal string, or null before
   * the first successful poll. */
  available(): string | null {
    return this.availableValue?.toString() ?? null;
  }

  onChange(listener: BalanceListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Do one blocking poll, then schedule the recurring loop. Idempotent. The
   * initial poll is awaited so a caller can arm trading only once a real balance
   * is known; a failed initial poll leaves `available()` null (→ fail closed). */
  async start(): Promise<void> {
    if (this.stopped || this.timer) return;
    await this.poll();
    this.schedule();
  }

  /** Stop polling and release the timer. Idempotent. */
  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.listeners.clear();
  }

  /**
   * Apply one realized fill: decrement (buy) or increment (sell) the
   * approximation by its collateral effect and notify on the change. Fills are
   * stamped with arrival time so the next poll's boundary reset keeps exactly the
   * ones it could not yet have seen.
   */
  applyFill(fill: VenueFill): void {
    const notional = new Decimal(fill.price).times(fill.size);
    const fee = new Decimal(fill.fee);
    // Buy: pay notional + fee. Sell: receive notional, still pay fee.
    const delta =
      fill.side === "buy" ? notional.plus(fee).negated() : notional.minus(fee);
    this.recentFills.push({ observedAt: this.now(), delta });
    this.recompute();
    this.maybeNotify();
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.poll().finally(() => this.schedule());
    }, this.opts.pollMs);
    // Never keep the process (or a test runner) alive just to poll a balance.
    this.timer.unref?.();
  }

  private async poll(): Promise<void> {
    const startedAt = this.now();
    let raw: string;
    try {
      raw = await this.opts.fetch();
    } catch (err) {
      // Keep the last known balance + approximation; a transient poll failure must
      // not be read as "balance went to zero". Persistent failure keeps trading on
      // a stale (never over-stated by fills) number, which is acceptable.
      this.opts.logger.warn(
        { err, venue: this.opts.venue },
        "balance poll failed — keeping last known balance",
      );
      return;
    }
    if (this.stopped) return;
    this.fetched = new Decimal(raw);
    // Boundary guard: the fetched balance reflects every fill the venue settled
    // before we asked, i.e. anything observed at/before `startedAt`. Drop those;
    // keep fills observed after we started, which the poll could not have seen.
    this.recentFills = this.recentFills.filter((f) => f.observedAt > startedAt);
    this.recompute();
    this.maybeNotify();
  }

  private recompute(): void {
    if (this.fetched === null) {
      this.availableValue = null;
      return;
    }
    const sum = this.recentFills.reduce((acc, f) => acc.plus(f.delta), this.fetched);
    // Balance can't go negative; a would-be-negative approximation just means
    // "nothing spendable".
    this.availableValue = Decimal.max(sum, 0);
  }

  private maybeNotify(): void {
    const value = this.available();
    if (value === null || value === this.lastNotified) return;
    this.lastNotified = value;
    const snapshot: BalanceSnapshot = {
      venue: this.opts.venue,
      fetched: (this.fetched ?? new Decimal(0)).toString(),
      available: value,
    };
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (err) {
        this.opts.logger.error(
          { err, venue: this.opts.venue },
          "balance change listener threw",
        );
      }
    }
  }
}
