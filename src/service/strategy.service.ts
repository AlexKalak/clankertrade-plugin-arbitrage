import type { StrategyType } from "../domain/types.js";
import type { Logger } from "../logger.js";
import type { MarketPairRegistry } from "../registry/market-pair.registry.js";
import type { StrategyRegistry } from "../registry/strategy.registry.js";
import type {
  CreateStrategyConfigInput,
  StrategyConfig,
  StrategyConfigRepository,
  UpdateStrategyConfigInput,
} from "../repository/index.js";
import { strategyParamsSchema } from "../strategy/params.js";
import { BadRequestError, NotFoundError } from "./errors.js";

/**
 * Owns strategy-config mutations and keeps the strategy registry in sync.
 *
 * M2: `enable`/`disable` only flip the persisted+registry state — there is no
 * runtime manager yet, so nothing starts trading. M5 wires enable/disable to
 * actually instantiate/stop the per-pair strategy runtime.
 */
export interface StrategyService {
  list(): StrategyConfig[];
  get(id: string): StrategyConfig;
  create(input: CreateStrategyConfigInput): Promise<StrategyConfig>;
  update(id: string, patch: UpdateStrategyConfigInput): Promise<StrategyConfig>;
  enable(id: string): Promise<StrategyConfig>;
  disable(id: string): Promise<StrategyConfig>;
  delete(id: string): Promise<void>;
}

export class DefaultStrategyService implements StrategyService {
  constructor(
    private readonly repo: StrategyConfigRepository,
    private readonly registry: StrategyRegistry,
    private readonly marketPairRegistry: MarketPairRegistry,
    private readonly logger: Logger,
    /** Called after any mutation that may change the enabled set, so a
     * subscription coordinator (M3) / runtime manager (M5) can reconcile. */
    private readonly onChanged: () => void = () => {},
  ) {}

  list(): StrategyConfig[] {
    return this.registry.all();
  }

  get(id: string): StrategyConfig {
    const strategy = this.registry.get(id);
    if (!strategy) throw new NotFoundError(`strategy ${id} not found`);
    return strategy;
  }

  async create(input: CreateStrategyConfigInput): Promise<StrategyConfig> {
    if (!this.marketPairRegistry.has(input.marketPairId)) {
      throw new BadRequestError(
        `unknown marketPairId ${input.marketPairId}`,
      );
    }
    this.validateParams(input.type, input.params);
    const strategy = await this.repo.create(input);
    this.registry.upsert(strategy);
    // Reconcile so a strategy created already-enabled starts trading now.
    this.onChanged();
    this.logger.info({ strategyId: strategy.id }, "strategy created");
    return strategy;
  }

  async update(
    id: string,
    patch: UpdateStrategyConfigInput,
  ): Promise<StrategyConfig> {
    if (patch.params !== undefined) {
      const existing = this.registry.get(id);
      if (!existing) throw new NotFoundError(`strategy ${id} not found`);
      this.validateParams(existing.type, patch.params);
    }
    const updated = await this.repo.update(id, patch);
    if (!updated) throw new NotFoundError(`strategy ${id} not found`);
    this.registry.upsert(updated);
    // Reconcile so runtime-affecting changes (dryRun, caps, params) take effect
    // on an already-running strategy — the manager restarts it on a config change.
    this.onChanged();
    this.logger.info({ strategyId: id }, "strategy updated");
    return updated;
  }

  /** Reject params that don't satisfy the strategy type's contract, so a bad
   * config fails loudly at the API rather than silently at runtime start. */
  private validateParams(
    type: StrategyType,
    params: Record<string, unknown> | undefined,
  ): void {
    if (params === undefined) return;
    const schema = strategyParamsSchema(type);
    if (!schema) return;
    const result = schema.safeParse(params);
    if (!result.success) {
      throw new BadRequestError(
        `invalid params for ${type} strategy`,
        result.error.issues,
      );
    }
  }

  async enable(id: string): Promise<StrategyConfig> {
    return this.setEnabled(id, true);
  }

  async disable(id: string): Promise<StrategyConfig> {
    return this.setEnabled(id, false);
  }

  private async setEnabled(
    id: string,
    enabled: boolean,
  ): Promise<StrategyConfig> {
    const updated = await this.repo.setEnabled(id, enabled);
    if (!updated) throw new NotFoundError(`strategy ${id} not found`);
    this.registry.upsert(updated);
    // Reconcile ingestion subscriptions (M5 will also start/stop the runtime).
    this.onChanged();
    this.logger.info({ strategyId: id, enabled }, "strategy enabled state changed");
    return updated;
  }

  async delete(id: string): Promise<void> {
    const removed = await this.repo.delete(id);
    if (!removed) throw new NotFoundError(`strategy ${id} not found`);
    this.registry.remove(id);
    this.onChanged();
    this.logger.info({ strategyId: id }, "strategy deleted");
  }
}
