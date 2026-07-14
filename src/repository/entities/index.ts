import { Detection } from "./detection.entity.js";
import { Fill } from "./fill.entity.js";
import { MarketPair } from "./market-pair.entity.js";
import { Order } from "./order.entity.js";
import { StrategyConfig } from "./strategy-config.entity.js";

export { Detection, Fill, MarketPair, Order, StrategyConfig };

/** All persisted entities, registered on the datasource and synchronized. */
export const ALL_ENTITIES = [
  MarketPair,
  StrategyConfig,
  Detection,
  Order,
  Fill,
] as const;
