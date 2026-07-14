# arbitrage-plugin — AI Instructions

This file narrows and extends the project-wide rules in `specs/AGENTS.md` (repo
root). Read that first; everything here assumes it.

## Purpose

Run **one trading strategy per market pair** across Polymarket and Kalshi. Each
strategy consumes real-time order books and its own account's trade/fill feeds,
decides via a detector, and acts via an executor that places live orders.

## Mental model — the strategy is the unit

A `Strategy` is a self-contained, event-driven, per-pair unit that composes two
reusable components:

- **Detector** — pure. `detect(bothLegsBooks) -> DetectionResult`. No side
  effects, no order placement, no I/O.
- **Executor** — stateful. Holds this strategy's open orders; consumes detection
  results and user fills; places/cancels orders via the venue services.

The strategy owns the subscriptions (both legs' order books from the shared state
store; its user-fill feed from the venue services), routes events into detector
and executor, and emits `DetectionResult` events for observability/persistence.

There is **no central detector** and **no global execution engine**. Detection and
execution live inside strategies.

## Non-negotiable rules

- **Consumer of the data plugins.** Order-book data comes *only* through the two
  data plugins' public gRPC APIs. Never read their DBs, Kafka, or Go source. The
  protos are the boundary — pinned copies live in `proto/`
  (`polymarket_data.proto`, `kalshi_data.proto`); do not hand-edit them, re-copy
  from the owning plugin instead (see `proto/README.md`).
- **User fills come from the venue APIs, not the data plugins.** This account's
  trades/fills are streamed from Polymarket CLOB / Kalshi user channels via the
  venue services. The data plugins expose public books only — do not expect a user
  or trade-print stream from them.
- **Detector is pure; executor is the only thing that places orders.** Never place
  or cancel an order from a detector, a controller, or a repository.
- **Detector and executor are composed components, not inlined logic.** Strategies
  hold instances of reusable detector/executor classes. Do not copy-paste the
  arbitrage math or order mechanics into each strategy.
- **HTTP is control plane only.** It manages/enables strategies and pairs, trips
  the kill switch, and serves observability. It must never place orders.
- **Decimal-safe money.** Prices/sizes arrive as strings and stay exact via
  `decimal.js`; persist with TypeORM `decimal`/`numeric` columns. `number` is
  allowed only for counts, epoch-ms timestamps, and log/metric fields — never a
  price, size, cost, edge, or quantity.
- **Hot path in memory.** Latest books live in the shared `MarketStateStore`;
  strategies subscribe to it. The database holds pairs, strategy config, emitted
  detections, and execution records (orders/fills) — never per-tick book
  snapshots.

## Auto-execution safety (mandatory)

Strategies place live orders automatically, so every executor must honor:

- **Global kill switch** — when tripped, cancel-only, no new orders, immediately.
- **Dry-run default** — paper mode unless `EXECUTION_ENABLED=true`.
- **Per-strategy enable** — only explicitly enabled strategy configs may trade.
- **Position/capital caps** — per-strategy; breaching stops new orders and surfaces.
- **No naked legs, fail loud** — on partial/ambiguous/unknown state, stop the
  strategy and alert; never retry blindly.

## Coding rules

- TypeScript strict. No `any` on domain types; model the protos and venue payloads
  explicitly.
- Lightweight stack: plain Node + `@grpc/grpc-js`, TypeORM, Fastify, `decimal.js`,
  `zod`, `pino`. No heavyweight framework.
- Layering: `controller (http) -> service -> repository`; strategies are services
  supervised by the runtime manager. Transport/SDK/SQL details never leak upward.
- Every exported service and component exposes an interface; consumers depend on
  the interface (enables fake venues/detectors/executors in tests).
- Config from env, validated at startup, fail-fast.

## Testing rules

- **Detector: exhaustive unit tests** with fixed both-leg book fixtures —
  orientation (aligned/inverted), price-scale normalization, depth-based sizing,
  fees, thin books. This is the correctness core.
- **Executor: unit tests** driving it with synthetic detection results and fills;
  assert on placed/cancelled orders and open-order state; verify kill switch,
  dry-run, and caps.
- Ingestion + venue services tested against mocks, not live systems.
- Any live order-placement path defaults to dry-run in tests and non-prod config.

## Where to look

- `ARCHITECTURE.md` — components, data flow, dependency direction, safety.
- `DATA_MODEL.md` — in-memory + persisted models.
- `API_CONTRACTS.md` — consumed gRPC/venue APIs and the exposed HTTP control plane.
- `ROADMAP.md` — build plan and milestones.
- `WORKING_WITH_CLAUDE.md` — how to drive Claude Code on this plugin.
