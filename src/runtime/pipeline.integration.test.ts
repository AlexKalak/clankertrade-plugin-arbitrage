import { resolve } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CreateDetectionInput,
  CreateFillInput,
  CreateOrderInput,
  Detection,
  DetectionRepository,
  Fill,
  FillRepository,
  ListOrdersQuery,
  MarketPair,
  Order,
  OrderRepository,
  StrategyConfig,
  UpdateOrderInput,
} from "../repository/index.js";
import { InMemoryKillSwitchService } from "../service/index.js";
import { DefaultMarketStateStore } from "../state/index.js";
import { silentLogger } from "../testing/logger.js";
import {
  ArbitrageStrategy,
  DebouncedDetectionRecorder,
  TradingExecutor,
  buildArbitrageDetector,
} from "../strategy/index.js";
import { PaperVenue, venueServices } from "../venue/index.js";
import {
  IngestionService,
  KalshiDataClient,
  PolymarketDataClient,
} from "../ingestion/index.js";
import type { DataStream } from "../ingestion/managed-stream.js";
import type { OrderBook__Output as PolymarketOrderBook } from "../proto/generated/polymarketdata/v1/OrderBook.js";
import type { OrderBook__Output as KalshiOrderBook } from "../proto/generated/kalshidata/v1/OrderBook.js";

// Full-pipeline integration test: two in-process fake data-plugin gRPC servers
// feed the real ingestion clients → shared state store → ArbitrageStrategy →
// pure detector → TradingExecutor bound to paper venues. Nothing is mocked on
// the hot path except the two upstream gRPC servers and the persistence ports
// (in-memory). Proves an arb detected from real streamed books drives a full
// dry-run execution cycle (both legs placed, filled, reconciled, persisted).

