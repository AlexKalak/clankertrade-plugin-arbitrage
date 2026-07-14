# CLAUDE.md — arbitrage-plugin

Guidance for Claude Code working in this plugin. Read the specs in `specs/`
first (`AGENTS.md`, `ARCHITECTURE.md`, `ROADMAP.md`) — they are the source of
truth. This file records the concrete commands and layout once code exists.

## Stack

TypeScript (strict) on Node, run directly via `tsx` (no build step). gRPC via
`@grpc/grpc-js` + `@grpc/proto-loader`, TypeORM + `pg`, Fastify, `zod`,
`decimal.js`, `pino`. Tests with `vitest`.

## Commands

```bash
npm install          # install deps
npm run dev          # boot with reload (tsx watch src/index.ts); loads .env
npm start            # boot once (tsx src/index.ts)
npm run typecheck    # tsc --noEmit (also `npm run build`)
npm test             # vitest run
npm run gen:proto    # regenerate gRPC client types from proto/ into src/proto/generated
```

Postgres comes from the shared infra: `cd ../../../docker-compose && docker compose up -d`.
The `arbitrage_plugin` database is created by that stack's init scripts. Copy
`.env.example` to `.env` before the first run.

## Layout

```
proto/                     pinned upstream contracts (do not hand-edit; see proto/README.md)
src/config/                env-based Config, zod-validated, fail-fast
src/domain/                shared enums/union types (Venue, Outcome, Side, ...)
src/db/                    TypeORM datasource; synchronize=true auto-migrates on boot (v0)
src/repository/            entities + repositories behind interfaces (createRepositories(ds))
src/repository/entities/   TypeORM entities (decimal money via numeric + string transformer)
src/registry/              in-memory pair/strategy registries (hydrated at boot, synced on mutation)
src/service/               control-plane services (market-pair, strategy, kill-switch) + AppError
src/ingestion/             gRPC data-plugin clients: reconnecting streams, normalization to
                           NormalizedBook, IngestionService (UpstreamGateway + health)
src/state/                 MarketStateStore: latest book per (venue,marketKey,outcome), pub/sub,
                           deduped upstream subscriptions (ref-counted)
src/runtime/               StrategyRuntimeManager: one Strategy per enabled config, start/stop
                           on reconcile, crash isolation, running-status for the control plane,
                           graceful shutdown() (drain each strategy cancel-only). StartupReconciler:
                           at boot, query venue open orders + DB working rows, cancel unexpected
                           resting orders (legs are IOC/FAK), reconcile the DB, fail loud (kill
                           switch) if it can't confirm a flat book
src/strategy/              Strategy interface + ArbitrageStrategy (subscribes both legs + venue
                           fill feeds, feeds the detector per tick, routes fills to the executor);
                           pure ArbitrageDetector (cross-venue edge, orientation, depth walk, gross
                           vs net) + FeeModels; DebouncedDetectionRecorder (debounced persist);
                           TradingExecutor (places both legs concurrently via the venue order port,
                           reconciles fills, caps/kill-switch/naked-leg fences; paper or live by
                           which venues are injected). Also the offset-betting (maker/hedge)
                           strategy: pure OffsetBettingDetector (walks the observed bid book,
                           offsets a maker quote by minEdge) + OffsetExecutor (one resting GTC
                           order, cancel+replace on price/size change, hedges each fill IOC) +
                           OffsetBettingStrategy
src/venue/                 venue services, one interface per venue (order port + user-trades
                           provider): PaperVenue (dry-run, synthesizes fills), live PolymarketVenue
                           (@polymarket/clob-client-v2 FAK) + KalshiVenue (RSA-signed REST) with
                           WebSocket fill feeds (ManagedSocket: reconnect+resubscribe, REST seed on
                           each connect, no polling); buildVenueServices (async) picks paper vs live
                           (live armed only when EXECUTION_ENABLED). Polymarket L2 API creds are
                           derived from POLYMARKET_PRIVATE_KEY at boot (created on first run), never
                           configured; POLYMARKET_SIGNATURE_TYPE selects EOA/proxy/safe signing
src/controller/http/       Fastify control plane: zod-validated routes, response serializers,
                           AppError→status handler, /state + /detections + /orders + /fills +
                           strategy runtime status & open-orders, ingestion+venue-aware /healthz.
                           Control/observability only — never places orders
src/proto/generated/       generated gRPC client types (run `npm run gen:proto` after a proto refresh)
src/testing/               test-db helper: isolated per-run schema + seed helpers
src/logger.ts              root pino logger
src/index.ts               bootstrap: load config, connect Postgres, serve HTTP, graceful shutdown
```

## Persistence notes

- Money is decimal-safe: `numeric` columns (unconstrained, exact round-trip) with
  a string transformer; entity fields are `string`, never `number`.
- Repository tests run against real Postgres — each `createTestDb()` builds an
  isolated schema and drops it on cleanup. They need the DB from the shared
  compose stack up; `DATABASE_DSN` (from `.env`) or `TEST_DATABASE_DSN` selects it.
