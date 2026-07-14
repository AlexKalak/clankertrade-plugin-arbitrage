import type { ApiKeyCreds, ClobClient } from "@polymarket/clob-client-v2";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet } from "ethers";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { silentLogger } from "../testing/logger.js";
import {
  buildVenueServices,
  loadKalshiPrivateKey,
  loadPolymarketSigner,
  resolveApiCreds,
} from "./factory.js";

const CREDS: ApiKeyCreds = { key: "k", secret: "s", passphrase: "p" };

/** Records which L2-credential calls the resolver made, in order. */
function fakeClient(opts: {
  derive?: () => Promise<unknown>;
  create?: () => Promise<unknown>;
}) {
  const calls: string[] = [];
  const client = {
    async deriveApiKey() {
      calls.push("derive");
      return (await (opts.derive?.() ?? Promise.resolve(CREDS))) as ApiKeyCreds;
    },
    async createApiKey() {
      calls.push("create");
      return (await (opts.create?.() ?? Promise.resolve(CREDS))) as ApiKeyCreds;
    },
  } satisfies Pick<ClobClient, "deriveApiKey" | "createApiKey">;
  return { client, calls };
}

describe("resolveApiCreds", () => {
  it("derives the existing key and never creates one", async () => {
    const { client, calls } = fakeClient({});
    await expect(resolveApiCreds(client, silentLogger)).resolves.toEqual(CREDS);
    expect(calls).toEqual(["derive"]);
  });

  it("creates a key when derivation rejects", async () => {
    const { client, calls } = fakeClient({
      derive: () => Promise.reject(new Error("404 no key")),
    });
    await expect(resolveApiCreds(client, silentLogger)).resolves.toEqual(CREDS);
    expect(calls).toEqual(["derive", "create"]);
  });

  it("creates a key when derivation resolves with an error body (no key)", async () => {
    const { client, calls } = fakeClient({
      derive: () => Promise.resolve({ error: "no api key exists" }),
    });
    await expect(resolveApiCreds(client, silentLogger)).resolves.toEqual(CREDS);
    expect(calls).toEqual(["derive", "create"]);
  });

  it("throws rather than arming with a keyless credential", async () => {
    const { client } = fakeClient({
      derive: () => Promise.resolve({ error: "nope" }),
      create: () => Promise.resolve({ error: "also nope" }),
    });
    await expect(resolveApiCreds(client, silentLogger)).rejects.toThrow(
      /could not derive or create/i,
    );
  });
});

const baseEnv = {
  DATABASE_DSN: "postgresql://localhost/x",
  POLYMARKET_PRIVATE_KEY_PATH: "/nonexistent/polymarket.hex",
  KALSHI_API_KEY_ID: "kid",
  KALSHI_PRIVATE_KEY_PATH: "/nonexistent/kalshi.pem",
};

/** Write `contents` to a fresh 0600 temp file and return its path. */
function writeSecretFile(contents: string, name = "secret"): string {
  const path = join(mkdtempSync(join(tmpdir(), "key-")), name);
  writeFileSync(path, contents, { mode: 0o600 });
  return path;
}

/** A real RSA keypair, generated once per call — `createPrivateKey` must accept
 * it, so a fixture string would only prove the loader can read a file. */
function writeKeyFile(contents?: string): string {
  const pem =
    contents ??
    generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }).privateKey;
  return writeSecretFile(pem, "private.pem");
}

describe("loadKalshiPrivateKey", () => {
  it("reads a valid PEM from disk and returns it verbatim", () => {
    const path = writeKeyFile();
    const pem = loadKalshiPrivateKey(path, silentLogger);
    expect(pem).toBe(readFileSync(path, "utf8"));
    expect(pem).toContain("BEGIN PRIVATE KEY");
  });

  it("names the path when the file cannot be read", () => {
    expect(() => loadKalshiPrivateKey("/nonexistent/kalshi.pem", silentLogger)).toThrow(
      /cannot read KALSHI_PRIVATE_KEY_PATH "\/nonexistent\/kalshi.pem"/,
    );
  });

  it("rejects a file that is not a private key rather than failing at sign time", () => {
    const path = writeKeyFile("hunter2\n");
    expect(() => loadKalshiPrivateKey(path, silentLogger)).toThrow(
      /is not a valid private key PEM/,
    );
  });

  it("warns but still loads a key readable beyond its owner", () => {
    const path = writeKeyFile();
    chmodSync(path, 0o644);
    const { logger, warnings } = capturingLogger();
    expect(loadKalshiPrivateKey(path, logger)).toContain("BEGIN PRIVATE KEY");
    expect(warnings).toHaveLength(1);
  });
});

