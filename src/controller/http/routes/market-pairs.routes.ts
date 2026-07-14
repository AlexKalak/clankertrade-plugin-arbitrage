import type { MarketPairService } from "../../../service/index.js";
import {
  createMarketPairSchema,
  toMarketPairResponse,
  updateMarketPairSchema,
} from "../schemas.js";
import type { ControlPlaneApp } from "../server.js";
import { paramId, validate } from "../validation.js";

/** `/market-pairs` CRUD. Mutations flow through the service (registry sync). */
export function registerMarketPairRoutes(
  app: ControlPlaneApp,
  service: MarketPairService,
): void {
  app.get("/market-pairs", async () => {
    return service.list().map(toMarketPairResponse);
  });

  app.get("/market-pairs/:id", async (request) => {
    const pair = service.get(paramId(request.params));
    return toMarketPairResponse(pair);
  });

  app.post("/market-pairs", async (request, reply) => {
    const body = validate(createMarketPairSchema, request.body);
    const pair = await service.create(body);
    reply.code(201);
    return toMarketPairResponse(pair);
  });

  app.patch("/market-pairs/:id", async (request) => {
    const patch = validate(updateMarketPairSchema, request.body);
    const pair = await service.update(paramId(request.params), patch);
    return toMarketPairResponse(pair);
  });

  app.delete("/market-pairs/:id", async (request, reply) => {
    await service.delete(paramId(request.params));
    reply.code(204);
  });
}
