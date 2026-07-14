import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import type { Outcome } from "../domain/types.js";
import type { ProtoGrpcType as PolymarketProto } from "../proto/generated/polymarket_data.js";
import type { ProtoGrpcType as KalshiProto } from "../proto/generated/kalshi_data.js";
import type { OrderBook__Output as PolymarketOrderBook } from "../proto/generated/polymarketdata/v1/OrderBook.js";
import type { OrderBook__Output as KalshiOrderBook } from "../proto/generated/kalshidata/v1/OrderBook.js";
import type { PolymarketDataServiceClient } from "../proto/generated/polymarketdata/v1/PolymarketDataService.js";
import type { KalshiDataServiceClient } from "../proto/generated/kalshidata/v1/KalshiDataService.js";
import type { KalshiStreamOpener } from "./kalshi-client.js";
import type { DataStream } from "./managed-stream.js";
import { toProtoOutcome } from "./normalize.js";
import type { PolymarketStreamOpener } from "./polymarket-client.js";

// Must mirror the flags used for `proto-loader-gen-types` so runtime shapes
// match the generated types (camelCase fields, string enums/longs).
const LOAD_OPTIONS: protoLoader.Options = {
  keepCase: false,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
};

const protoDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../proto");

function loadProto<T>(file: string): T {
  const def = protoLoader.loadSync(resolve(protoDir, file), LOAD_OPTIONS);
  return grpc.loadPackageDefinition(def) as unknown as T;
}

export function createPolymarketGrpcClient(
  address: string,
): PolymarketDataServiceClient {
  const proto = loadProto<PolymarketProto>("polymarket_data.proto");
  return new proto.polymarketdata.v1.PolymarketDataService(
    address,
    grpc.credentials.createInsecure(),
  );
}

export function createKalshiGrpcClient(address: string): KalshiDataServiceClient {
  const proto = loadProto<KalshiProto>("kalshi_data.proto");
  return new proto.kalshidata.v1.KalshiDataService(
    address,
    grpc.credentials.createInsecure(),
  );
}

/** Stream opener backed by a live Polymarket gRPC client. Subscribes by
 * `(conditionId, outcome)` — the by-token-id RPC is not a supported ingest path. */
export function polymarketStreamOpener(
  client: PolymarketDataServiceClient,
): PolymarketStreamOpener {
  return (conditionId, outcome: Outcome) =>
    client.subscribeToOrderBook({
      conditionId,
      outcome: toProtoOutcome(outcome),
    }) as DataStream<PolymarketOrderBook>;
}

/** Stream opener backed by a live Kalshi gRPC client. */
export function kalshiStreamOpener(
  client: KalshiDataServiceClient,
): KalshiStreamOpener {
  return (marketTicker, outcome: Outcome) =>
    client.subscribeToOrderBook({
      marketTicker,
      outcome: toProtoOutcome(outcome),
    }) as DataStream<KalshiOrderBook>;
}
