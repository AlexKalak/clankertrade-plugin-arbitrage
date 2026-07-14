import type { DataSource, Repository } from "typeorm";
import type { Orientation } from "../domain/types.js";
import { MarketPair } from "./entities/index.js";

export interface CreateMarketPairInput {
  label: string;
  polymarketConditionId: string;
  polymarketYesTokenId: string;
  polymarketNoTokenId: string;
  kalshiMarketTicker: string;
  orientation: Orientation;
}

export interface UpdateMarketPairInput {
  label?: string;
  orientation?: Orientation;
}

export interface MarketPairRepository {
  create(input: CreateMarketPairInput): Promise<MarketPair>;
  findById(id: string): Promise<MarketPair | null>;
  findByKeys(
    polymarketConditionId: string,
    kalshiMarketTicker: string,
  ): Promise<MarketPair | null>;
  findAll(): Promise<MarketPair[]>;
  update(id: string, patch: UpdateMarketPairInput): Promise<MarketPair | null>;
  delete(id: string): Promise<boolean>;
}

export class TypeOrmMarketPairRepository implements MarketPairRepository {
  private readonly repo: Repository<MarketPair>;

  constructor(dataSource: DataSource) {
    this.repo = dataSource.getRepository(MarketPair);
  }

  async create(input: CreateMarketPairInput): Promise<MarketPair> {
    const entity = this.repo.create(input);
    return this.repo.save(entity);
  }

  async findById(id: string): Promise<MarketPair | null> {
    return this.repo.findOne({ where: { id } });
  }

  async findByKeys(
    polymarketConditionId: string,
    kalshiMarketTicker: string,
  ): Promise<MarketPair | null> {
    return this.repo.findOne({
      where: { polymarketConditionId, kalshiMarketTicker },
    });
  }

  async findAll(): Promise<MarketPair[]> {
    return this.repo.find({ order: { createdAt: "ASC" } });
  }

  async update(
    id: string,
    patch: UpdateMarketPairInput,
  ): Promise<MarketPair | null> {
    const existing = await this.findById(id);
    if (!existing) return null;
    Object.assign(existing, patch);
    return this.repo.save(existing);
  }

  async delete(id: string): Promise<boolean> {
    const result = await this.repo.delete({ id });
    return (result.affected ?? 0) > 0;
  }
}
