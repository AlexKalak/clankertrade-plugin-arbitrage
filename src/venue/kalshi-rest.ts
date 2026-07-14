import { constants, createSign } from "node:crypto";
import type { Logger } from "../logger.js";

export interface KalshiCredentials {
  /** Kalshi API key id (the `KALSHI-ACCESS-KEY` header value). */
  apiKeyId: string;
  /** RSA private key (PEM) used to sign requests. */
  privateKeyPem: string;
}

export interface KalshiRestClientOptions {
  /** Trade API base, including the `/trade-api/v2` prefix. */
  baseUrl?: string;
  now?: () => number;
}

const DEFAULT_BASE_URL = "https://api.elections.kalshi.com/trade-api/v2";

/**
 * Minimal Kalshi trade-API client. Every request is RSA-PSS signed per Kalshi's
 * scheme: the signed message is `timestampMs + METHOD + path`, signed with
 * SHA-256 / PSS (max salt length) and sent base64 in `KALSHI-ACCESS-SIGNATURE`
 * alongside `KALSHI-ACCESS-KEY` and `KALSHI-ACCESS-TIMESTAMP`.
 *
 * `path` is the request path *including* the `/trade-api/v2` prefix but
 * *excluding* the query string (Kalshi signs the path only).
 */
export class KalshiRestClient {
  private readonly baseUrl: string;
  private readonly now: () => number;

  constructor(
    private readonly creds: KalshiCredentials,
    private readonly logger: Logger,
    opts: KalshiRestClientOptions = {},
  ) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    this.now = opts.now ?? (() => Date.now());
  }

  get<T>(path: string, query?: Record<string, string | undefined>): Promise<T> {
    return this.request<T>("GET", path, undefined, query);
  }

  post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  delete<T>(path: string): Promise<T> {
    return this.request<T>("DELETE", path);
  }

  /**
   * The three RSA-signed `KALSHI-ACCESS-*` headers for a request. Exposed so the
   * user WebSocket can authenticate its upgrade request with the same scheme.
   * `signedPath` is the exact path Kalshi signs — `/trade-api/v2`-prefixed for
   * REST calls, `/trade-api/ws/v2` for the WebSocket. Each call re-signs with a
   * fresh timestamp.
   */
  signHeaders(method: string, signedPath: string): Record<string, string> {
    const timestamp = String(this.now());
    const signature = this.sign(timestamp, method, signedPath);
    return {
      "KALSHI-ACCESS-KEY": this.creds.apiKeyId,
      "KALSHI-ACCESS-SIGNATURE": signature,
      "KALSHI-ACCESS-TIMESTAMP": timestamp,
    };
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | undefined>,
  ): Promise<T> {
    const qs = buildQuery(query);
    const res = await fetch(`${this.baseUrl}${path}${qs}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...this.signHeaders(method, this.signedPath(path)),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`kalshi ${method} ${path} → ${res.status}: ${text}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** The path Kalshi signs: `/trade-api/v2`-prefixed, query stripped. */
  private signedPath(path: string): string {
    const prefix = new URL(this.baseUrl).pathname.replace(/\/$/, "");
    return `${prefix}${path}`;
  }

  private sign(timestamp: string, method: string, path: string): string {
    const message = `${timestamp}${method}${path}`;
    const signer = createSign("sha256");
    signer.update(message);
    signer.end();
    return signer.sign(
      {
        key: this.creds.privateKeyPem,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
      },
      "base64",
    );
  }
}

function buildQuery(query?: Record<string, string | undefined>): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined) params.set(k, v);
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}
