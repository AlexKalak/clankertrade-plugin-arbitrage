import "reflect-metadata";
import { DataSource } from "typeorm";
import type { Config } from "../config/index.js";
import { ALL_ENTITIES } from "../repository/entities/index.js";

/**
 * The plugin-owned Postgres datasource.
 *
 * v0 uses TypeORM `synchronize` to auto-migrate the schema on startup (see
 * ARCHITECTURE §Repositories). All entities are registered here.
 */
export function createDataSource(config: Config): DataSource {
  return new DataSource({
    type: "postgres",
    url: config.databaseDsn,
    entities: [...ALL_ENTITIES],
    synchronize: true,
    logging: false,
  });
}
