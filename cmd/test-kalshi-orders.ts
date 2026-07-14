/**
 * Manual test: place and track one order on the LIVE Kalshi exchange.
 *
 *   npx tsx cmd/test-kalshi-orders.ts            # inspect only, sends nothing
 *   npx tsx cmd/test-kalshi-orders.ts --place    # places a REAL order
 *
 * Reads `.env` for credentials exactly as the plugin does, so a successful run
 * proves the same wiring the executor will use: RSA key file → PSS-signed REST
 * → IOC order → user WebSocket fill feed.
 *
 * `EXECUTION_ENABLED` is not consulted. This script *is* the arming decision —
 * running it with `--place` is the explicit act.
 */
import "dotenv/config";
import { loadConfig } from "../src/config/index.js";
import { logger } from "../src/logger.js";
import { KalshiRestClient, KalshiVenue } from "../src/venue/index.js";
import { loadKalshiPrivateKey } from "../src/venue/factory.js";
import type { PlaceOrderCommand } from "../src/venue/index.js";
import { exerciseVenue, main, manualClientOrderId, parseFlags } from "./shared.js";

// ─────────────────────────────────────────────────────────────────────────────
// THE ORDER. Every field is hardcoded on purpose — edit here, not via argv, so
// a typo in a shell history can never resize a live order.
//
// `marketKey` is the Kalshi **market ticker** (e.g. `KXBTCD-25JUL0917-T60000`),
// not an event or series ticker. The venue places IOC: this crosses immediately
// at `limitPrice` or better, or it is cancelled. It never rests.
//
// `limitPrice` is a decimal-string probability in (0, 1) — the price of the
// contract named by `outcome`. `size` is a contract count.
//
// Kalshi quotes its book entirely in YES terms, so the venue rewrites a NO leg
// as the opposite bid/ask at the complement: `buy NO @ 0.44` is sent as
// `{ side: "ask", price: "0.5600" }`. Expect the venue's own records — and the
// fills that come back — to describe your NO position as a YES order.
// ─────────────────────────────────────────────────────────────────────────────
const ORDER = {
  /** Market ticker of the contract to trade. */
  marketKey: "KXNEXTTEAMNBA-26LJAM-CLE",
  /** `YES` or `NO` — which contract. */
  outcome: "YES",
  /** `buy` or `sell` — what you do with that contract. */
  side: "buy",
  /** Worst price to accept, as a decimal probability. "0.01" ⇒ 1¢. */
  limitPrice: "0.01",
  /** Contracts (whole number). Keep this at 1 for a first live run. */
  size: "1",
} as const;

main(async () => {
  const config = loadConfig();
  const { kalshiApiKeyId, kalshiPrivateKeyPath } = config.credentials;
  if (!kalshiApiKeyId || !kalshiPrivateKeyPath) {
    throw new Error(
      "KALSHI_API_KEY_ID / KALSHI_PRIVATE_KEY_PATH are not set (see .env.example)",
    );
  }
  if (ORDER.marketKey.startsWith("REPLACE_")) {
    throw new Error(
      `edit ORDER.marketKey in ${import.meta.filename} — it needs a real Kalshi market ticker`,
    );
  }

  const privateKeyPem = loadKalshiPrivateKey(kalshiPrivateKeyPath, logger);
  const rest = new KalshiRestClient({ apiKeyId: kalshiApiKeyId, privateKeyPem }, logger, {
    baseUrl: config.kalshi.apiBaseUrl,
  });
  const venue = new KalshiVenue(rest, logger, { wsUrl: config.kalshi.wsUrl });

  console.log("apiKeyId:", kalshiApiKeyId);
  console.log("baseUrl:", config.kalshi.apiBaseUrl);

  const cmd: PlaceOrderCommand = {
    clientOrderId: manualClientOrderId(),
    venue: "kalshi",
    marketKey: ORDER.marketKey,
    outcome: ORDER.outcome,
    side: ORDER.side,
    orderType: "limit",
    timeInForce: "gtc",
    limitPrice: ORDER.limitPrice,
    size: ORDER.size,
  };

  await exerciseVenue(venue, cmd, parseFlags(), logger);
});
