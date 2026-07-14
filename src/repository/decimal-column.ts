import type { ColumnOptions, ValueTransformer } from "typeorm";

/**
 * Keeps `numeric` columns decimal-safe. The `pg` driver already returns
 * `numeric` as a string (never a lossy `float`); this transformer makes that
 * contract explicit in both directions so a stray `number` can't sneak into a
 * money column via the entity layer. Prices/sizes stay exact for `decimal.js`.
 */
export const decimalTransformer: ValueTransformer = {
  // Identity on write: `undefined` must stay `undefined` so TypeORM omits the
  // column and any DB default applies; an explicit `null` is still stored.
  to: (value: string | null | undefined): string | null | undefined => value,
  from: (value: string | null | undefined): string | null =>
    value === null || value === undefined ? null : String(value),
};

/**
 * Build a decimal (`numeric`) column with the string transformer.
 *
 * Intentionally unconstrained (no fixed precision/scale): Postgres `numeric`
 * is arbitrary-precision and preserves the exact scale of each stored value, so
 * prices/sizes round-trip byte-for-byte (`0.5` stays `0.5`, not `0.500…000`).
 */
export function decimalColumn(opts: { nullable?: boolean } = {}): ColumnOptions {
  return {
    type: "numeric",
    nullable: opts.nullable ?? false,
    transformer: decimalTransformer,
  };
}
