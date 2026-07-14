/**
 * A hard cap on how many arbs the process may ever place, shared by every
 * executor in the process. It is a blunt fence for live-testing an unproven
 * strategy: with a budget of 1, the process places exactly one arb and then
 * places nothing more until it is restarted, no matter how many strategies run
 * or how many edges the detector sees.
 *
 * This is deliberately *not* a rate limit and *not* per-strategy. It sits above
 * the per-strategy caps (`maxPositionSize`/`maxNotional`) and the one-arb-in-
 * flight fence: those bound a single arb's size, this bounds how many arbs the
 * process can ever emit.
 *
 * A consumed unit is **never refunded** — not on a rejected leg, not on a leg
 * that failed to place. The budget counts placement *attempts* that reached a
 * venue, because the failure mode it guards against (a bad detector spraying
 * orders) looks identical to a run of failed placements.
 */
export interface PlacementBudget {
  /** Claim one arb. Returns false when the budget is exhausted. Synchronous and
   * atomic by virtue of the single-threaded event loop: callers must claim
   * before their first `await`, so two executors can never claim the same unit. */
  tryConsume(): boolean;
  /** Arbs still available, or `Infinity` when unlimited. Observability only. */
  remaining(): number;
}

/** Counts down from `limit` and stops. */
class CountingBudget implements PlacementBudget {
  private used = 0;

  constructor(private readonly limit: number) {}

  tryConsume(): boolean {
    if (this.used >= this.limit) return false;
    this.used += 1;
    return true;
  }

  remaining(): number {
    return Math.max(0, this.limit - this.used);
  }
}

/** No fence. What a mature strategy runs with. */
class UnlimitedBudget implements PlacementBudget {
  tryConsume(): boolean {
    return true;
  }
  remaining(): number {
    return Infinity;
  }
}

/**
 * Build the process-wide budget. `limit <= 0` means unlimited; any positive
 * value caps the process at that many arbs. Construct exactly once at boot and
 * inject the same instance into every executor — a per-executor budget would
 * let N strategies place N arbs.
 */
export function createPlacementBudget(limit: number): PlacementBudget {
  return limit > 0 ? new CountingBudget(limit) : new UnlimitedBudget();
}