/** A real (throwaway) key, so `new Wallet()` must accept what the loader reads. */
const PM_KEY = `0x${"9f2c1a4b8e7d3c6a".repeat(4)}`;
const PM_ADDRESS = new Wallet(PM_KEY).address;

function capturingLogger() {
  const warnings: unknown[] = [];
  const logger = {
    ...silentLogger,
    warn: (obj: unknown) => void warnings.push(obj),
  } as unknown as typeof silentLogger;
  return { logger, warnings };
}

describe("loadPolymarketSigner", () => {
  it("loads a hex key into the signing wallet", () => {
    const path = writeSecretFile(PM_KEY);
    expect(loadPolymarketSigner(path, silentLogger).address).toBe(PM_ADDRESS);
  });

  it("tolerates a trailing newline and a missing 0x prefix", () => {
    const path = writeSecretFile(`${PM_KEY.slice(2)}\n`);
    expect(loadPolymarketSigner(path, silentLogger).address).toBe(PM_ADDRESS);
  });

  it("names the path when the file cannot be read", () => {
    expect(() =>
      loadPolymarketSigner("/nonexistent/polymarket.hex", silentLogger),
    ).toThrow(/cannot read POLYMARKET_PRIVATE_KEY_PATH/);
  });

  it("rejects a file that is not a hex key, without echoing its contents", () => {
    const secret = "not-a-key-but-still-a-secret";
    const path = writeSecretFile(secret);
    try {
      loadPolymarketSigner(path, silentLogger);
      expect.unreachable("should have thrown");
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toMatch(/is not a valid hex private key/);
      expect(message).not.toContain(secret);
    }
  });

  it("warns when the key is readable beyond its owner", () => {
    const path = writeSecretFile(PM_KEY);
    chmodSync(path, 0o644);
    const { logger, warnings } = capturingLogger();
    expect(loadPolymarketSigner(path, logger).address).toBe(PM_ADDRESS);
    expect(warnings).toHaveLength(1);
  });
});

describe("buildVenueServices", () => {
  it("builds paper only and touches no venue SDK when execution is disabled", async () => {
    const config = loadConfig({ ...baseEnv, EXECUTION_ENABLED: "false" });
    const bundles = await buildVenueServices(config, silentLogger);
    expect(bundles.live).toBeNull();
    expect(bundles.paper.get("polymarket").status()).toBe("paper");
  });
});

describe("config — polymarket signing", () => {
  it("defaults the signature type to EOA and requires no funder", () => {
    const config = loadConfig({ ...baseEnv, EXECUTION_ENABLED: "true" });
    expect(config.polymarket.signatureType).toBe(0);
    expect(config.polymarket.funderAddress).toBeUndefined();
  });

  it("requires a funder address for proxy/safe signature types", () => {
    for (const sigType of ["1", "2"]) {
      expect(() =>
        loadConfig({
          ...baseEnv,
          EXECUTION_ENABLED: "true",
          POLYMARKET_SIGNATURE_TYPE: sigType,
        }),
      ).toThrow(/POLYMARKET_FUNDER_ADDRESS is required/);
    }
  });

  it("accepts a proxy signature type with a funder address", () => {
    const config = loadConfig({
      ...baseEnv,
      EXECUTION_ENABLED: "true",
      POLYMARKET_SIGNATURE_TYPE: "1",
      POLYMARKET_FUNDER_ADDRESS: "0xfunder",
    });
    expect(config.polymarket.signatureType).toBe(1);
  });

  it("rejects a signature type outside the SDK's enum", () => {
    expect(() =>
      loadConfig({ ...baseEnv, POLYMARKET_SIGNATURE_TYPE: "3" }),
    ).toThrow(/POLYMARKET_SIGNATURE_TYPE/);
  });

  it("keeps no secret values in config — only paths to them", () => {
    const config = loadConfig({ ...baseEnv, EXECUTION_ENABLED: "true" });
    expect(config.credentials).not.toHaveProperty("polymarketApiCreds");
    expect(config.credentials).not.toHaveProperty("polymarketPrivateKey");
    expect(config.credentials).not.toHaveProperty("kalshiPrivateKey");
    expect(config.credentials.polymarketPrivateKeyPath).toBe(
      baseEnv.POLYMARKET_PRIVATE_KEY_PATH,
    );
  });
});
