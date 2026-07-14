import type { StrategyService } from "../../../service/index.js";
import {
  createStrategySchema,
  toOpenOrderResponse,
  toStrategyResponse,
  updateStrategySchema,
} from "../schemas.js";
import type { ControlPlaneApp, StrategyRuntimeStatus } from "../server.js";
import { paramId, validate } from "../validation.js";

/** `/strategies` CRUD + enable/disable. Mutations flow through the service;
 * responses carry live runtime status from the runtime manager. */
export function registerStrategyRoutes(
  app: ControlPlaneApp,
  service: StrategyService,
  runtime: StrategyRuntimeStatus,
): void {
  const serialize = (s: Parameters<typeof toStrategyResponse>[0]) =>
    toStrategyResponse(s, runtime.isRunning(s.id));

  app.get("/strategies", async () => {
    return service.list().map(serialize);
  });

  app.get("/strategies/:id", async (request) => {
    return serialize(service.get(paramId(request.params)));
  });

  // Executor's live open-order state. `service.get` throws NotFound for an
  // unknown id; a known-but-not-running strategy simply has no open orders.
  app.get("/strategies/:id/open-orders", async (request) => {
    const id = paramId(request.params);
    service.get(id);
    return runtime.openOrders(id).map(toOpenOrderResponse);
  });

  app.post("/strategies", async (request, reply) => {
    const body = validate(createStrategySchema, request.body);
    const strategy = await service.create(body);
    reply.code(201);
    return serialize(strategy);
  });

  app.patch("/strategies/:id", async (request) => {
    const patch = validate(updateStrategySchema, request.body);
    const strategy = await service.update(paramId(request.params), patch);
    return serialize(strategy);
  });

  app.post("/strategies/:id/enable", async (request) => {
    return serialize(await service.enable(paramId(request.params)));
  });

  app.post("/strategies/:id/disable", async (request) => {
    return serialize(await service.disable(paramId(request.params)));
  });

  app.delete("/strategies/:id", async (request, reply) => {
    await service.delete(paramId(request.params));
    reply.code(204);
  });
}
