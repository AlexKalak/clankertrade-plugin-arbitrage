import "reflect-metadata";
import { existsSync } from "node:fs";
import { loadConfig } from "./config/index.js";
import { createDataSource } from "./db/datasource.js";
import {
  IngestionService,
  KalshiDataClient,
  PolymarketDataClient,
  createKalshiGrpcClient,
  createPolymarketGrpcClient,
  kalshiStreamOpener,
  polymarketStreamOpener,
} from "./ingestion/index.js";
import { createRepositories } from "./repository/index.js";
import { InMemoryMarketPairRegistry } from "./registry/market-pair.registry.js";
import { InMemoryStrategyRegistry } from "./registry/strategy.registry.js";
import { StartupReconciler } from "./runtime/startup-reconciler.js";
import { StrategyRuntimeManager } from "./runtime/strategy-runtime-manager.js";
import {
  DefaultDetectionService,
  DefaultFillService,
  DefaultMarketPairService,
  DefaultOrderService,
  DefaultStrategyService,
  InMemoryKillSwitchService,
} from "./service/index.js";
import { DefaultMarketStateStore } from "./state/index.js";
import {
  ArbitrageStrategy,
  DebouncedDetectionRecorder,
  OffsetBettingStrategy,
  OffsetExecutor,
  TradingExecutor,
  arbitrageParamsSchema,
  buildArbitrageDetector,
  buildOffsetBettingDetector,
  createPlacementBudget,
} from "./strategy/index.js";
import { buildVenueServices } from "./venue/index.js";
import { buildHttpServer } from "./controller/http/server.js";
import { logger } from "./logger.js";

// Load .env if present (production supplies real env vars directly).
if (existsSync(".env")) {
  process.loadEnvFile(".env");
}

