# arbitrage-plugin — Architecture

## Overview

The plugin runs **one strategy per market pair**. A strategy is a self-contained
event-driven unit that owns its subscriptions and composes two components: a
**detector** (decision) and an **executor** (order placement + open-order state).
There is no central detector — detection and execution live inside strategies.

```text
 polymarket-data-plugin :9090          kalshi-data-plugin :9091
          │  gRPC (order books)                 │  gRPC (order books)
          ▼                                     ▼
 ┌──────────────────────────────────────────────────────────┐
 │   INGESTION  (gRPC clients: reconnect + resubscribe)      │
 └──────────────────────────────────────────────────────────┘
                         │ normalized book updates
                         ▼
 ┌──────────────────────────────────────────────────────────┐
 │   MarketStateStore  (shared, in-memory, deduped subs)     │
 │   latest book per (venue, marketKey, outcome) + pub/sub   │
 └──────────────────────────────────────────────────────────┘
        │ book updates (subscribe by market)
        ▼
 ┌───────────────────────  Strategy (per pair)  ─────────────────────────┐
 │  holds both legs' current books; subscribes to its user-fill feed      │
 │                                                                        │
 │   book update ─▶ ┌───────────┐ detection result ─▶ ┌───────────┐       │
 │                  │ Detector  │                     │ Executor  │       │
 │   (reads BOTH    │ (pure)    │   user fills ──────▶│ (stateful)│       │
 │    legs' books)  └───────────┘                     └─────┬─────┘       │
 │                                                          │ place/cancel│
 │   emits DetectionResult events (observability/persist)   │             │
 └──────────────────────────────────────────────────────────┼────────────┘
        ▲ user fills                                         ▼ orders
 ┌──────────────────────────────────────────────────────────────────────┐
 │   VENUE SERVICES                                                       │
 │   PolymarketVenue / KalshiVenue                                        │
 │   · order placement (limit/market, cancel/replace)                    │
 │   · user-trades/fills provider (this account's fills, streamed)       │
 └──────────────────────────────────────────────────────────────────────┘
        │                                     │
        ▼ persist                             ▼ persist
 ┌───────────────┐               ┌──────────────────────────┐
 │  Repositories │◀── TypeORM ──▶│        PostgreSQL         │
 └───────────────┘               └──────────────────────────┘
        ▲
 ┌──────────────────────────────────────────────────────────────────────┐
 │   STRATEGY / PAIR RUNTIME MANAGER   — instantiate + supervise         │
 │   HTTP CONTROL PLANE :8082 — manage · enable/disable · KILL SWITCH ·  │
 │   observability. NOT an execution trigger.                            │
 └──────────────────────────────────────────────────────────────────────┘
```

## Core principle: the strategy is the unit

Everything trading-related is scoped to a strategy instance bound to one pair:

- The strategy **subscribes** to both legs' order books (from the shared
  `MarketStateStore`) and to its own **user-fill feed** (from the venue services).
- On each book update it feeds its **detector**, which reads the *current* state
  of *both* legs and returns a `DetectionResult`.
- The strategy passes results and fills to its **executor**, which decides what
  orders to place/cancel and tracks its own open orders.
- The strategy **emits** `DetectionResult` events; the runtime collects them for
  observability and (debounced) persistence. This replaces the old central
  "opportunities feed."

Detector and executor are **composed components** — reusable classes the strategy
instantiates, not inlined per-strategy logic. The arbitrage math lives in a
detector class; order mechanics live in an executor class. Different strategy
types (arbitrage, market-making) combine different detector/executor
implementations, but the shared, exhaustively-tested cores are not copy-pasted.

## Dependency direction

- Ingestion, venue services, and persistence are **services**; their transport
  details (gRPC, SDK, REST/WS, SQL) never leak into strategies.
- A strategy depends on: the `MarketStateStore` (read), the venue services
  (place orders / receive fills), and repositories via a persistence port. It
  does not know about HTTP or the raw gRPC protos.
- The HTTP control plane calls the runtime manager and repositories/services; it
  never reaches into a strategy's internals and never places orders.

## Components

### 1. Config (`src/config`)
Env-based, validated at startup, fail-fast. Detection-only operation needs no
execution credentials; those are required only when `EXECUTION_ENABLED=true`.

### 2. Ingestion (`src/ingestion`)
`PolymarketDataClient` / `KalshiDataClient` wrap the generated gRPC clients.
Subscribe to `SubscribeToOrderBook*` (depth) and `SubscribeToBestBidAsk*` (fast
top-of-book). Reconnect with backoff and **resubscribe all active markets** on
reconnect. Normalize venue protos into a single `NormalizedBook`, reconciling
price scales (both data plugins serve [0,1]: the kalshi-data-plugin already
converts Kalshi cents to dollars; Polymarket is natively [0,1]). Push into the
`MarketStateStore`.

### 3. MarketStateStore (`src/state`)
Shared in-memory hot path, keyed by `(venue, marketKey, outcome)`. Holds the
latest `NormalizedBook` and pub/sub for updates. **Dedupes upstream
subscriptions**: N strategies wanting the same market share one gRPC stream. No
database access.

### 4. Venue services (`src/venue`)
Per venue, two responsibilities behind interfaces:
- **Order port** — place limit/market orders, cancel/replace, using client-order
  ids for idempotency. `PolymarketVenue` uses `@polymarket/clob-client`;
  `KalshiVenue` uses the Kalshi REST trading API with RSA-signed requests.
