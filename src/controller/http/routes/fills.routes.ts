import { z } from "zod";
import type { FillService } from "../../../service/index.js";
import { toFillResponse } from "../schemas.js";
import type { ControlPlaneApp } from "../server.js";
import { validate } from "../validation.js";

/** Query params for `GET /fills`. `since` is an ISO-8601 instant. */
const fillsQuerySchema = z.object({
  strategyId: z.string().uuid().optional(),
  since: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

/**
 * `GET /fills?strategyId=&since=&limit=` — fills received from the venues'
 * user-trade feeds, newest first. Read-only observability.
 */
export function registerFillRoutes(
  app: ControlPlaneApp,
  service: FillService,
): void {
  app.get("/fills", async (request) => {
    const query = validate(fillsQuerySchema, request.query ?? {});
    const fills = await service.list({
      strategyId: query.strategyId,
      since: query.since ? new Date(query.since) : undefined,
      limit: query.limit,
    });
    return fills.map(toFillResponse);
  });
}
