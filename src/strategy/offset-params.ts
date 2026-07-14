import { z } from "zod";
import { OUTCOMES, VENUES } from "../domain/types.js";

// Inlined rather than imported from `./params.js`: `params.ts` imports this
// module for `strategyParamsSchema`, so importing back would form a cycle that
// leaves the constant undefined when this schema is built at module init.
const NAKED_LEG_POLICIES = ["halt", "unwind"] as const;

/**
 * `StrategyConfig.params` contract for an `offset_betting` strategy.
 *
 * The strategy observes one side of a market on `observingVenue` and rests a
 * passive bid for the equivalent claim on the *other* venue (the making venue is
 * derived, not configured — a pair has exactly two venues). `minEdge` is the
 * offset below the observed price and, when the market is stable, the realized
 * per-share edge. Position sizing is bounded by the config's
 * `minPositionSize`/`maxPositionSize`/`maxNotional` columns, not by params.
 *
 * To observe the *other* side too, create a second `offset_betting` config for
 * the same pair with the opposite `observingMarketSide` (each config owns one
 * resting quote).
 */
export const offsetBettingParamsSchema = z
  .object({
    /** Which venue's book we read to derive the offset. */
    observingVenue: z.enum(VENUES),
    /** Which outcome on the observing venue we watch (its bids drive the offset
     * and the size walk). The maker leg buys the equivalent claim on the making
     * venue; the hedge buys the *opposite* outcome on the observing venue. */
    observingMarketSide: z.enum(OUTCOMES),
    /** The offset below the observed price, decimal string (e.g. "0.05"). Kept a
     * string so it stays exact through `decimal.js`; never parsed to number. */
    minEdge: z.string().regex(/^\d+(\.\d+)?$/, "must be a non-negative decimal string"),
    /** Reject the observed book if older than this (ms). Falls back to a default. */
    freshnessMaxAgeMs: z.number().int().positive().optional(),
    /** What to do if a maker fill can't be hedged (see `NakedLegPolicy`). v0
     * always halts on an unhedgeable residual regardless; accepted for forward
     * compatibility. */
    nakedLegPolicy: z.enum(NAKED_LEG_POLICIES).optional(),
  })
  .passthrough();

export type OffsetBettingParams = z.infer<typeof offsetBettingParamsSchema>;