- **User-trades provider** — streams *this account's* fills/trades (Polymarket
  CLOB user channel; Kalshi user WebSocket). This is the market-making feedback
  loop and is distinct from the public order-book streams from the data plugins.

### 5. Strategy (`src/strategy`)
The per-pair unit described above. A `Strategy` interface (lifecycle: `start`,
`stop`; inputs: `onBookUpdate`, `onFill`). Concrete strategies:
- **ArbitrageStrategy** — detector computes cross-venue edge with depth-based
  sizing and fees; executor places the legs (initially taker/marketable-limit).
- **MarketMakingStrategy** (later) — quotes both sides, uses the fill feed to
  manage inventory and requote.

Detector component: pure, `detect(pairBooks) -> DetectionResult`. Executor
component: stateful, holds `open orders`, `onDetection(result)` and `onFill(fill)`
drive order placement/cancellation via the venue order port. Both are unit-tested
in isolation with fixtures and fake venues.

### 6. Strategy / pair runtime manager (`src/runtime`)
Instantiates a strategy per enabled pair, injects its dependencies (state store
subscription, venue services, persistence port, config), and supervises
lifecycle (start/stop/restart, enable/disable, crash isolation so one pair's
failure doesn't take down others). Enforces the **global kill switch**: when
tripped, every executor goes to cancel-only/no-new-orders immediately.

### 7. Repositories (`src/repository`)
TypeORM. `MarketPairRepository`, `StrategyConfigRepository`,
`DetectionRepository`, `OrderRepository`, `FillRepository`. Decimal columns for
all money fields. Auto-migration on startup for v0.

### 8. HTTP control plane (`src/controller/http`)
Fastify on `:8082`. Manage pairs and strategy configs, enable/disable, trip/reset
the kill switch, and read observability (recent detections, open orders, fills,
live book state, health). **No execution endpoint** — orders are placed only by
strategy executors.

## Safety (auto-execution is fenced)

Because strategies place live orders automatically, execution is gated:

- **Global kill switch** — one flag; when tripped, all executors go cancel-only
  and place no new orders. Exposed on the control plane and honored by the runtime.
- **Dry-run default** — executors run in paper mode unless `EXECUTION_ENABLED=true`.
- **Per-strategy enable** — a strategy config must be explicitly enabled to trade.
- **Position / capital caps** — per-strategy limits the executor must respect;
  breaching a cap stops new orders and surfaces loudly. Never leave a naked leg.
- **Fail loud** — any ambiguous/partial/unknown execution state stops the
  strategy and alerts; no blind retries.

## Runtime & tooling

Node (LTS) + TypeScript strict. gRPC via `@grpc/grpc-js` + `@grpc/proto-loader`
over the vendored contracts in `proto/` (`polymarket_data.proto`,
`kalshi_data.proto` — pinned copies of the data plugins' protos; see
`proto/README.md`). `@polymarket/clob-client` and a Kalshi REST/WS
client for venue services. `decimal.js` for money, `zod` for config/HTTP
validation, `pino` logging, TypeORM + `pg`, Fastify, `tsx` for dev.

## Configuration

Loaded from environment (or `.env`), validated at startup:

| Variable | Default | Required | Purpose |
|---|---|---|---|
| `DATABASE_DSN` | — | Yes | Plugin-owned Postgres connection string |
| `HTTP_ADDRESS` | `:8082` | No | Control-plane bind address |
| `POLYMARKET_DATA_GRPC_ADDRESS` | `localhost:9090` | Yes | polymarket-data-plugin gRPC endpoint |
| `KALSHI_DATA_GRPC_ADDRESS` | `localhost:9091` | Yes | kalshi-data-plugin gRPC endpoint |
| `MIN_NET_EDGE` | `0.01` | No | Default min net edge to act/record |
| `POLYMARKET_FEE_BPS` | `0` | No | Polymarket taker fee, basis points |
| `KALSHI_FEE_MODEL` | — | No | Kalshi fee parameters |
| `EXECUTION_ENABLED` | `false` | No | Master switch; false ⇒ all executors dry-run |
| `KILL_SWITCH` | `false` | No | If true at boot, runtime starts in cancel-only |
| `MAX_ARBS_PER_PROCESS` | `0` | No | Process-wide cap on arbs ever placed; `0` = unlimited |
| `POLYMARKET_PRIVATE_KEY_PATH` | — | No¹ | Path to the hex signer key; L2 API creds are derived from it at boot |
| `POLYMARKET_SIGNATURE_TYPE` | `0` | No | `0` EOA, `1` POLY_PROXY, `2` POLY_GNOSIS_SAFE |
| `POLYMARKET_FUNDER_ADDRESS` | — | No² | Wallet holding the funds when the signer isn't it |
| `KALSHI_API_KEY_ID` | — | No¹ | Kalshi API key id |
| `KALSHI_PRIVATE_KEY_PATH` | — | No¹ | Path to the Kalshi RSA private key PEM, read at boot |
| `LOG_LEVEL` | `info` | No | Log verbosity |

¹ Required only when `EXECUTION_ENABLED=true`.
² Required when `POLYMARKET_SIGNATURE_TYPE` is `1` or `2` (the signer is not the funder).
