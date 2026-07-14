import type { DataSource, Repository } from "typeorm";
import { Between, LessThanOrEqual, MoreThanOrEqual } from "typeorm";
import type { QueryDeepPartialEntity } from "typeorm/query-builder/QueryPartialEntity.js";
import type { Outcome, Side, Venue } from "../domain/types.js";
import { Fill } from "./entities/index.js";

export interface CreateFillInput {
  orderId?: string | null;
  strategyId: string;
  venue: Venue;
  marketKey: string;
  outcome: Outcome;
  side: Side;
  price: string;
  size: string;
  fee: string;
  externalTradeId: string;
  filledAt?: Date;
  metadata?: Record<string, unknown> | null;
}

export interface ListFillsQuery {
  strategyId?: string;
  since?: Date;
  until?: Date;
  limit?: number;
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

export interface FillRepository {
  /**
   * Idempotent insert keyed on `(venue, externalTradeId)`. Replayed fill
   * streams are expected, so a duplicate is a no-op that returns the existing
   * row rather than throwing.
   */
  record(input: CreateFillInput): Promise<Fill>;
  findByVenueTradeId(
    venue: Venue,
    externalTradeId: string,
  ): Promise<Fill | null>;
  list(query?: ListFillsQuery): Promise<Fill[]>;
}

export class TypeOrmFillRepository implements FillRepository {
  private readonly repo: Repository<Fill>;

  constructor(dataSource: DataSource) {
    this.repo = dataSource.getRepository(Fill);
  }

  async record(input: CreateFillInput): Promise<Fill> {
    const values = {
      ...input,
      orderId: input.orderId ?? null,
      filledAt: input.filledAt ?? new Date(),
      metadata: input.metadata ?? null,
    };
    // ON CONFLICT (venue, externalTradeId) DO NOTHING — dedupe replayed fills.
    await this.repo
      .createQueryBuilder()
      .insert()
      // Cast: TypeORM's QueryBuilder types the jsonb `metadata` column's
      // `Record<string, unknown>` awkwardly; the row is otherwise well-formed.
      .values(values as unknown as QueryDeepPartialEntity<Fill>)
      .orIgnore()
      .execute();

    // Whether we inserted or hit an existing row, the unique key resolves to
    // the canonical persisted fill.
    const fill = await this.findByVenueTradeId(input.venue, input.externalTradeId);
    if (!fill) {
      // Should be unreachable: we just inserted or it already existed.
      throw new Error(
        `fill not found after upsert (venue=${input.venue}, tradeId=${input.externalTradeId})`,
      );
    }
    return fill;
  }

  async findByVenueTradeId(
    venue: Venue,
    externalTradeId: string,
  ): Promise<Fill | null> {
    return this.repo.findOne({ where: { venue, externalTradeId } });
  }

  async list(query: ListFillsQuery = {}): Promise<Fill[]> {
    const where: Record<string, unknown> = {};
    if (query.strategyId) where.strategyId = query.strategyId;

    const { since, until } = query;
    if (since && until) where.filledAt = Between(since, until);
    else if (since) where.filledAt = MoreThanOrEqual(since);
    else if (until) where.filledAt = LessThanOrEqual(until);

    return this.repo.find({
      where,
      order: { filledAt: "DESC" },
      take: clampLimit(query.limit),
    });
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) return DEFAULT_LIMIT;
  return Math.min(limit, MAX_LIMIT);
}
