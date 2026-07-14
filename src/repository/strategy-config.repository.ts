import type { DataSource, Repository } from "typeorm";
import type { StrategyType } from "../domain/types.js";
import { StrategyConfig } from "./entities/index.js";

export interface CreateStrategyConfigInput {
  marketPairId: string;
  type: StrategyType;
  enabled?: boolean;
  params?: Record<string, unknown>;
  /** Minimum tradeable position size; below it an arb is dropped. Defaults to
   * `0` (no floor) via the column default when omitted. */
  minPositionSize?: string;
  maxPositionSize: string;
  maxNotional: string;
  dryRun?: boolean;
}

export interface UpdateStrategyConfigInput {
  params?: Record<string, unknown>;
  minPositionSize?: string;
  maxPositionSize?: string;
  maxNotional?: string;
  dryRun?: boolean;
}

export interface StrategyConfigRepository {
  create(input: CreateStrategyConfigInput): Promise<StrategyConfig>;
  findById(id: string): Promise<StrategyConfig | null>;
  findAll(): Promise<StrategyConfig[]>;
  findByMarketPairId(marketPairId: string): Promise<StrategyConfig[]>;
  findEnabled(): Promise<StrategyConfig[]>;
  update(
    id: string,
    patch: UpdateStrategyConfigInput,
  ): Promise<StrategyConfig | null>;
  setEnabled(id: string, enabled: boolean): Promise<StrategyConfig | null>;
  delete(id: string): Promise<boolean>;
}

export class TypeOrmStrategyConfigRepository
  implements StrategyConfigRepository
{
  private readonly repo: Repository<StrategyConfig>;

  constructor(dataSource: DataSource) {
    this.repo = dataSource.getRepository(StrategyConfig);
  }

  async create(input: CreateStrategyConfigInput): Promise<StrategyConfig> {
    const entity = this.repo.create(input);
    return this.repo.save(entity);
  }

  async findById(id: string): Promise<StrategyConfig | null> {
    return this.repo.findOne({ where: { id } });
  }

  async findAll(): Promise<StrategyConfig[]> {
    return this.repo.find({ order: { createdAt: "ASC" } });
  }

  async findByMarketPairId(marketPairId: string): Promise<StrategyConfig[]> {
    return this.repo.find({
      where: { marketPairId },
      order: { createdAt: "ASC" },
    });
  }

  async findEnabled(): Promise<StrategyConfig[]> {
    return this.repo.find({
      where: { enabled: true },
      order: { createdAt: "ASC" },
    });
  }

  async update(
    id: string,
    patch: UpdateStrategyConfigInput,
  ): Promise<StrategyConfig | null> {
    const existing = await this.findById(id);
    if (!existing) return null;
    Object.assign(existing, patch);
    return this.repo.save(existing);
  }

  async setEnabled(
    id: string,
    enabled: boolean,
  ): Promise<StrategyConfig | null> {
    const existing = await this.findById(id);
    if (!existing) return null;
    existing.enabled = enabled;
    return this.repo.save(existing);
  }

  async delete(id: string): Promise<boolean> {
    const result = await this.repo.delete({ id });
    return (result.affected ?? 0) > 0;
  }
}