const LOAD_OPTIONS: protoLoader.Options = {
  keepCase: false,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function loadService(file: string, path: string[]): any {
  const pkg = grpc.loadPackageDefinition(
    protoLoader.loadSync(resolve("proto", file), LOAD_OPTIONS),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ) as any;
  return path.reduce((acc, k) => acc[k], pkg);
}

const PolymarketService = loadService("polymarket_data.proto", [
  "polymarketdata",
  "v1",
  "PolymarketDataService",
]);
const KalshiService = loadService("kalshi_data.proto", [
  "kalshidata",
  "v1",
  "KalshiDataService",
]);

interface Level {
  price: string;
  size: string;
}

/** Per-outcome ask ladder each venue serves for its conditionId/ticker. */
const PM_ASKS: Record<string, Level[]> = {
  OUTCOME_SIDE_YES: [{ price: "0.40", size: "100" }],
  OUTCOME_SIDE_NO: [{ price: "0.65", size: "100" }],
};
const KALSHI_ASKS: Record<string, Level[]> = {
  OUTCOME_SIDE_YES: [{ price: "0.50", size: "100" }],
  OUTCOME_SIDE_NO: [{ price: "0.55", size: "100" }],
};
// Direction 1 (aligned): buy PM-YES @0.40 + buy Kalshi-NO @0.55 ⇒ 1-0.40-0.55 =
// 0.05 net edge, size 100. Direction 2 is unprofitable (1-0.65-0.50 < 0).

function startPolymarketServer(port: number): Promise<{ server: grpc.Server; port: number }> {
  const server = new grpc.Server();
  server.addService(PolymarketService.service, {
    subscribeToOrderBook: (
      call: grpc.ServerWritableStream<{ conditionId: string; outcome: string }, unknown>,
    ) => {
      call.write({
        tokenId: "tok",
        conditionId: call.request.conditionId,
        marketId: "mkt",
        outcome: call.request.outcome,
        lastUpdatedAt: "",
        bids: [],
        asks: PM_ASKS[call.request.outcome] ?? [],
        sourceTimestamp: new Date().toISOString(),
      });
    },
  });
  return bind(server, port);
}

function startKalshiServer(port: number): Promise<{ server: grpc.Server; port: number }> {
  const server = new grpc.Server();
  server.addService(KalshiService.service, {
    subscribeToOrderBook: (
      call: grpc.ServerWritableStream<{ marketTicker: string; outcome: string }, unknown>,
    ) => {
      call.write({
        marketTicker: call.request.marketTicker,
        outcome: call.request.outcome,
        lastUpdatedAt: "",
        bids: [],
        asks: KALSHI_ASKS[call.request.outcome] ?? [],
        sourceTimestamp: new Date().toISOString(),
      });
    },
  });
  return bind(server, port);
}

function bind(
  server: grpc.Server,
  port: number,
): Promise<{ server: grpc.Server; port: number }> {
  return new Promise((res, rej) => {
    server.bindAsync(
      `127.0.0.1:${port}`,
      grpc.ServerCredentials.createInsecure(),
      (err, boundPort) => (err ? rej(err) : res({ server, port: boundPort })),
    );
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timeout waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ---- In-memory persistence fakes (only the methods the hot path uses) ----

function fakeOrders() {
  const rows: Order[] = [];
  let seq = 0;
  const repo: OrderRepository = {
    async create(input: CreateOrderInput): Promise<Order> {
      const row = {
        id: `o-${++seq}`,
        filledSize: "0",
        status: "pending",
        externalOrderId: null,
        error: null,
        metadata: null,
        ...input,
      } as unknown as Order;
      rows.push(row);
      return row;
    },
    async findById(id) {
      return rows.find((r) => r.id === id) ?? null;
    },
    async findByClientOrderId(cid) {
      return rows.find((r) => r.clientOrderId === cid) ?? null;
    },
    async update() {
      return null;
    },
    async updateByClientOrderId(cid: string, patch: UpdateOrderInput) {
      const row = rows.find((r) => r.clientOrderId === cid);
      if (!row) return null;
      if (patch.status !== undefined) row.status = patch.status;
      if (patch.filledSize !== undefined) row.filledSize = patch.filledSize;
      if (patch.externalOrderId !== undefined) row.externalOrderId = patch.externalOrderId;
      if (patch.error !== undefined) row.error = patch.error;
      if (patch.metadata !== undefined) row.metadata = patch.metadata;
      return row;
    },
    async list(q: ListOrdersQuery = {}) {
      return rows.filter((r) => (q.status ? r.status === q.status : true));
    },
  };
  return { repo, rows };
}

function fakeFills() {
  const rows: Fill[] = [];
  let seq = 0;
  const repo: FillRepository = {
    async record(input: CreateFillInput): Promise<Fill> {
      const existing = rows.find(
        (r) => r.venue === input.venue && r.externalTradeId === input.externalTradeId,
      );
      if (existing) return existing;
      const row = { id: `f-${++seq}`, ...input } as unknown as Fill;
      rows.push(row);
      return row;
    },
    async findByVenueTradeId(venue, tradeId) {
      return rows.find((r) => r.venue === venue && r.externalTradeId === tradeId) ?? null;
    },
    async list() {
      return rows;
    },
  };
  return { repo, rows };
}

function fakeDetections() {
  const rows: Detection[] = [];
  let seq = 0;
  const repo: DetectionRepository = {
    async create(input: CreateDetectionInput): Promise<Detection> {
      const row = { id: `d-${++seq}`, ...input } as unknown as Detection;
      rows.push(row);
      return row;
    },
    async list() {
      return rows;
    },
  };
  return { repo, rows };
}

const pair = {
  id: "pair-1",
  orientation: "aligned",
  polymarketConditionId: "pm-cond",
  polymarketYesTokenId: "pm-yes",
  polymarketNoTokenId: "pm-no",
  kalshiMarketTicker: "K-TICK",
} as MarketPair;

const config = {
  id: "strat-1",
  marketPairId: pair.id,
  type: "arbitrage",
  enabled: true,
  dryRun: true,
  minPositionSize: "0",
  maxPositionSize: "0",
  maxNotional: "0",
  params: { minNetEdge: "0.01" } as Record<string, unknown>,
} as StrategyConfig;

describe("pipeline integration (real gRPC → store → strategy → paper executor)", () => {
  let cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanup.reverse()) await fn();
    cleanup = [];
  });

  it("detects an arb from streamed books and runs a full dry-run execution cycle", async () => {
    const pm = await startPolymarketServer(0);
    const kalshi = await startKalshiServer(0);
    cleanup.push(() => pm.server.forceShutdown());
    cleanup.push(() => kalshi.server.forceShutdown());

    const pmGrpc = new PolymarketService(
      `127.0.0.1:${pm.port}`,
      grpc.credentials.createInsecure(),
    );
    const kalshiGrpc = new KalshiService(
      `127.0.0.1:${kalshi.port}`,
      grpc.credentials.createInsecure(),
    );
    cleanup.push(() => pmGrpc.close());
    cleanup.push(() => kalshiGrpc.close());

    const pmClient = new PolymarketDataClient(
      (conditionId, outcome) =>
        pmGrpc.subscribeToOrderBook({
          conditionId,
          outcome: outcome === "YES" ? "OUTCOME_SIDE_YES" : "OUTCOME_SIDE_NO",
        }) as DataStream<PolymarketOrderBook>,
      silentLogger,
    );
    const kalshiClient = new KalshiDataClient(
      (marketTicker, outcome) =>
        kalshiGrpc.subscribeToOrderBook({
          marketTicker,
          outcome: outcome === "YES" ? "OUTCOME_SIDE_YES" : "OUTCOME_SIDE_NO",
        }) as DataStream<KalshiOrderBook>,
      silentLogger,
    );

    const ingestion = new IngestionService(pmClient, kalshiClient, silentLogger);
    const store = new DefaultMarketStateStore(ingestion, silentLogger);
    ingestion.bindStore(store);
    cleanup.push(() => ingestion.close());

    const orders = fakeOrders();
    const fills = fakeFills();
    const detections = fakeDetections();
    const killSwitch = new InMemoryKillSwitchService(false, silentLogger);

    const venues = venueServices(
      new PaperVenue("polymarket", silentLogger),
      new PaperVenue("kalshi", silentLogger),
    );
    await venues.start();
    cleanup.push(() => venues.close());

    const executor = new TradingExecutor({
      config,
      pair,
      venues,
      orders: orders.repo,
      fills: fills.repo,
      killSwitch,
      dryRun: true,
      logger: silentLogger,
    });
    const strategy = new ArbitrageStrategy({
      config,
      pair,
      store,
      detector: buildArbitrageDetector(config, {
        minNetEdge: "0.01",
        polymarketFeeBps: 0,
        kalshiFeeModel: undefined,
      }),
      executor,
      recorder: new DebouncedDetectionRecorder(detections.repo, silentLogger, 0),
      killSwitch,
      venues,
      logger: silentLogger,
    });

    strategy.start();
    cleanup.push(() => strategy.drain());

    // Both legs place, fill, and reconcile through the real executor/paper venue.
    await waitFor(() => fills.rows.length >= 2);

    // Exactly one arb cycle: two legs, both filled, two fills recorded.
    expect(orders.rows).toHaveLength(2);
    expect(orders.rows.every((o) => o.status === "filled")).toBe(true);
    expect(orders.rows.every((o) => o.dryRun === true)).toBe(true);

    const venuesTraded = orders.rows.map((o) => o.venue).sort();
    expect(venuesTraded).toEqual(["kalshi", "polymarket"]);

    expect(fills.rows).toHaveLength(2);
    // A polymarket leg on the resolved YES token id, a kalshi leg on the ticker.
    const pmLeg = orders.rows.find((o) => o.venue === "polymarket");
    expect(pmLeg?.marketKey).toBe("pm-yes");
    expect(pmLeg?.outcome).toBe("YES");
    const kalshiLeg = orders.rows.find((o) => o.venue === "kalshi");
    expect(kalshiLeg?.marketKey).toBe("K-TICK");
    expect(kalshiLeg?.outcome).toBe("NO");

    // The detection was recorded with the expected net edge.
    const arb = detections.rows.find((d) => d.kind === "arb_edge");
    expect(arb).toBeDefined();
    expect(arb!.netEdge).toBe("0.05");
    expect(arb!.maxSize).toBe("100");
  });
});
