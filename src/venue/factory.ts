import {
  ClobClient,
  SignatureTypeV2,
  type ApiKeyCreds,
  type Chain,
} from "@polymarket/clob-client-v2";
import { createPrivateKey } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { Wallet } from "ethers";
import type { Config } from "../config/index.js";
import type { Logger } from "../logger.js";
import { KalshiRestClient } from "./kalshi-rest.js";
import { KalshiVenue } from "./kalshi-venue.js";
import { PaperVenue } from "./paper-venue.js";
import { PolymarketVenue } from "./polymarket-venue.js";
import { venueServices, type VenueServices } from "./types.js";

/**
 * The two venue bundles the runtime chooses between per strategy:
 * - `paper` — always built; used whenever a strategy runs dry-run (which is
 *   *every* strategy when `EXECUTION_ENABLED` is off).
 * - `live` — the armed path; built only when `EXECUTION_ENABLED` is on (config
 *   validation guarantees credentials are present). `null` otherwise.
 */
export interface VenueBundles {
  paper: VenueServices;
  live: VenueServices | null;
}

/** Build the venue bundles from config. Live venues are constructed only when
 * execution is enabled, so the default (disabled) boot never touches a real
 * venue SDK or credential. Async because arming the live path derives Polymarket
 * L2 API credentials from the private key, which is a call to the CLOB. */
export async function buildVenueServices(
  config: Config,
  logger: Logger,
): Promise<VenueBundles> {
  const paper = venueServices(
    new PaperVenue("polymarket", logger),
    new PaperVenue("kalshi", logger),
  );

  if (!config.executionEnabled) {
    return { paper, live: null };
  }

  const live = venueServices(
    await buildPolymarketVenue(config, logger),
    buildKalshiVenue(config, logger),
  );
  logger.warn("EXECUTION_ENABLED — live venue services armed");
  return { paper, live };
}

/**
 * Build the live Polymarket venue. The private key is the only Polymarket secret
 * we hold: the L2 API credentials (key/secret/passphrase) that authenticate
 * order placement and the user WebSocket are *derived* from it at boot rather
 * than configured, so there is one secret to rotate instead of four.
 *
 * Two clients are constructed on purpose. The first has L1 auth only (signer, no
 * creds) — enough to derive; the second carries the resolved creds and is the
 * one that trades.
 */
async function buildPolymarketVenue(
  config: Config,
  logger: Logger,
): Promise<PolymarketVenue> {
  const { polymarketPrivateKeyPath } = config.credentials;
  if (!polymarketPrivateKeyPath) {
    throw new Error("polymarket credentials missing while EXECUTION_ENABLED");
  }
  const signer = loadPolymarketSigner(polymarketPrivateKeyPath, logger);
  const chainId = config.polymarket.chainId as Chain;
  const signatureType = config.polymarket.signatureType as SignatureTypeV2;

  const l1 = new ClobClient({ host: config.polymarket.clobUrl, chain: chainId, signer });
  const creds = await resolveApiCreds(l1, logger);

  const client = new ClobClient({
    host: config.polymarket.clobUrl,
    chain: chainId,
    signer,
    creds,
    signatureType,
    funderAddress: config.polymarket.funderAddress,
  });
  logger.info(
    {
      signer: signer.address,
      signatureType,
      funderAddress: config.polymarket.funderAddress ?? signer.address,
    },
    "polymarket live venue armed",
  );
  return new PolymarketVenue(client, logger, {
    feeRateBps: config.polymarketFeeBps,
    wsUrl: config.polymarket.wsUrl,
    apiCreds: creds,
    balancePollMs: config.balancePollMs,
  });
}

/**
 * Resolve this signer's L2 API credentials: derive the existing key, and only if
 * that fails create a new one. Derivation is deterministic in the signer + nonce
 * and idempotent, so the common path (a key already exists) is a single GET and
 * every restart yields the same credentials. Creation is the first-run path.
 *
 * The CLOB signals "no key to derive" by *resolving* with an error-shaped body
 * rather than rejecting, so a missing `key` is treated the same as a throw.
 * Neither path is allowed to fail silently: if we end up without a key we throw
 * and the process never arms.
 */
