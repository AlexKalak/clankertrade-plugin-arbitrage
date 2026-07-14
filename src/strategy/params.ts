import { z } from "zod";
import type { StrategyType } from "../domain/types.js";
import { offsetBettingParamsSchema } from "./offset-params.js";

/**
 * Type-specific `StrategyConfig.params` contracts. The HTTP create/update
 * schemas accept `params` as an open bag (the shape depends on `type`); the
 * strategy service validates it against the right schema below so bad params are
 * rejected at the API instead of silently failing when the runtime tries to
 * start the strategy.
 */

/**
 * What the executor does when it ends up holding one leg of an arb but not the
 * other (a "naked leg" — an unhedged directional position it never intended).
 * Both policies first unwind the live leg toward flat; they differ on whether
 * the strategy keeps trading afterward:
 * - `halt` (default) — stop the strategy and alert; a human looks before it
 *   trades again. Safest.
 * - `unwind` — flatten and keep running, so a transient venue rejection doesn't
 *   take the strategy offline. Riskier if the cause is persistent.
 *
 * A `retry`/complete-the-missing-leg policy is deliberately out of scope (it
 * chases a moved market and needs real re-quote logic — see ROADMAP M7).
 */
export const NAKED_LEG_POLICIES = ["halt", "unwind"] as const;
export type NakedLegPolicy = (typeof NAKED_LEG_POLICIES)[number];
export const DEFAULT_NAKED_LEG_POLICY: NakedLegPolicy = "halt";

/**
 * Which of the two cross-venue arbitrage directions the detector evaluates.
 * Fields are named after the Polymarket outcome bought — orientation-independent
 * (the Kalshi leg flips with `orientation`, the Polymarket leg does not):
 * - `polymarketYes` — Direction 1: buy Polymarket-YES + Kalshi "event-doesn't".
 * - `polymarketNo`  — Direction 2: buy Polymarket-NO  + Kalshi "event-happens".
 * A missing key (or a missing `directions` object entirely) means enabled, so
 * existing configs keep evaluating both directions. Disabling *both* is rejected
 * below — a strategy that can never act is almost certainly a mistake.
 */
export const directionsSchema = z.object({
  polymarketYes: z.boolean().optional(),
  polymarketNo: z.boolean().optional(),
});

export type Directions = z.infer<typeof directionsSchema>;

/** Arbitrage knobs. All optional; absent fields fall back to app-level defaults.
 * `minNetEdge` stays a decimal string (never parsed to number). */
export const arbitrageParamsSchema = z
  .object({
    minNetEdge: z
      .string()
      .regex(/^-?\d+(\.\d+)?$/, "must be a decimal string")
      .optional(),
    freshnessMaxAgeMs: z.number().int().positive().optional(),
    nakedLegPolicy: z.enum(NAKED_LEG_POLICIES).optional(),
    directions: directionsSchema.optional(),
  })
  .passthrough()
  .refine(
    (p) =>
      (p.directions?.polymarketYes ?? true) ||
      (p.directions?.polymarketNo ?? true),
    { message: "at least one direction must be enabled", path: ["directions"] },
  );

export type ArbitrageParams = z.infer<typeof arbitrageParamsSchema>;

/** The params schema for a strategy type, or `null` if that type has no params
 * contract yet (e.g. `market_making`). */
export function strategyParamsSchema(type: StrategyType): z.ZodTypeAny | null {
  switch (type) {
    case "arbitrage":
      return arbitrageParamsSchema;
    case "offset_betting":
      return offsetBettingParamsSchema;
    case "market_making":
      return null;
  }
}
