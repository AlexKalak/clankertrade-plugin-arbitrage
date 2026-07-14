import Fastify from "fastify";
import type { IngestionHealth } from "../../ingestion/index.js";
import type { Logger } from "../../logger.js";
import { AppError } from "../../service/errors.js";
import type {
  DetectionService,
  FillService,
  KillSwitchService,
  MarketPairService,
  OrderService,
  StrategyService,
} from "../../service/index.js";
import type { MarketStateStore } from "../../state/index.js";
import type { OpenOrderState } from "../../venue/index.js";
import { registerDetectionRoutes } from "./routes/detections.routes.js";
import { registerFillRoutes } from "./routes/fills.routes.js";
import { registerKillSwitchRoutes } from "./routes/kill-switch.routes.js";
import { registerMarketPairRoutes } from "./routes/market-pairs.routes.js";
import { registerOrderRoutes } from "./routes/orders.routes.js";
import { registerStateRoutes } from "./routes/state.routes.js";
import { registerStrategyRoutes } from "./routes/strategies.routes.js";

/** Read-only view of the strategy runtime, consumed by the control plane for
 * live status. Implemented by the runtime manager. */
export interface StrategyRuntimeStatus {
  isRunning(id: string): boolean;
  runningCount(): number;
  /** A running strategy's executor open orders; empty if not running. */
  openOrders(id: string): OpenOrderState[];
}

export interface HttpDeps {
  logger: Logger;
  marketPairService: MarketPairService;
  strategyService: StrategyService;
  killSwitch: KillSwitchService;
  store: MarketStateStore;
  detectionService: DetectionService;
  orderService: OrderService;
  fillService: FillService;
  strategyRuntime: StrategyRuntimeStatus;
  ingestionHealth: () => IngestionHealth;
  /** Per-venue execution status: `live` when armed, else `paper` (dry-run). */
  venuesHealth: () => { polymarket: string; kalshi: string };
}

/** Concrete Fastify instance type (with our pino logger), shared with route
 * modules so their `app` parameter matches exactly. */
export type ControlPlaneApp = ReturnType<typeof createApp>;

function createApp(logger: Logger) {
  return Fastify({ loggerInstance: logger });
}

/**
 * The HTTP control plane (Fastify). Control-plane and observability only — it
 * must never place orders. Routes call services (which own registry sync);
 * services throw `AppError`s that the error handler maps to status codes.
 */
export function buildHttpServer(deps: HttpDeps) {
  const app = createApp(deps.logger);
  const startedAt = Date.now();

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      reply.code(error.statusCode).send({
        error: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      });
      return;
    }
    request.log.error({ err: error }, "unhandled request error");
    reply.code(500).send({ error: "internal_error", message: "internal error" });
  });

  app.get("/healthz", async () => {
    return {
      status: "ok",
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      ingestion: deps.ingestionHealth(),
      venues: deps.venuesHealth(),
      strategiesRunning: deps.strategyRuntime.runningCount(),
      killSwitch: deps.killSwitch.isTripped(),
    };
  });

  registerMarketPairRoutes(app, deps.marketPairService);
  registerStrategyRoutes(app, deps.strategyService, deps.strategyRuntime);
  registerKillSwitchRoutes(app, deps.killSwitch);
  registerStateRoutes(app, deps.store);
  registerDetectionRoutes(app, deps.detectionService);
  registerOrderRoutes(app, deps.orderService);
  registerFillRoutes(app, deps.fillService);

  return app;
}