export async function resolveApiCreds(
  client: Pick<ClobClient, "deriveApiKey" | "createApiKey">,
  logger: Logger,
): Promise<ApiKeyCreds> {
  try {
    const derived = await client.deriveApiKey();
    if (derived?.key) {
      logger.info({ apiKey: derived.key }, "derived polymarket api credentials");
      return derived;
    }
    logger.warn("polymarket api key derivation returned no key — creating one");
  } catch (err) {
    logger.warn({ err }, "polymarket api key derivation failed — creating one");
  }

  const created = await client.createApiKey();
  if (!created?.key) {
    throw new Error(
      "could not derive or create polymarket api credentials for this private key",
    );
  }
  logger.info({ apiKey: created.key }, "created polymarket api credentials");
  return created;
}

function buildKalshiVenue(config: Config, logger: Logger): KalshiVenue {
  const { kalshiApiKeyId, kalshiPrivateKeyPath } = config.credentials;
  if (!kalshiApiKeyId || !kalshiPrivateKeyPath) {
    throw new Error("kalshi credentials missing while EXECUTION_ENABLED");
  }
  const privateKeyPem = loadKalshiPrivateKey(kalshiPrivateKeyPath, logger);
  const rest = new KalshiRestClient(
    { apiKeyId: kalshiApiKeyId, privateKeyPem },
    logger,
    { baseUrl: config.kalshi.apiBaseUrl },
  );
  return new KalshiVenue(rest, logger, {
    wsUrl: config.kalshi.wsUrl,
    balancePollMs: config.balancePollMs,
  });
}

/**
 * Read a secret from disk, naming the env var in any failure so a bad path stops
 * the boot with something actionable. Never log the contents. The mode check is
 * advisory: a key readable by group or world is a finding, not a reason to
 * refuse to trade.
 */
function readSecretFile(path: string, envVar: string, logger: Logger): string {
  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`cannot read ${envVar} "${path}": ${reason}`);
  }

  try {
    const mode = statSync(path).mode & 0o077;
    if (mode !== 0) {
      logger.warn(
        { path, envVar, mode: mode.toString(8) },
        "private key is readable beyond its owner — tighten to 0600",
      );
    }
  } catch {
    // Best-effort advisory only; the secret already read.
  }

  return contents;
}

/**
 * Read the Kalshi RSA private key and prove it parses before the venue is armed.
 * A malformed key otherwise surfaces as every signed request failing at runtime.
 * The parsed key is discarded — `KalshiRestClient` signs from the PEM text — we
 * only want `createPrivateKey`'s validation.
 */
export function loadKalshiPrivateKey(path: string, logger: Logger): string {
  const pem = readSecretFile(path, "KALSHI_PRIVATE_KEY_PATH", logger);
  try {
    createPrivateKey(pem);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `KALSHI_PRIVATE_KEY_PATH "${path}" is not a valid private key PEM: ${reason}`,
    );
  }
  return pem;
}

/**
 * Read the Polymarket signing key and turn it into the wallet that signs orders.
 * The file holds a hex-encoded ECDSA key, with or without the `0x` prefix;
 * surrounding whitespace is stripped so a trailing newline (which every sane
 * editor adds) doesn't invalidate it.
 *
 * The underlying error is deliberately *not* chained: ethers embeds the rejected
 * value verbatim in its message (`invalid hexlify value ... value="0xdeadbeef"`),
 * so propagating it would print the private key to stderr and into any log
 * aggregator. Only the path and ethers' error code escape.
 */
export function loadPolymarketSigner(path: string, logger: Logger): Wallet {
  const raw = readSecretFile(path, "POLYMARKET_PRIVATE_KEY_PATH", logger).trim();
  try {
    return new Wallet(raw);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    throw new Error(
      `POLYMARKET_PRIVATE_KEY_PATH "${path}" is not a valid hex private key` +
        `${code ? ` (${code})` : ""} — expected 64 hex characters, 0x prefix optional`,
    );
  }
}