async function main(): Promise<void> {
  const config = loadConfig();
  logger.info(
    {
      http: config.http,
      polymarketDataGrpc: config.polymarketDataGrpcAddress,
      kalshiDataGrpc: config.kalshiDataGrpcAddress,
      executionEnabled: config.executionEnabled,
      killSwitch: config.killSwitch,
    },
    "configuration loaded",
  );

  // Connect to Postgres and auto-migrate the schema (synchronize, v0).
  const dataSource = createDataSource(config);
  await dataSource.initialize();
  logger.info("connected to postgres; schema synchronized");

  const repositories = createRepositories(dataSource);

  // In-memory registries, hydrated from the DB and kept in sync by the services.
  const marketPairRegistry = new InMemoryMarketPairRegistry();
  const strategyRegistry = new InMemoryStrategyRegistry();
  marketPairRegistry.load(await repositories.marketPairs.findAll());
  strategyRegistry.load(await repositories.strategyConfigs.findAll());
  logger.info(
    {
      marketPairs: marketPairRegistry.all().length,
      strategies: strategyRegistry.all().length,
    },
    "registries hydrated",
  );

  // Ingestion clients + shared state store. The store owns the upstream
  // subscription lifecycle (dedup); ingestion routes those to the venue clients
  // and pushes normalized books back into the store.
  const polymarketClient = new PolymarketDataClient(
    polymarketStreamOpener(
      createPolymarketGrpcClient(config.polymarketDataGrpcAddress),
    ),
    logger,
  );
  const kalshiClient = new KalshiDataClient(
    kalshiStreamOpener(createKalshiGrpcClient(config.kalshiDataGrpcAddress)),
    logger,
  );
  const ingestion = new IngestionService(polymarketClient, kalshiClient, logger);
  const store = new DefaultMarketStateStore(ingestion, logger);
  ingestion.bindStore(store);

  // Control-plane safety flag, consulted by every executor.
  const killSwitch = new InMemoryKillSwitchService(config.killSwitch, logger);

  // Venue services: paper always, live only when EXECUTION_ENABLED is armed.
  const venueBundles = await buildVenueServices(config, logger);

  // Strategy runtime: a debounced recorder shared across strategies, and a
  // factory that assembles a per-pair ArbitrageStrategy (pure detector + a
  // trading executor bound to paper or live venues). A strategy runs dry-run
  // whenever execution is disabled globally or the config opts into `dryRun`;
  // dry-run runs get the paper venues, so nothing reaches a real venue.
  const detectionRecorder = new DebouncedDetectionRecorder(
    repositories.detections,
    logger,
  );

  // One budget for the whole process, shared by every executor: a per-executor
  // budget would let each strategy place its own `maxArbsPerProcess` arbs.
  const placementBudget = createPlacementBudget(config.maxArbsPerProcess);
  if (config.maxArbsPerProcess > 0) {
    logger.warn(
      { maxArbsPerProcess: config.maxArbsPerProcess },
      "placement budget armed — the process will stop placing arbs once it is spent",
    );
  }

  const runtimeManager = new StrategyRuntimeManager({
    strategies: strategyRegistry,
    marketPairs: marketPairRegistry,
    logger,
    createStrategy: (strategyConfig, pair) => {
      // A strategy runs dry-run whenever execution is disabled globally or the
      // config opts into it; dry-run runs get the paper venues, so nothing
      // reaches a real venue.
      const dryRun = !config.executionEnabled || strategyConfig.dryRun;
      const venues = dryRun ? venueBundles.paper : venueBundles.live!;

      if (strategyConfig.type === "arbitrage") {
        const detector = buildArbitrageDetector(strategyConfig, {
          minNetEdge: config.minNetEdge,
          polymarketFeeBps: config.polymarketFeeBps,
          kalshiFeeModel: config.kalshiFeeModel,
        });
        const params = arbitrageParamsSchema.parse(strategyConfig.params ?? {});
        const executor = new TradingExecutor({
          config: strategyConfig,
          pair,
          venues,
          orders: repositories.orders,
          fills: repositories.fills,
          killSwitch,
          dryRun,
          nakedLegPolicy: params.nakedLegPolicy,
          placementBudget,
          logger,
        });
        return new ArbitrageStrategy({
          config: strategyConfig,
          pair,
          store,
          detector,
          executor,
          recorder: detectionRecorder,
          killSwitch,
          venues,
          logger,
        });
      }

      if (strategyConfig.type === "offset_betting") {
        const detector = buildOffsetBettingDetector(strategyConfig, pair);
        const executor = new OffsetExecutor({
          config: strategyConfig,
          pair,
          venues,
          orders: repositories.orders,
          fills: repositories.fills,
          killSwitch,
          dryRun,
          logger,
        });
        return new OffsetBettingStrategy({
          config: strategyConfig,
          pair,
          store,
          detector,
          executor,
          killSwitch,
          venues,
          logger,
        });
      }

      return null;
    },
  });
  const reconcile = () => runtimeManager.reconcile();

  // Control-plane services.
  const marketPairService = new DefaultMarketPairService(
    repositories.marketPairs,
    marketPairRegistry,
    strategyRegistry,
    logger,
    reconcile,
  );
  const strategyService = new DefaultStrategyService(
    repositories.strategyConfigs,
    strategyRegistry,
    marketPairRegistry,
    logger,
    reconcile,
  );
  const detectionService = new DefaultDetectionService(repositories.detections);
  const orderService = new DefaultOrderService(repositories.orders);
  const fillService = new DefaultFillService(repositories.fills);

  // Start venue fill feeds before any strategy runs, so fills aren't missed.
  await venueBundles.paper.start();
  if (venueBundles.live) await venueBundles.live.start();

  // Startup order reconciliation: bring the venue, DB, and (empty) in-memory
  // executor state back into agreement before any strategy places new orders.
  // Runs against the active bundle (live when armed, else paper). Fails loud —
  // trips the kill switch if it can't confirm a flat book.
  const activeVenues = venueBundles.live ?? venueBundles.paper;
  await new StartupReconciler({
    venues: activeVenues,
    orders: repositories.orders,
    killSwitch,
    logger,
  }).reconcile();

  // Start runtimes for any strategies already enabled at startup.
  runtimeManager.reconcile();

  const app = buildHttpServer({
    logger,
    marketPairService,
    strategyService,
    killSwitch,
    store,
    detectionService,
    orderService,
    fillService,
    strategyRuntime: runtimeManager,
    ingestionHealth: () => ingestion.health(),
    venuesHealth: () => {
      // When armed, report the live venues' fill-feed socket status; otherwise
      // the paper venues (which report "paper").
      const bundle = venueBundles.live ?? venueBundles.paper;
      return {
        polymarket: bundle.polymarket.status(),
        kalshi: bundle.kalshi.status(),
      };
    },
  });
  await app.listen({ host: config.http.host, port: config.http.port });
  logger.info(
    { address: `${config.http.host}:${config.http.port}` },
    "http control plane listening",
  );

  // Graceful shutdown: stop accepting control-plane requests, then drain the
  // strategies (cancel-only + await in-flight orders/fills) before tearing down
  // ingestion, venues, and the datasource — so nothing is left half-placed.
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "shutting down");
    try {
      await app.close();
      await runtimeManager.shutdown();
      ingestion.close();
      await venueBundles.paper.close();
      if (venueBundles.live) await venueBundles.live.close();
      await dataSource.destroy();
      logger.info("shutdown complete");
      process.exit(0);
    } catch (err) {
      logger.error({ err }, "error during shutdown");
      process.exit(1);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.fatal({ err }, "failed to start");
  process.exit(1);
});
