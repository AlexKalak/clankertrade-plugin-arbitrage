# arbitrage-plugin — Build Plan

Ordered milestones. Each is independently reviewable and leaves the plugin
working. The strategy is the unit throughout: detector (pure) + executor
(stateful) composed inside a per-pair strategy, supervised by the runtime manager.

## M0 — Scaffold & config
- Init TypeScript (strict), `package.json`, `tsconfig`, `.env.example`,
  `Dockerfile`. Deps: `@grpc/grpc-js`, `@grpc/proto-loader`, `typeorm`, `pg`,
  `fastify`, `zod`, `decimal.js`, `pino`, `tsx`, `@polymarket/clob-client`.
- Set up TypeScript client generation from the protos already vendored in
  `proto/` (`polymarket_data.proto`, `kalshi_data.proto`; see `proto/README.md`).
- Env-based `Config` with startup validation (fail-fast).
- `GET /healthz` returning static OK.
- **Done when:** `npm run dev` boots, connects to Postgres, `/healthz` responds.

## M1 — Persistence layer
- TypeORM datasource + entities: `MarketPair`, `StrategyConfig`, `Detection`,
  `Order`, `Fill` (decimal columns, string transformers, dedupe/unique keys).
- Auto-migration on startup; repositories behind interfaces.
- **Done when:** tables are created; repositories have unit tests against a test DB.

## M2 — Pair & strategy management (control plane)
- `/market-pairs` and `/strategies` CRUD + enable/disable.
- Kill-switch endpoints (state only, no executors yet).
- In-memory registries kept in sync with mutations.
- **Done when:** pairs and strategy configs can be managed via HTTP and reflected
  in the registries.

## M3 — Ingestion + shared state store
- `PolymarketDataClient` / `KalshiDataClient` with reconnect + resubscribe.
- Normalize into `NormalizedBook` (price-scale reconciliation).
- `MarketStateStore` with pub/sub and **deduped upstream subscriptions**.
- `GET /state/...` and ingestion health.
- **Done when:** an enabled pair produces live books in the store, visible via
  `/state`, and a killed upstream reconnects/resubscribes automatically.

## M4 — Detector component (the correctness core)
- Pure `detect(bothLegsBooks) -> DetectionResult`: cross-venue edge, orientation,
  depth-based sizing (walk the book), fee models, gross vs net.
- **Exhaustive unit tests** with fixed fixtures: aligned/inverted, thin books,
  fee edges, freshness/stale-book guards.
- **Done when:** given known books, the detector returns the exact expected edge,
  sizing, and legs — with zero I/O.

## M5 — Strategy runtime (detection wired, execution still dry-run)
- `Strategy` interface + `ArbitrageStrategy`: subscribe both legs from the store,
  feed the detector on updates, emit `DetectionResult`, persist debounced.
- Strategy / pair runtime manager: instantiate per enabled strategy, supervise
  lifecycle, crash isolation.
- `GET /detections`, `GET /strategies` status.
- Executor present but in **dry-run only** (records intended orders, places none).
- **Done when:** enabling an arbitrage strategy produces live detections from real
  book streams and would-be orders, with nothing placed.

## M6 — Venue services + executor (live path, fenced)
- `PolymarketVenue` / `KalshiVenue`: order port (place/cancel/replace with
  client-order-ids) + user-trades/fills provider (account fill streams).
- `Executor` component: holds open-order state, `onDetection`/`onFill`, places
  orders via the venue order port, reconciles fills into `Order`/`Fill`.
- Enforce safety: global kill switch (cancel-only), dry-run default, per-strategy
  enable, position/capital caps, no naked legs, fail loud.
- `GET /orders`, `GET /fills`, `GET /strategies/:id/open-orders`, kill-switch live.
- **Done when:** with `EXECUTION_ENABLED` off, a full dry-run cycle records intended
  orders and synthetic fills; the live path is implemented and gated off by default.

## M7 — Hardening
- Startup order reconciliation (query venue open orders), reconnect storms,
  backpressure, stale-book rejection, graceful shutdown (drain, cancel-only, close).
- Integration test against real data plugins over gRPC (paper executor only).

## M8 — Offset-betting (maker/hedge) strategy — done
- New strategy type `offset_betting`. Watches one side (`observingMarketSide`) of
  a market on `observingVenue` and rests a passive GTC bid for the equivalent
  claim on the *other* venue (the making venue is derived), offset below the
  observed price by `minEdge`. When that maker bid fills, it immediately hedges
  the *complementary* claim on the observing venue (IOC, limit `1 - fillPrice`),
  locking a per-share edge (≈ `minEdge` when the observed book is stable).
- Pieces: pure `OffsetBettingDetector` (walks the observed bid book to size the
  quote within `minPositionSize`/`maxPositionSize`/`maxNotional`, offsets from the
  *worst* crossed bid); `OffsetExecutor` (`QuotingExecutor` — keeps one order
  resting, cancel+replaces on any price/size change, cancels on
  no-quote/kill-switch/drain, hedges each maker fill, halts on an unhedgeable
  residual); `OffsetBettingStrategy` (subscribes the single observed book, routes
  both venues' fills to the executor). Reuses the venue services, `Order`/`Fill`
  persistence, kill switch, and dry-run/paper machinery.
- Known v0 limitations: no cross-fill inventory cap (each resting order is
  cap-bounded, but cumulative long inventory isn't); partial-IOC hedge residual
  isn't auto-detected (the venue port exposes no "IOC settled" signal) — a
  *rejected* hedge halts, a silently-underfilled one doesn't; `nakedLegPolicy` is
  accepted but v0 always halts on a naked maker leg.

## M9 (later) — Market-making strategy
- `MarketMakingStrategy` composing a two-sided quoting detector + inventory-aware
  executor driven by the fill feed. Reuses the same venue services and safety
  fences. (`market_making` strategy type is reserved; params contract is TBD.)

## Explicitly out of scope for v0
- Multi-pair strategies / portfolio-level capital allocation.
- Backtesting / historical analytics (the data plugins own raw history).

## Review gates
Run `/code-review` after M4 (detector math) and M6 (venue + executor). Run
`/security-review` on M6's credential and order-placement paths.
