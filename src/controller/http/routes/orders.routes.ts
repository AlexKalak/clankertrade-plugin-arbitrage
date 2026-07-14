import { z } from "zod";
import { ORDER_STATUSES } from "../../../domain/types.js";
import type { OrderService } from "../../../service/index.js";
import { toOrderResponse } from "../schemas.js";
import type { ControlPlaneApp } from "../server.js";
import { validate } from "../validation.js";

/** Query params for `GET /orders`. */
const ordersQuerySchema = z.object({
  strategyId: z.string().uuid().optional(),
  status: z.enum(ORDER_STATUSES as unknown as [string, ...string[]]).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

/**
 * `GET /orders?strategyId=&status=&limit=` — orders the executors placed (or
 * attempted), newest first. Read-only observability; never places orders.
 */
export function registerOrderRoutes(
  app: ControlPlaneApp,
  service: OrderService,
): void {
  app.get("/orders", async (request) => {
    const query = validate(ordersQuerySchema, request.query ?? {});
    const orders = await service.list({
      strategyId: query.strategyId,
      status: query.status as (typeof ORDER_STATUSES)[number] | undefined,
      limit: query.limit,
    });
    return orders.map(toOrderResponse);
  });
}
