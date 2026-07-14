import type {
  ListOrdersQuery,
  Order,
  OrderRepository,
} from "../repository/index.js";

/**
 * Read-only observability access to persisted orders. Keeps the control plane on
 * the `controller → service → repository` path: routes depend on this interface,
 * not the repository. Orders are *written* only by the executor, never here.
 */
export interface OrderService {
  list(query: ListOrdersQuery): Promise<Order[]>;
}

export class DefaultOrderService implements OrderService {
  constructor(private readonly repo: OrderRepository) {}

  list(query: ListOrdersQuery): Promise<Order[]> {
    return this.repo.list(query);
  }
}
