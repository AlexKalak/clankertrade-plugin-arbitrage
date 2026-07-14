import type { DataSource } from "typeorm";
import {
  TypeOrmDetectionRepository,
  type DetectionRepository,
} from "./detection.repository.js";
import {
  TypeOrmFillRepository,
  type FillRepository,
} from "./fill.repository.js";
import {
  TypeOrmMarketPairRepository,
  type MarketPairRepository,
} from "./market-pair.repository.js";
import {
  TypeOrmOrderRepository,
  type OrderRepository,
} from "./order.repository.js";
import {
  TypeOrmStrategyConfigRepository,
  type StrategyConfigRepository,
} from "./strategy-config.repository.js";

export * from "./entities/index.js";
export * from "./market-pair.repository.js";
export * from "./strategy-config.repository.js";
export * from "./detection.repository.js";
export * from "./order.repository.js";
export * from "./fill.repository.js";

/** The full set of persistence ports, consumed by services/controllers. */
export interface Repositories {
  marketPairs: MarketPairRepository;
  strategyConfigs: StrategyConfigRepository;
  detections: DetectionRepository;
  orders: OrderRepository;
  fills: FillRepository;
}

/** Wire the TypeORM-backed repositories to a live datasource. */
export function createRepositories(dataSource: DataSource): Repositories {
  return {
    marketPairs: new TypeOrmMarketPairRepository(dataSource),
    strategyConfigs: new TypeOrmStrategyConfigRepository(dataSource),
    detections: new TypeOrmDetectionRepository(dataSource),
    orders: new TypeOrmOrderRepository(dataSource),
    fills: new TypeOrmFillRepository(dataSource),
  };
}
