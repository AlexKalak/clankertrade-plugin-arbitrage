import { z } from "zod";

/**
 * Env-based configuration, validated once at startup (fail-fast). No other
 * module should read `process.env` for these values — depend on `Config`.
 */

/** A bind address in Go-style `host:port` form, where an empty host means "all
 * interfaces". Parsed into a concrete `{ host, port }` for Fastify. */
function parseBindAddress(raw: string): { host: string; port: number } {
  const idx = raw.lastIndexOf(":");
  if (idx === -1) {
    throw new Error(`invalid bind address "${raw}" (expected host:port or :port)`);
  }
  const host = raw.slice(0, idx) || "0.0.0.0";
  const portStr = raw.slice(idx + 1);
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid port "${portStr}" in bind address "${raw}"`);
  }
  return { host, port };
}

const boolFromEnv = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

/** A decimal string (e.g. an edge or fee threshold). Kept as a string so the
 * value stays exact through `decimal.js`; never parsed to `number`. */
const decimalString = z
  .string()
  .refine((v) => /^-?\d+(\.\d+)?$/.test(v), "must be a decimal number");

const schema = z
  .object({
    DATABASE_DSN: z.string().min(1, "DATABASE_DSN is required"),
    HTTP_ADDRESS: z.string().default(":8082"),
    POLYMARKET_DATA_GRPC_ADDRESS: z.string().default("localhost:9090"),
    KALSHI_DATA_GRPC_ADDRESS: z.string().default("localhost:9091"),

    MIN_NET_EDGE: decimalString.default("0.01"),
    POLYMARKET_FEE_BPS: z.coerce.number().int().min(0).default(0),
    KALSHI_FEE_MODEL: z.string().optional(),

    EXECUTION_ENABLED: boolFromEnv.default("false"),
    KILL_SWITCH: boolFromEnv.default("false"),
    /** Hard cap on how many arbs this process may ever place, across every
     * strategy. `0` = unlimited. Set to `1` to prove out the live path with
     * exactly one arb per restart. */
    MAX_ARBS_PER_PROCESS: z.coerce.number().int().min(0).default(0),
    /** How often (ms) live venues poll their account balance. There is no balance
     * WebSocket, so executors size against this poll plus fill decrements between
     * polls (see `BalanceTracker`). Must be > 0. */
    BALANCE_POLL_MS: z.coerce.number().int().positive().default(1500),

    /** Filesystem path to the hex-encoded ECDSA private key that signs Polymarket
     * orders. A path, not the key itself: keeping the secret out of the
     * environment keeps it out of `/proc/<pid>/environ`, crash dumps, and child
     * processes. Read once at boot, and only when `EXECUTION_ENABLED`. */
    POLYMARKET_PRIVATE_KEY_PATH: z.string().optional(),
    /** How the CLOB should verify our order signatures, i.e. what kind of wallet
     * the private key signs for. Mirrors the SDK's `SignatureType`:
     * `0` EOA (the key *is* the funder), `1` POLY_PROXY, `2` POLY_GNOSIS_SAFE.
     * For `1`/`2` the key signs on behalf of a wallet it doesn't equal, so
     * `POLYMARKET_FUNDER_ADDRESS` must name that wallet. L2 API credentials are
     * not configured — they are derived from the private key at boot. */
    POLYMARKET_SIGNATURE_TYPE: z.coerce
      .number()
      .int()
      .min(0)
      .max(2)
      .default(0),
    POLYMARKET_CLOB_URL: z.string().default("https://clob.polymarket.com"),
    POLYMARKET_WS_URL: z
      .string()
      .default("wss://ws-subscriptions-clob.polymarket.com/ws/user"),
    POLYMARKET_CHAIN_ID: z.coerce.number().int().positive().default(137),
    POLYMARKET_FUNDER_ADDRESS: z.string().optional(),
    KALSHI_API_KEY_ID: z.string().optional(),
    /** Filesystem path to the RSA private key PEM Kalshi requests are signed
     * with. A path, not the key itself: a multi-line PEM does not survive `.env`
     * cleanly, and keeping the secret out of the environment keeps it out of
     * `/proc/<pid>/environ`, crash dumps, and child processes. Read once at boot,
     * and only when `EXECUTION_ENABLED`. */
    KALSHI_PRIVATE_KEY_PATH: z.string().optional(),
    KALSHI_API_BASE_URL: z
      .string()
      .default("https://api.elections.kalshi.com/trade-api/v2"),
    KALSHI_WS_URL: z
      .string()
      .default("wss://api.elections.kalshi.com/trade-api/ws/v2"),

    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
  })
  // Execution credentials are only required when the live path is armed.
  .superRefine((cfg, ctx) => {
    if (!cfg.EXECUTION_ENABLED) return;
    const required = [
      "POLYMARKET_PRIVATE_KEY_PATH",
      "KALSHI_API_KEY_ID",
      "KALSHI_PRIVATE_KEY_PATH",
    ] as const;
    for (const key of required) {
      if (!cfg[key]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `${key} is required when EXECUTION_ENABLED=true`,
        });
      }
    }
    // A proxy/safe signature type means the signer is not the funder, so the
    // funder must be named explicitly. Getting this wrong doesn't fail at boot,
    // it fails as rejected orders (or worse, orders against the wrong wallet).
    if (cfg.POLYMARKET_SIGNATURE_TYPE !== 0 && !cfg.POLYMARKET_FUNDER_ADDRESS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["POLYMARKET_FUNDER_ADDRESS"],
        message:
          "POLYMARKET_FUNDER_ADDRESS is required when POLYMARKET_SIGNATURE_TYPE is 1 (POLY_PROXY) or 2 (POLY_GNOSIS_SAFE)",
      });
    }
  });

export interface Config {
  databaseDsn: string;
  http: { host: string; port: number };
  polymarketDataGrpcAddress: string;
  kalshiDataGrpcAddress: string;

  minNetEdge: string;
  polymarketFeeBps: number;
  kalshiFeeModel: string | undefined;

  executionEnabled: boolean;
  killSwitch: boolean;
  /** Max arbs this process may ever place; `0` = unlimited. */
  maxArbsPerProcess: number;
  /** Live-venue balance poll interval (ms). */
  balancePollMs: number;

  credentials: {
    /** Path to the only Polymarket secret — the signing key, read from disk when
     * the live venue is armed. L2 API creds are derived from it at boot. */
    polymarketPrivateKeyPath: string | undefined;
    kalshiApiKeyId: string | undefined;
    /** Path to the Kalshi RSA private key PEM — the key is read from disk when
     * the live venue is armed, never held in the environment. */
    kalshiPrivateKeyPath: string | undefined;
  };

  polymarket: {
    clobUrl: string;
    wsUrl: string;
    chainId: number;
    /** SDK `SignatureType`: 0 EOA, 1 POLY_PROXY, 2 POLY_GNOSIS_SAFE. */
    signatureType: number;
    funderAddress: string | undefined;
  };
  kalshi: {
    apiBaseUrl: string;
    wsUrl: string;
  };

  logLevel: string;
}

/**
 * Load and validate configuration from the environment. Throws with an
 * aggregated, human-readable message on the first invalid config so the process
 * exits before doing any work.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new Error(`invalid configuration:\n${details}`);
  }
  const c = parsed.data;
  return {
    databaseDsn: c.DATABASE_DSN,
    http: parseBindAddress(c.HTTP_ADDRESS),
    polymarketDataGrpcAddress: c.POLYMARKET_DATA_GRPC_ADDRESS,
    kalshiDataGrpcAddress: c.KALSHI_DATA_GRPC_ADDRESS,

    minNetEdge: c.MIN_NET_EDGE,
    polymarketFeeBps: c.POLYMARKET_FEE_BPS,
    kalshiFeeModel: c.KALSHI_FEE_MODEL,

    executionEnabled: c.EXECUTION_ENABLED,
    killSwitch: c.KILL_SWITCH,
    maxArbsPerProcess: c.MAX_ARBS_PER_PROCESS,
    balancePollMs: c.BALANCE_POLL_MS,

    credentials: {
      polymarketPrivateKeyPath: c.POLYMARKET_PRIVATE_KEY_PATH,
      kalshiApiKeyId: c.KALSHI_API_KEY_ID,
      kalshiPrivateKeyPath: c.KALSHI_PRIVATE_KEY_PATH,
    },

    polymarket: {
      clobUrl: c.POLYMARKET_CLOB_URL,
      wsUrl: c.POLYMARKET_WS_URL,
      signatureType: c.POLYMARKET_SIGNATURE_TYPE,
      chainId: c.POLYMARKET_CHAIN_ID,
      funderAddress: c.POLYMARKET_FUNDER_ADDRESS,
    },
    kalshi: {
      apiBaseUrl: c.KALSHI_API_BASE_URL,
      wsUrl: c.KALSHI_WS_URL,
    },

    logLevel: c.LOG_LEVEL,
  };
}
