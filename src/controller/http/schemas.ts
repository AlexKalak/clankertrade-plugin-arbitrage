import { z } from "zod";
import {
  ORIENTATIONS,
  STRATEGY_TYPES,
  type Orientation,
  type StrategyType,
} from "../../domain/types.js";
import type {
  OrderStatus,
  OrderType,
  Outcome,
  Side,
  Venue,
} from "../../domain/types.js";
import type {
  Detection,
  Fill,
  MarketPair,
  Order,
  StrategyConfig,
} from "../../repository/index.js";
import type { OpenOrderState } from "../../venue/index.js";

/** z.enum from a readonly domain tuple without losing the literal union type. */
function zEnum<T extends string>(values: readonly T[]) {
  return z.enum(values as unknown as [T, ...T[]]);
}

/** A non-negative decimal, kept as a string (decimal-safe; never parsed to number). */
const nonNegativeDecimal = z
  .string()
  .regex(/^\d+(\.\d+)?$/, "must be a non-negative decimal string");

// --- Market pairs ---

export const createMarketPairSchema = z.object({
  label: z.string().min(1),
  polymarketConditionId: z.string().min(1),
  polymarketYesTokenId: z.string().min(1),
  polymarketNoTokenId: z.string().min(1),
  kalshiMarketTicker: z.string().min(1),
  orientation: zEnum(ORIENTATIONS),
});

export const updateMarketPairSchema = z
  .object({
    label: z.string().min(1).optional(),
    orientation: zEnum(ORIENTATIONS).optional(),
  })
  .refine((v) => v.label !== undefined || v.orientation !== undefined, {
    message: "provide at least one of label, orientation",
  });

// --- Strategies ---

export const createStrategySchema = z.object({
  marketPairId: z.string().uuid(),
  type: zEnum(STRATEGY_TYPES),
  params: z.record(z.string(), z.unknown()).optional(),
  minPositionSize: nonNegativeDecimal.optional(),
  maxPositionSize: nonNegativeDecimal,
  maxNotional: nonNegativeDecimal,
  dryRun: z.boolean().optional(),
});

export const updateStrategySchema = z
  .object({
    params: z.record(z.string(), z.unknown()).optional(),
    minPositionSize: nonNegativeDecimal.optional(),
    maxPositionSize: nonNegativeDecimal.optional(),
    maxNotional: nonNegativeDecimal.optional(),
    dryRun: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "provide at least one field to update",
  });

export type CreateMarketPairBody = {
  label: string;
  polymarketConditionId: string;
  polymarketYesTokenId: string;
  polymarketNoTokenId: string;
  kalshiMarketTicker: string;
  orientation: Orientation;
};
export type CreateStrategyBody = z.infer<typeof createStrategySchema> & {
  type: StrategyType;
};

// --- Response serializers (entities never leave the process raw) ---

export interface MarketPairResponse {
  id: string;
  label: string;
  polymarketConditionId: string;
  polymarketYesTokenId: string;
  polymarketNoTokenId: string;
  kalshiMarketTicker: string;
  orientation: Orientation;
  createdAt: string;
  updatedAt: string;
}

export function toMarketPairResponse(p: MarketPair): MarketPairResponse {
  return {
    id: p.id,
    label: p.label,
    polymarketConditionId: p.polymarketConditionId,
    polymarketYesTokenId: p.polymarketYesTokenId,
    polymarketNoTokenId: p.polymarketNoTokenId,
    kalshiMarketTicker: p.kalshiMarketTicker,
    orientation: p.orientation,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export interface StrategyResponse {
  id: string;
  marketPairId: string;
  type: StrategyType;
  enabled: boolean;
  params: Record<string, unknown>;
  minPositionSize: string;
  maxPositionSize: string;
  maxNotional: string;
  dryRun: boolean;
  createdAt: string;
  updatedAt: string;
  /** Live runtime status: whether the runtime manager currently has this
   * strategy running (an enabled + started strategy). */
  runtime: { running: boolean };
}

export function toStrategyResponse(
  s: StrategyConfig,
  running = false,
): StrategyResponse {
  return {
    id: s.id,
    marketPairId: s.marketPairId,
    type: s.type,
    enabled: s.enabled,
    params: s.params,
    minPositionSize: s.minPositionSize,
    maxPositionSize: s.maxPositionSize,
    maxNotional: s.maxNotional,
    dryRun: s.dryRun,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
    runtime: { running },
  };
}

// --- Detections (observability, read-only) ---

export interface DetectionResponse {
  id: string;
  strategyId: string;
  marketPairId: string;
  kind: string;
  grossEdge: string;
  netEdge: string;
  maxSize: string;
  legs: unknown[];
  polymarketSourceTs: string | null;
  kalshiSourceTs: string | null;
  detectedAt: string;
}

export function toDetectionResponse(d: Detection): DetectionResponse {
  return {
    id: d.id,
    strategyId: d.strategyId,
    marketPairId: d.marketPairId,
    kind: d.kind,
    grossEdge: d.grossEdge,
    netEdge: d.netEdge,
    maxSize: d.maxSize,
    legs: d.legs,
    polymarketSourceTs: d.polymarketSourceTs?.toISOString() ?? null,
    kalshiSourceTs: d.kalshiSourceTs?.toISOString() ?? null,
    detectedAt: d.detectedAt.toISOString(),
  };
}

// --- Orders (observability, read-only) ---

export interface OrderResponse {
  id: string;
  strategyId: string;
  clientOrderId: string;
  externalOrderId: string | null;
  venue: Venue;
  marketKey: string;
  outcome: Outcome;
  side: Side;
  orderType: OrderType;
  limitPrice: string | null;
  requestedSize: string;
  filledSize: string;
  status: OrderStatus;
  dryRun: boolean;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export function toOrderResponse(o: Order): OrderResponse {
  return {
    id: o.id,
    strategyId: o.strategyId,
    clientOrderId: o.clientOrderId,
    externalOrderId: o.externalOrderId,
    venue: o.venue,
    marketKey: o.marketKey,
    outcome: o.outcome,
    side: o.side,
    orderType: o.orderType,
    limitPrice: o.limitPrice,
    requestedSize: o.requestedSize,
    filledSize: o.filledSize,
    status: o.status,
    dryRun: o.dryRun,
    error: o.error,
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
  };
}

// --- Fills (observability, read-only) ---

export interface FillResponse {
  id: string;
  orderId: string | null;
  strategyId: string;
  venue: Venue;
  marketKey: string;
  outcome: Outcome;
  side: Side;
  price: string;
  size: string;
  fee: string;
  externalTradeId: string;
  filledAt: string;
}

export function toFillResponse(f: Fill): FillResponse {
  return {
    id: f.id,
    orderId: f.orderId,
    strategyId: f.strategyId,
    venue: f.venue,
    marketKey: f.marketKey,
    outcome: f.outcome,
    side: f.side,
    price: f.price,
    size: f.size,
    fee: f.fee,
    externalTradeId: f.externalTradeId,
    filledAt: f.filledAt.toISOString(),
  };
}

// --- Open orders (executor live state, read-only) ---

export interface OpenOrderResponse {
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

export function toOpenOrderResponse(o: OpenOrderState): OpenOrderResponse {
  return {
    clientOrderId: o.clientOrderId,
    externalOrderId: o.externalOrderId,
    venue: o.venue,
    marketKey: o.marketKey,
    outcome: o.outcome,
    side: o.side,
    limitPrice: o.limitPrice,
    requestedSize: o.requestedSize,
    filledSize: o.filledSize,
    status: o.status,
  };
}