- `tsconfig` sets `useDefineForClassFields: false` — required for TypeORM
  decorators under esbuild/tsx/Vitest. Don't flip it.

## Invariants (restate when relevant)

- Order-book data only through the data plugins' gRPC; user fills only through
  the venue APIs. Never touch another plugin's DB, Kafka, or source.
- Detector is pure; only the executor places orders; HTTP never does.
- Decimal-safe money: prices/sizes are strings + `decimal.js` + `decimal`
  columns. `number` only for counts, epoch-ms, and log/metric fields.

## Milestones

Build one `ROADMAP.md` milestone at a time. Complete: M0 (scaffold + config +
`/healthz`), M1 (persistence — entities, auto-migration, repositories + tests),
M2 (control plane — CRUD/enable/disable, `/kill-switch`, registries), M3
(ingestion + shared state store — reconnecting gRPC clients, NormalizedBook,
MarketStateStore with deduped subs, `/state`, ingestion health), M4 (detector —
pure `ArbitrageDetector.detect(PairBooks) -> DetectionResult` in `src/strategy/`:
cross-venue edge, orientation, depth-walk sizing, linear fee models, gross vs
net, freshness guard; exhaustively unit-tested, zero I/O), M5 (strategy runtime —
`Strategy`/`ArbitrageStrategy` subscribe both legs from the store and feed the
detector on each tick; `DebouncedDetectionRecorder` persists results; `DryRunExecutor`
records would-be orders and places none; `StrategyRuntimeManager` in `src/runtime/`
starts/stops one strategy per enabled config with crash isolation — supersedes the
M3 `PairSubscriptionCoordinator`; `/detections` + strategy `runtime.running` status),
M6 (venue services + live executor, fenced off by default — `src/venue/` with one
interface per venue: order port + user-trades provider; `PaperVenue` synthesizes
fills for dry-run, live `PolymarketVenue`/`KalshiVenue` armed only when
`EXECUTION_ENABLED`; `TradingExecutor` places both legs concurrently, reconciles
fills into `Order`/`Fill`, and enforces kill-switch/caps/one-arb-in-flight/no-naked-legs
with a configurable `nakedLegPolicy` (`halt`|`unwind`); `/orders`, `/fills`,
`/strategies/:id/open-orders`; `Order`/`Fill` carry verbatim venue `metadata` jsonb),
M7 (hardening — `StartupReconciler` queries each venue's open orders at boot and
cancels unexpected resting orders (legs are IOC/FAK so none should rest),
reconciles orphaned DB working rows, and fails loud (trips the kill switch) if it
can't confirm a flat book; `VenueService.openOrders()` added for that; graceful
shutdown via `StrategyRuntimeManager.shutdown()` → `Strategy.drain()` (stop subs,
executor cancel-only, await in-flight); reconnect-storm backoff — `ManagedStream`/
`ManagedSocket` reset the backoff only after a connection survives `stableResetMs`,
so a fast flap keeps backing off instead of tight-looping; stale-book rejection is
the detector's per-direction freshness guard (M4) and backpressure is the
synchronous store fan-out + detection-drop-while-placing (M6); full pipeline
integration test in `src/runtime/pipeline.integration.test.ts` drives real gRPC for
both data plugins → ingestion → store → strategy → paper executor), M8
(offset-betting strategy — new `offset_betting` strategy type: observe one side
on `observingVenue`, rest a maker bid on the other venue offset by `minEdge`,
hedge the complement on each fill; `OffsetBettingDetector`/`OffsetExecutor`/
`OffsetBettingStrategy` in `src/strategy/`; reuses venue services + safety
fences; see ROADMAP for v0 limitations).
Next: M9 (two-sided market-making strategy — see ROADMAP).

Execution safety: a strategy runs dry-run (paper venues) whenever `EXECUTION_ENABLED`
is off **or** its config sets `dryRun`. Live venues are only constructed when
`EXECUTION_ENABLED=true`, so the default boot never touches a venue SDK/credential.
Kill switch is checked per detection tick (cancel-only). Live venue order/fill code is
implemented but untested against real venues — treat as the armed, unverified path.
`MAX_ARBS_PER_PROCESS` (0 = unlimited) is a process-wide `PlacementBudget`, shared by
every executor and consumed once per committed arb, never refunded. Set it to `1` to
prove out the live path with exactly one arb per restart.

Testing note: grpc-js integration tests build their own in-process fake server
and inline the stream opener (don't import `grpc.ts`); kill upstreams with
`forceShutdown()` (not `tryShutdown`, which blocks on open streams).

Control-plane conventions (hold these in M3+): mutations go controller → service
→ repository and the service updates the registry; reads may serve from the
registry; controllers validate input with zod and return serialized DTOs (never
raw entities); services throw `AppError`s, the server maps them to status codes.
Enable/disable drives the runtime manager (`onChanged` → `reconcile()`): enabling
starts a strategy, disabling stops it.
