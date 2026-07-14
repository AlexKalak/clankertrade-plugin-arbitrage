import type { DataSource, Repository } from "typeorm";
import type {
  OrderStatus,
  OrderType,
  Outcome,
  Side,
  Venue,
} from "../domain/types.js";
import { Order } from "./entities/index.js";

export interface CreateOrderInput {
  strategyId: string;
  clientOrderId: string;
  venue: Venue;
  marketKey: string;
  outcome: Outcome;
  side: Side;
  orderType: OrderType;
  limitPrice?: string | null;
  requestedSize: string;
  dryRun: boolean;
  status?: OrderStatus;
  externalOrderId?: string | null;
  filledSize?: string;
  metadata?: Record<string, unknown> | null;
}

export interface UpdateOrderInput {
  externalOrderId?: string | null;
  status?: OrderStatus;
  filledSize?: string;
  error?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface ListOrdersQuery {
  strategyId?: string;
  status?: OrderStatus;
  limit?: number;
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

export interface OrderRepository {
  create(input: CreateOrderInput): Promise<Order>;
  findById(id: string): Promise<Order | null>;
  findByClientOrderId(clientOrderId: string): Promise<Order | null>;
  update(id: string, patch: UpdateOrderInput): Promise<Order | null>;
  updateByClientOrderId(
    clientOrderId: string,
    patch: UpdateOrderInput,
  ): Promise<Order | null>;
  list(query?: ListOrdersQuery): Promise<Order[]>;
}

export class TypeOrmOrderRepository implements OrderRepository {
  private readonly repo: Repository<Order>;

  constructor(dataSource: DataSource) {
    this.repo = dataSource.getRepository(Order);
  }

  async create(input: CreateOrderInput): Promise<Order> {
    const entity = this.repo.create({
      ...input,
      limitPrice: input.limitPrice ?? null,
      externalOrderId: input.externalOrderId ?? null,
      metadata: input.metadata ?? null,
    });
    return this.repo.save(entity);
  }

  async findById(id: string): Promise<Order | null> {
    return this.repo.findOne({ where: { id } });
  }

  async findByClientOrderId(clientOrderId: string): Promise<Order | null> {
    return this.repo.findOne({ where: { clientOrderId } });
  }

  async update(id: string, patch: UpdateOrderInput): Promise<Order | null> {
    const existing = await this.findById(id);
    if (!existing) return null;
    applyOrderPatch(existing, patch);
    return this.repo.save(existing);
  }

  async updateByClientOrderId(
    clientOrderId: string,
    patch: UpdateOrderInput,
  ): Promise<Order | null> {
    const existing = await this.findByClientOrderId(clientOrderId);
    if (!existing) return null;
    applyOrderPatch(existing, patch);
    return this.repo.save(existing);
  }

  async list(query: ListOrdersQuery = {}): Promise<Order[]> {
    const where: Record<string, unknown> = {};
    if (query.strategyId) where.strategyId = query.strategyId;
    if (query.status) where.status = query.status;
    return this.repo.find({
      where,
      order: { createdAt: "DESC" },
      take: clampLimit(query.limit),
    });
  }
}

function applyOrderPatch(order: Order, patch: UpdateOrderInput): void {
  if (patch.externalOrderId !== undefined) {
    order.externalOrderId = patch.externalOrderId;
  }
  if (patch.status !== undefined) order.status = patch.status;
  if (patch.filledSize !== undefined) order.filledSize = patch.filledSize;
  if (patch.error !== undefined) order.error = patch.error;
  if (patch.metadata !== undefined) order.metadata = patch.metadata;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) return DEFAULT_LIMIT;
  return Math.min(limit, MAX_LIMIT);
}
