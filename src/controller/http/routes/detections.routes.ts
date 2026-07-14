import { z } from "zod";
import type { DetectionService } from "../../../service/index.js";
import { toDetectionResponse } from "../schemas.js";
import type { ControlPlaneApp } from "../server.js";
import { validate } from "../validation.js";

/** Query params for `GET /detections`. `since` is an ISO-8601 instant. */
const detectionsQuerySchema = z.object({
  strategyId: z.string().uuid().optional(),
  since: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

/**
 * `GET /detections?strategyId=&since=&limit=` — recent emitted detections from
 * the persistence layer, newest first. Read-only observability.
 */
export function registerDetectionRoutes(
  app: ControlPlaneApp,
  service: DetectionService,
): void {
  app.get("/detections", async (request) => {
    const query = validate(detectionsQuerySchema, request.query ?? {});
    const detections = await service.list({
      strategyId: query.strategyId,
      since: query.since ? new Date(query.since) : undefined,
      limit: query.limit,
    });
    return detections.map(toDetectionResponse);
  });
}
