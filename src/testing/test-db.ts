import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { ALL_ENTITIES } from "../repository/entities/index.js";
import {
  createRepositories,
  type CreateMarketPairInput,
  type CreateStrategyConfigInput,
  type Repositories,
} from "../repository/index.js";

const DEFAULT_DSN = "postgresql://postgres:postgres@localhost/arbitrage_plugin";

export interface TestDb {
  dataSource: DataSource;
  repositories: Repositories;
  schema: string;
  cleanup(): Promise<void>;
}

/**
 * Spin up an isolated schema in the plugin's Postgres, synchronize the entity
 * schema into it, and hand back live repositories. Each call gets a unique
 * schema so test files can run in parallel without colliding; `cleanup()` drops
 * it (CASCADE removes tables and enum types) and closes the connection.
 */
export async function createTestDb(): Promise<TestDb> {
  const url =
    process.env.TEST_DATABASE_DSN ?? process.env.DATABASE_DSN ?? DEFAULT_DSN;
  const schema = `test_${randomUUID().replace(/-/g, "")}`;

  const dataSource = new DataSource({
    type: "postgres",
    url,
    schema,
    entities: [...ALL_ENTITIES],
    synchronize: false,
  });

  await dataSource.initialize();
  await dataSource.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  await dataSource.synchronize();

  const repositories = createRepositories(dataSource);

  return {
    dataSource,
    repositories,
    schema,
    async cleanup(): Promise<void> {
      await dataSource.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await dataSource.destroy();
    },
  };
}

let seedCounter = 0;

/** Insert a valid MarketPair with unique keys; override any field. */
export function seedMarketPair(
  repos: Repositories,
  overrides: Partial<CreateMarketPairInput> = {},
) {
  const n = seedCounter++;
  return repos.marketPairs.create({
    label: `pair-${n}`,
    polymarketConditionId: `cond-${n}-${randomUUID()}`,
    polymarketYesTokenId: `yes-${n}`,
    polymarketNoTokenId: `no-${n}`,
    kalshiMarketTicker: `TICK-${n}`,
    orientation: "aligned",
    ...overrides,
  });
}

/** Insert a valid StrategyConfig bound to a pair; override any field. */
export function seedStrategy(
  repos: Repositories,
  marketPairId: string,
  overrides: Partial<CreateStrategyConfigInput> = {},
) {
  return repos.strategyConfigs.create({
    marketPairId,
    type: "arbitrage",
    maxPositionSize: "100",
    maxNotional: "1000",
    ...overrides,
  });
}
