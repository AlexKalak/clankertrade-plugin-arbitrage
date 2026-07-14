import WebSocket from "ws";
import type { Logger } from "../logger.js";
import { type BackoffOptions, backoffDelay } from "../util/backoff.js";

/**
 * The subset of a WebSocket we depend on. Keeping it minimal lets tests inject a
 * fake socket and drive frames without a real network connection — the same
 * approach the ingestion tests use for gRPC `DataStream`s.
 */
export interface Socket {
  on(event: "open", cb: () => void): void;
  on(event: "message", cb: (data: unknown) => void): void;
  on(event: "close", cb: () => void): void;
  on(event: "error", cb: (err: Error) => void): void;
  send(data: string): void;
  close(): void;
}

export interface SocketOpenOptions {
  /** Headers to send on the HTTP upgrade request (e.g. signed auth headers). */
  headers?: Record<string, string>;
}

export type SocketFactory = (url: string, opts: SocketOpenOptions) => Socket;

/** Default factory: a real `ws` WebSocket wrapped to the `Socket` interface. */
export const defaultSocketFactory: SocketFactory = (url, opts) => {
  const ws = new WebSocket(url, { headers: opts.headers });
  return {
    on: (event: string, cb: (...args: unknown[]) => void) =>
      ws.on(event, cb as (...args: unknown[]) => void),
    send: (data: string) => ws.send(data),
    close: () => ws.close(),
  } as Socket;
};

export type SocketStatus = "connected" | "reconnecting" | "disconnected";

/** Keepalive: while connected, send `frame` every `intervalMs`. Some venue feeds
 * (e.g. Polymarket's user channel) idle-time-out a silent connection; a periodic
 * application-level ping keeps it open. The timer runs only while the socket is
 * open and is cleared on drop/close. */
export interface HeartbeatOptions {
  intervalMs: number;
  frame: string;
}

/** Default: a socket must stay open this long before its next drop resets the
 * backoff (see `ManagedStream`). Guards against reconnect storms. */
const DEFAULT_STABLE_RESET_MS = 10_000;

export interface ManagedSocketOptions {
  label: string;
  url: string;
  logger: Logger;
  /** Recomputed per connect so time-sensitive auth signatures stay fresh. */
  headers?: () => Record<string, string>;
  /** Called on every (re)connect once the socket opens — send the subscription
   * frame here so reconnect is also resubscribe. */
  onOpen?: (send: (data: string) => void) => void;
  onMessage: (raw: string) => void;
  /** When set, send `frame` every `intervalMs` while connected to keep a server
   * that idle-times-out silent connections from dropping us. */
  heartbeat?: HeartbeatOptions;
  backoff?: BackoffOptions;
  socketFactory?: SocketFactory;
  /** How long a socket must stay open before a subsequent drop resets the
   * backoff. Defaults to 10s; a socket that flaps faster keeps backing off. */
  stableResetMs?: number;
}

/**
 * Wraps a single WebSocket with automatic reconnect and resubscribe. On
 * `error`/`close` (unless intentionally closed) it re-opens with exponential
 * backoff and re-runs `onOpen`, so a dropped connection transparently restores
 * its subscriptions. Mirrors `ManagedStream` (`src/ingestion/managed-stream.ts`)
 * for the venue user-trades feeds.
 */
export class ManagedSocket {
  private socket: Socket | null = null;
  private closed = false;
  private attempt = 0;
  private state: SocketStatus = "disconnected";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly factory: SocketFactory;
  /** Epoch ms the socket last opened, or 0 if not currently open. */
  private connectedAt = 0;
  private readonly stableResetMs: number;

  constructor(private readonly opts: ManagedSocketOptions) {
    this.factory = opts.socketFactory ?? defaultSocketFactory;
    this.stableResetMs = opts.stableResetMs ?? DEFAULT_STABLE_RESET_MS;
  }

  start(): void {
    this.connect();
  }

  /** Health view: `connected` once open; `reconnecting` while (re)connecting;
   * `disconnected` after `close()`. */
  status(): SocketStatus {
    return this.closed ? "disconnected" : this.state;
  }

  private connect(): void {
    if (this.closed) return;
    // Not usable until `open`; report as reconnecting in the meantime.
    if (this.state !== "connected") this.state = "reconnecting";
    this.connectedAt = 0;

    let socket: Socket;
    try {
      socket = this.factory(this.opts.url, { headers: this.opts.headers?.() });
    } catch (err) {
      this.scheduleReconnect(err);
      return;
    }
    this.socket = socket;

    let settled = false;
    const drop = (err: unknown): void => {
      if (settled) return; // only the first terminal event counts
      settled = true;
      this.socket = null;
      this.stopHeartbeat();
      // Reset backoff only if the socket stayed open long enough to be healthy;
      // a socket that never opened (connectedAt 0) or flapped fast keeps backing
      // off instead of tight-looping.
      if (this.connectedAt > 0 && Date.now() - this.connectedAt >= this.stableResetMs) {
        this.attempt = 0;
      }
      this.scheduleReconnect(err);
    };

    socket.on("open", () => {
      this.connectedAt = Date.now();
      this.state = "connected";
      this.startHeartbeat(socket);
      try {
        this.opts.onOpen?.((data) => socket.send(data));
      } catch (err) {
        this.opts.logger.error(
          { label: this.opts.label, err },
          "socket onOpen threw",
        );
      }
    });
    socket.on("message", (data) => {
      try {
        this.opts.onMessage(rawToText(data));
      } catch (err) {
        this.opts.logger.error(
          { label: this.opts.label, err },
          "socket onMessage threw",
        );
      }
    });

    socket.on("error", (err) => drop(err));
    socket.on("close", () => drop(new Error("socket closed")));
  }

  private scheduleReconnect(err: unknown): void {
    if (this.closed) return;
    this.state = "reconnecting";
    const delay = backoffDelay(this.attempt++, this.opts.backoff);
    this.opts.logger.warn(
      {
        label: this.opts.label,
        attempt: this.attempt,
        delayMs: delay,
        err: err instanceof Error ? err.message : String(err),
      },
      "venue socket dropped; reconnecting",
    );
    this.timer = setTimeout(() => this.connect(), delay);
    // Don't keep the process alive solely for a pending reconnect.
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  close(): void {
    this.closed = true;
    this.state = "disconnected";
    this.stopHeartbeat();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
  }

  /** Begin sending the keepalive frame on `socket` while it stays open. A send
   * failure is logged, not fatal — the socket's own `error`/`close` drives
   * reconnect. */
  private startHeartbeat(socket: Socket): void {
    const hb = this.opts.heartbeat;
    if (!hb) return;
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      try {
        socket.send(hb.frame);
      } catch (err) {
        this.opts.logger.warn(
          { label: this.opts.label, err },
          "venue socket heartbeat send failed",
        );
      }
    }, hb.intervalMs);
    // A pending heartbeat must not keep the process alive on its own.
    if (typeof this.heartbeatTimer.unref === "function") this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}

/** Coerce a `ws` message payload (string | Buffer | Buffer[] | ArrayBuffer) to
 * text. Venue feeds send single UTF-8 text frames. */
function rawToText(data: unknown): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString("utf8");
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return String(data);
}
