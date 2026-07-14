import type { Logger } from "../logger.js";
import type { MarketPairRegistry } from "../registry/market-pair.registry.js";
import type { StrategyRegistry } from "../registry/strategy.registry.js";
import type {
  CreateMarketPairInput,
  MarketPair,
  MarketPairRepository,
  UpdateMarketPairInput,
} from "../repository/index.js";
import { ConflictError, NotFoundError } from "./errors.js";

/**
 * Owns market-pair mutations and keeps the in-memory registries in sync with
 * the DB. Reads are served from the registry (hydrated at startup, updated on
 * every mutation here). Transport-agnostic: throws `AppError`s, never touches HTTP.
 */
export interface MarketPairService {
  list(): MarketPair[];
  get(id: string): MarketPair;
  create(input: CreateMarketPairInput): Promise<MarketPair>;
  update(id: string, patch: UpdateMarketPairInput): Promise<MarketPair>;
  delete(id: string): Promise<void>;
}

export class DefaultMarketPairService implements MarketPairService {
  constructor(
    private readonly repo: MarketPairRepository,
    private readonly registry: MarketPairRegistry,
    private readonly strategyRegistry: StrategyRegistry,
    private readonly logger: Logger,
    /** Called after a delete cascades strategies away, so the subscription
     * coordinator (M3) / runtime manager (M5) can reconcile. */
    private readonly onChanged: () => void = () => {},
  ) {}

  list(): MarketPair[] {
    return this.registry.all();
  }

  get(id: string): MarketPair {
    const pair = this.registry.get(id);
    if (!pair) throw new NotFoundError(`market pair ${id} not found`);
    return pair;
  }

  async create(input: CreateMarketPairInput): Promise<MarketPair> {
    const existing = await this.repo.findByKeys(
      input.polymarketConditionId,
      input.kalshiMarketTicker,
    );
    if (existing) {
      throw new ConflictError(
        `market pair for (${input.polymarketConditionId}, ${input.kalshiMarketTicker}) already exists`,
      );
    }
    const pair = await this.repo.create(input);
    this.registry.upsert(pair);
    this.logger.info({ marketPairId: pair.id }, "market pair created");
    return pair;
  }

  async update(
    id: string,
    patch: UpdateMarketPairInput,
  ): Promise<MarketPair> {
    const updated = await this.repo.update(id, patch);
    if (!updated) throw new NotFoundError(`market pair ${id} not found`);
    this.registry.upsert(updated);
    this.logger.info({ marketPairId: id }, "market pair updated");
    return updated;
  }

  async delete(id: string): Promise<void> {
    const removed = await this.repo.delete(id);
    if (!removed) throw new NotFoundError(`market pair ${id} not found`);
    this.registry.remove(id);
    // The DB cascade removed this pair's strategy rows; mirror that in the
    // strategy registry so it doesn't retain orphans.
    const droppedStrategies = this.strategyRegistry.removeByMarketPairId(id);
    this.onChanged();
    this.logger.info(
      { marketPairId: id, droppedStrategies: droppedStrategies.length },
      "market pair deleted",
    );
  }
}
