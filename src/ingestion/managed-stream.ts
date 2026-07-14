import type { Logger } from "../logger.js";
import { type BackoffOptions, backoffDelay } from "../util/backoff.js";

// Re-exported for existing importers (kept here for backwards compatibility;
// the implementation now lives in `../util/backoff.ts`, shared with the venue
// layer's `ManagedSocket`).
export { type BackoffOptions, backoffDelay };

/**
 * The subset of a gRPC `ClientReadableStream` we depend on. Keeping it minimal
 * lets tests drive a fake stream without a real gRPC connection.
 */
export interface DataStream<T> {
  on(event: "data", listener: (message: T) => void): void;
  on(event: "error", listener: (err: Error) => void): void;
  on(event: "end", listener: () => void): void;
  cancel(): void;
}

/** Default: a connection must stay up this long before its next drop resets the
 * backoff. Guards against reconnect storms — a connection that flaps faster than
 * this keeps escalating the delay instead of tight-looping at the base delay. */
const DEFAULT_STABLE_RESET_MS = 10_000;

export interface ManagedStreamOptions<T> {
  label: string;
  /** Opens a fresh upstream stream. Called on start and on every reconnect. */
  open: () => DataStream<T>;
  onData: (message: T) => void;
  logger: Logger;
  backoff?: BackoffOptions;
  /** How long a connection must survive before a subsequent drop is treated as
   * "was healthy" and resets the backoff. Defaults to 10s. A connection that
   * dies sooner keeps growing the backoff, so a flapping upstream backs off
   * instead of hammering. */
  stableResetMs?: number;
}

/**
 * Wraps a single upstream stream with automatic reconnect. On `error`/`end`
 * (unless intentionally closed) it re-opens with exponential backoff — which is
 * how a killed upstream is transparently resubscribed: each active market owns
 * one `ManagedStream`, so reconnect *is* resubscribe for that market.
 */
export class ManagedStream<T> {
  private stream: DataStream<T> | null = null;
  private closed = false;
  private attempt = 0;
  private reconnecting = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Epoch ms the current connection was established, or 0 if not connected.
   * Used to decide whether a drop should reset the backoff (see stableResetMs). */
  private connectedAt = 0;
  private readonly stableResetMs: number;

  constructor(private readonly opts: ManagedStreamOptions<T>) {
    this.stableResetMs = opts.stableResetMs ?? DEFAULT_STABLE_RESET_MS;
  }

  start(): void {
    this.connect();
  }

  private connect(): void {
    if (this.closed) return;
    this.reconnecting = false;
    this.connectedAt = 0;

    let stream: DataStream<T>;
    try {
      stream = this.opts.open();
    } catch (err) {
      this.scheduleReconnect(err);
      return;
    }
    this.stream = stream;
    this.connectedAt = Date.now();

    let settled = false;
    const drop = (err: unknown): void => {
      if (settled) return; // only the first terminal event counts
      settled = true;
      this.stream = null;
      // Reset the backoff only if the connection stayed up long enough to be
      // considered healthy; a rapid flap keeps the attempt count (and delay)
      // climbing rather than resetting on every brief reconnect.
      if (Date.now() - this.connectedAt >= this.stableResetMs) this.attempt = 0;
      this.scheduleReconnect(err);
    };

    stream.on("data", (message) => this.opts.onData(message));
    stream.on("error", (err) => drop(err));
    stream.on("end", () => drop(new Error("stream ended")));
  }

  private scheduleReconnect(err: unknown): void {
    if (this.closed) return;
    this.reconnecting = true;
    const delay = backoffDelay(this.attempt++, this.opts.backoff);
    this.opts.logger.warn(
      {
        label: this.opts.label,
        attempt: this.attempt,
        delayMs: delay,
        err: err instanceof Error ? err.message : String(err),
      },
      "upstream stream dropped; reconnecting",
    );
    this.timer = setTimeout(() => this.connect(), delay);
    // Don't keep the process alive solely for a pending reconnect.
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  /** True while waiting to reconnect (i.e. currently disconnected). */
  isReconnecting(): boolean {
    return this.reconnecting;
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stream) {
      this.stream.cancel();
      this.stream = null;
    }
  }
}
