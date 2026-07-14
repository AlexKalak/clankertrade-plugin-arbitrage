import { resolve } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { afterEach, describe, expect, it } from "vitest";
import { DefaultMarketStateStore } from "../state/index.js";
import { silentLogger } from "../testing/logger.js";
import { IngestionService } from "./ingestion-service.js";
import type { DataStream } from "./managed-stream.js";
import { PolymarketDataClient } from "./polymarket-client.js";
import type { OrderBook__Output as PolymarketOrderBook } from "../proto/generated/polymarketdata/v1/OrderBook.js";
import type { VenueDataClient } from "./types.js";

// The raw gRPC client and the opener are inlined here so the test is fully
// self-contained against an in-process fake server. The trivial glue in grpc.ts
// (`createPolymarketGrpcClient`/`polymarketStreamOpener`) is exercised by the
// live boot smoke check instead; everything correctness-bearing —
// PolymarketDataClient, ManagedStream reconnect, IngestionService, the store,
// and normalization — is the real production code path.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const pkg = grpc.loadPackageDefinition(
  protoLoader.loadSync(resolve("proto", "polymarket_data.proto"), {
    keepCase: false,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) as any;
const PolymarketService = pkg.polymarketdata.v1.PolymarketDataService;

function makeBook(conditionId: string, bidPrice: string) {
  return {
    tokenId: "tok",
    conditionId,
    marketId: "mkt",
    outcome: "OUTCOME_SIDE_YES",
    lastUpdatedAt: "",
    bids: [{ price: bidPrice, size: "100" }],
    asks: [{ price: "0.99", size: "5" }],
    sourceTimestamp: "2026-07-06T00:00:00Z",
  };
}

function startFakeServer(
  port: number,
  bidPrice: string,
): Promise<{ server: grpc.Server; port: number }> {
  const server = new grpc.Server();
  server.addService(PolymarketService.service, {
    subscribeToOrderBook: (
      call: grpc.ServerWritableStream<
        { conditionId: string; outcome: string },
        unknown
      >,
    ) => {
      call.write(makeBook(call.request.conditionId, bidPrice));
      // leave the stream open (long-lived subscription)
    },
  });
  return new Promise((res, rej) => {
    server.bindAsync(
      `127.0.0.1:${port}`,
      grpc.ServerCredentials.createInsecure(),
      (err, boundPort) => (err ? rej(err) : res({ server, port: boundPort })),
    );
  });
}

function stopServer(server: grpc.Server): void {
  // Hard kill: forceShutdown drops open streams immediately (tryShutdown would
  // block on our long-lived subscription). This is the upstream "dying".
  server.forceShutdown();
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timeout waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const noopKalshi: VenueDataClient = {
  setBookSink() { },
  subscribe() { },
  unsubscribe() { },
  health: () => ({ subscriptions: 0, connected: 0, reconnecting: 0 }),
  close() { },
};

describe("ingestion → store integration", () => {
  let cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanup.reverse()) await fn();
    cleanup = [];
  });

  it("streams a normalized book into the store and resubscribes after the upstream is killed", async () => {
    const { server: server1, port } = await startFakeServer(0, "0.60");
    const grpcClient = new PolymarketService(
      `127.0.0.1:${port}`,
      grpc.credentials.createInsecure(),
    );
    const opener = (
      conditionId: string,
      outcome: string,
    ): DataStream<PolymarketOrderBook> =>
      grpcClient.subscribeToOrderBook({
        conditionId,
        outcome,
      }) as DataStream<PolymarketOrderBook>;
    const pmClient = new PolymarketDataClient(opener, silentLogger);
    cleanup.push(() => grpcClient.close());
    const ingestion = new IngestionService(pmClient, noopKalshi, silentLogger);
    const store = new DefaultMarketStateStore(ingestion, silentLogger);
    ingestion.bindStore(store);
    cleanup.push(() => ingestion.close());

    // Subscribe → upstream stream opens → normalized book lands in the store.
    store.subscribe("polymarket", "cond-1", "YES", () => { });
    await waitFor(() => store.getBook("polymarket", "cond-1", "YES") !== undefined);

    const first = store.getBook("polymarket", "cond-1", "YES");
    expect(first?.venue).toBe("polymarket");
    expect(first?.outcome).toBe("YES");
    expect(first?.bids[0]?.price).toBe("0.60");

    // Kill the upstream → the managed stream should enter reconnect.
    stopServer(server1);
    await waitFor(() => pmClient.health().reconnecting === 1, 8000);

    // Bring it back on the SAME port with a new price → the client reconnects,
    // resubscribes, and the fresh book flows through.
    const { server: server2 } = await startFakeServer(port, "0.72");
    cleanup.push(() => stopServer(server2));
    await waitFor(
      () => store.getBook("polymarket", "cond-1", "YES")?.bids[0]?.price === "0.72",
      12_000,
    );

    expect(pmClient.health().reconnecting).toBe(0);
    expect(store.getBook("polymarket", "cond-1", "YES")?.bids[0]?.price).toBe("0.72");
  });
});
