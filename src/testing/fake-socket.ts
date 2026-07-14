import type { Socket, SocketFactory, SocketOpenOptions } from "../venue/managed-socket.js";

/**
 * In-memory `Socket` for tests: records sent frames and the upgrade headers it
 * was opened with, and lets the test drive `open`/`message`/`close`/`error`
 * events synchronously — the WebSocket analogue of the ingestion tests' fake
 * `DataStream`.
 */
export class FakeSocket implements Socket {
  closed = false;
  readonly sent: string[] = [];
  readonly headers: Record<string, string> | undefined;

  private readonly opens: (() => void)[] = [];
  private readonly messages: ((data: unknown) => void)[] = [];
  private readonly closes: (() => void)[] = [];
  private readonly errors: ((err: Error) => void)[] = [];

  constructor(
    readonly url: string,
    opts: SocketOpenOptions,
  ) {
    this.headers = opts.headers;
  }

  on(event: "open", cb: () => void): void;
  on(event: "message", cb: (data: unknown) => void): void;
  on(event: "close", cb: () => void): void;
  on(event: "error", cb: (err: Error) => void): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, cb: (...args: any[]) => void): void {
    if (event === "open") this.opens.push(cb);
    else if (event === "message") this.messages.push(cb);
    else if (event === "close") this.closes.push(cb);
    else if (event === "error") this.errors.push(cb);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  fireOpen(): void {
    for (const h of this.opens) h();
  }
  fireMessage(data: unknown): void {
    for (const h of this.messages) h(data);
  }
  fireClose(): void {
    for (const h of this.closes) h();
  }
  fireError(err: Error): void {
    for (const h of this.errors) h(err);
  }
}

/** A `SocketFactory` that records every socket it creates. */
export function fakeSocketFactory(): {
  factory: SocketFactory;
  sockets: FakeSocket[];
  last: () => FakeSocket;
} {
  const sockets: FakeSocket[] = [];
  const factory: SocketFactory = (url, opts) => {
    const s = new FakeSocket(url, opts);
    sockets.push(s);
    return s;
  };
  return {
    factory,
    sockets,
    last: () => {
      const s = sockets[sockets.length - 1];
      if (!s) throw new Error("no socket created yet");
      return s;
    },
  };
}
