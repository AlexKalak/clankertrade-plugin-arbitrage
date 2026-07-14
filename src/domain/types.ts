/**
 * Shared domain enums, expressed as string-literal unions with a companion
 * value array (the array feeds TypeORM `enum` columns; the union types the
 * fields). These are the vocabulary used across entities, repositories, and —
 * later — strategies, so they live in `domain/` rather than in any one entity.
 */

/** How a pair's Polymarket-YES maps to the Kalshi book. `inverted` means the
 * detector compares Polymarket-YES against Kalshi-NO. */
export const ORIENTATIONS = ["aligned", "inverted"] as const;
export type Orientation = (typeof ORIENTATIONS)[number];

export const STRATEGY_TYPES = [
  "arbitrage",
  "market_making",
  "offset_betting",
] as const;
export type StrategyType = (typeof STRATEGY_TYPES)[number];

export const VENUES = ["polymarket", "kalshi"] as const;
export type Venue = (typeof VENUES)[number];

export const OUTCOMES = ["YES", "NO"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const SIDES = ["buy", "sell"] as const;
export type Side = (typeof SIDES)[number];

export const ORDER_TYPES = ["limit", "market"] as const;
export type OrderType = (typeof ORDER_TYPES)[number];

/**
 * How long an order may live at the venue. Orthogonal to `OrderType`: that says
 * how the price is interpreted, this says whether the order may rest on the
 * book. A limit order can be any of the three.
 *
 * - `ioc` — cross what you can right now, cancel the rest. Partial fills OK.
 *   Every arbitrage leg is `ioc`: it must not rest, or the other leg's hedge
 *   goes stale while it waits.
 * - `fok` — cross the whole size right now or nothing at all. No partials.
 * - `gtc` — rest on the book until filled or cancelled. What a maker quote wants.
 *
 * Venue vocabulary differs: Kalshi calls this `time_in_force`
 * (`immediate_or_cancel`/`fill_or_kill`/`good_till_canceled`), Polymarket calls
 * it `OrderType` (`FAK`/`FOK`/`GTC`). Each venue service translates.
 */
export const TIMES_IN_FORCE = ["ioc", "fok", "gtc"] as const;
export type TimeInForce = (typeof TIMES_IN_FORCE)[number];

export const ORDER_STATUSES = [
  "pending",
  "open",
  "partial",
  "filled",
  "cancelled",
  "rejected",
  "error",
  // A cancel we requested that the venue did not confirm. The leg may still be
  // live at the venue, so it is treated as a *working* status (see
  // `LIVE_STATUSES`) and never reported as flat. It always escalates to a halt.
  "cancel_failed",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
