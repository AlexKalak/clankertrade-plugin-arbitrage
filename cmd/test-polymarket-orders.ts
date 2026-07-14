/**
 * Manual test: place and track one order on the LIVE Polymarket CLOB.
 *
 *   npx tsx cmd/test-polymarket-orders.ts            # inspect only, sends nothing
 *   npx tsx cmd/test-polymarket-orders.ts --place    # places a REAL order
 *
 * Reads `.env` for credentials exactly as the plugin does, so a successful run
 * proves the same wiring the executor will use: key file → derived L2 creds →
 * signed FAK order → user-channel fill feed.
 *
 * `EXECUTION_ENABLED` is not consulted. This script *is* the arming decision —
 * running it with `--place` is the explicit act.
 */
import "dotenv/config";
import { ClobClient, SignatureTypeV2, type Chain } from "@polymarket/clob-client-v2";
import { loadConfig } from "../src/config/index.js";
import { logger } from "../src/logger.js";
import { PolymarketVenue } from "../src/venue/index.js";
import { loadPolymarketSigner, resolveApiCreds } from "../src/venue/factory.js";
import type { PlaceOrderCommand } from "../src/venue/index.js";
import { exerciseVenue, main, manualClientOrderId, parseFlags } from "./shared.js";

// ─────────────────────────────────────────────────────────────────────────────
// THE ORDER. Every field is hardcoded on purpose — edit here, not via argv, so
// a typo in a shell history can never resize a live order.
//
// `marketKey` is the Polymarket **tokenId** (the ERC-1155 id of one outcome),
// not a conditionId. Get it from the market's `clobTokenIds`. The venue places
// FAK: this crosses the book immediately at `limitPrice` or better, or it is
// killed. It never rests.
//
// `limitPrice` must be a multiple of the market's tick size (usually 0.01, or
// 0.001 on tight markets) or the CLOB rejects it. `size` is in shares.
// ─────────────────────────────────────────────────────────────────────────────
const ORDER = {
  /** tokenId of the outcome to trade. */
  marketKey: "55764212211467781322980371912612507865974994976253196346176314491480419639168",
  /** Which side of the binary market `marketKey` refers to. */
  outcome: "YES",
  /** `buy` crosses the ask; `sell` crosses the bid. */
  side: "buy",
  /** Worst price to accept, as a decimal string in [0, 1]. */
  limitPrice: "0.3",
  /** Shares. Keep this at the venue minimum for a first live run. */
  size: "5",
} as const;

main(async () => {
  const config = loadConfig();
  const { polymarketPrivateKeyPath } = config.credentials;
  if (!polymarketPrivateKeyPath) {
    throw new Error("POLYMARKET_PRIVATE_KEY_PATH is not set (see .env.example)");
  }
  if (ORDER.marketKey.startsWith("REPLACE_")) {
    throw new Error(
      `edit ORDER.marketKey in ${import.meta.filename} — it needs a real Polymarket tokenId`,
    );
  }

  const signer = loadPolymarketSigner(polymarketPrivateKeyPath, logger);
  const chainId = config.polymarket.chainId as Chain;

  // Same two-step as the factory: an L1-only client derives the L2 creds, then
  // the trading client is built with them.
  const creds = await resolveApiCreds(
    new ClobClient({ host: config.polymarket.clobUrl, chain: chainId, signer }),
    logger,
  );
  const client = new ClobClient({
    host: config.polymarket.clobUrl,
    chain: chainId,
    signer,
    creds,
    signatureType: config.polymarket.signatureType as SignatureTypeV2,
    funderAddress: config.polymarket.funderAddress,
  });

  console.log("signer:", signer.address);
  console.log("signatureType:", config.polymarket.signatureType);
  console.log("funder:", config.polymarket.funderAddress ?? signer.address);

  const venue = new PolymarketVenue(client, logger, {
    feeRateBps: config.polymarketFeeBps,
    wsUrl: config.polymarket.wsUrl,
    apiCreds: creds,
  });

  const cmd: PlaceOrderCommand = {
    clientOrderId: manualClientOrderId(),
    venue: "polymarket",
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
