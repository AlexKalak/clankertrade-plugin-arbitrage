import type { DataSource, Repository } from "typeorm";
import { Between, LessThanOrEqual, MoreThanOrEqual } from "typeorm";
import { Detection } from "./entities/index.js";

export interface CreateDetectionInput {
  strategyId: string;
  marketPairId: string;
  kind: string;
  grossEdge: string;
  netEdge: string;
  maxSize: string;
  legs: unknown[];
  polymarketSourceTs?: Date | null;
  kalshiSourceTs?: Date | null;
  detectedAt?: Date;
}

export interface ListDetectionsQuery {
  strategyId?: string;
  since?: Date;
  until?: Date;
  limit?: number;
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

export interface DetectionRepository {
  create(input: CreateDetectionInput): Promise<Detection>;
  list(query?: ListDetectionsQuery): Promise<Detection[]>;
}

export class TypeOrmDetectionRepository implements DetectionRepository {
  private readonly repo: Repository<Detection>;

  constructor(dataSource: DataSource) {
    this.repo = dataSource.getRepository(Detection);
  }

  async create(input: CreateDetectionInput): Promise<Detection> {
    const entity = this.repo.create({
      ...input,
      polymarketSourceTs: input.polymarketSourceTs ?? null,
      kalshiSourceTs: input.kalshiSourceTs ?? null,
      detectedAt: input.detectedAt ?? new Date(),
    });
    return this.repo.save(entity);
  }

  async list(query: ListDetectionsQuery = {}): Promise<Detection[]> {
    const where: Record<string, unknown> = {};
    if (query.strategyId) where.strategyId = query.strategyId;

    const { since, until } = query;
    if (since && until) where.detectedAt = Between(since, until);
    else if (since) where.detectedAt = MoreThanOrEqual(since);
    else if (until) where.detectedAt = LessThanOrEqual(until);

    const take = clampLimit(query.limit);
    return this.repo.find({
      where,
      order: { detectedAt: "DESC" },
      take,
    });
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) return DEFAULT_LIMIT;
  return Math.min(limit, MAX_LIMIT);
}
