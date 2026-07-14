# arbitrage-plugin — API Contracts

## Consumed — order books (gRPC, the data plugins)

This plugin is a **consumer** of the two data plugins. Their gRPC protos are the
only allowed integration surface; nothing else about them may be relied upon. The
`.proto` files are vendored in this plugin's `proto/` as pinned contract copies —
`proto/polymarket_data.proto` and `proto/kalshi_data.proto` (provenance and
refresh steps in `proto/README.md`).

### polymarketdata.v1.PolymarketDataService (`:9090`)
- `SubscribeToOrderBookByTokenId(token_id) -> stream OrderBook` — depth, sizing.
- `SubscribeToBestBidAskUpdatesByTokenId(token_id) -> stream BestBidAskUpdate` — fast top.
- `GetOrderBookByTokenId(token_id) -> OrderBook` — snapshot/recovery.

`OrderBook`: `token_id`, `condition_id`, `market_id`, `outcome`, `last_updated_at`,
`bids[]`, `asks[]`, `source_timestamp`. Prices decimals in [0,1].

### kalshidata.v1.KalshiDataService (`:9091`)
- `SubscribeToOrderBook(market_ticker, outcome) -> stream OrderBook`
- `SubscribeToBestBidAskUpdates(market_ticker, outcome) -> stream BestBidAskUpdate`
- `GetOrderBook(market_ticker, outcome) -> OrderBook`

`OrderBook`: `market_ticker`, `outcome`, `last_updated_at`, `bids[]`, `asks[]`,
`source_timestamp`. The kalshi-data-plugin already emits dollar prices on the
[0,1] scale, so ingest passes them through unchanged (no cents rescaling).

## Consumed — execution & user fills (venue APIs, NOT the data plugins)

Order placement and this account's trade/fill streams come directly from the
venue trading APIs, encapsulated in the venue services:

- **Polymarket** — `@polymarket/clob-client` (signed with a wallet key). Place/
  cancel orders; subscribe to the CLOB **user channel** for this account's fills.
- **Kalshi** — Kalshi REST trading API (RSA-signed requests) for place/cancel;
  Kalshi **user WebSocket** for this account's fills.

> These are private, authenticated feeds scoped to our account. They are the
> market-making feedback loop and are entirely separate from the public order-book
> streams above. The data plugins do **not** provide user or trade-print streams.

## Exposed — HTTP control plane (`:8082`)

JSON over HTTP (Fastify). All money values are strings. Input validated with
`zod` (`400` on invalid). **This API never places orders** — it manages/observes
strategies; executors place orders.

### Health
- `GET /healthz` → `{ status, uptimeSec, ingestion:{polymarket,kalshi}, venues:{polymarket,kalshi}, strategiesRunning, killSwitch }`

### Market pairs
- `GET /market-pairs`
- `GET /market-pairs/:id`
- `POST /market-pairs` — `{ label, polymarketConditionId, polymarketYesTokenId, polymarketNoTokenId, kalshiMarketTicker, orientation }`
- `PATCH /market-pairs/:id` — update `orientation`/`label`
- `DELETE /market-pairs/:id`

### Strategies
- `GET /strategies` → configs + live runtime status
- `GET /strategies/:id` → config + live runtime status
- `POST /strategies` — `{ marketPairId, type, params, minPositionSize?, maxPositionSize, maxNotional, dryRun }`
- `PATCH /strategies/:id` — update `params`/caps/`dryRun`
- `POST /strategies/:id/enable` / `POST /strategies/:id/disable` — start/stop the
  per-pair runtime for this strategy
- `DELETE /strategies/:id`

Enabling a strategy makes the runtime instantiate it, subscribe to its pair's
books (shared upstream subscription) and its user-fill feed, and — if
`EXECUTION_ENABLED` and not dry-run and kill switch clear — allow live orders.

### Kill switch (safety)
- `GET /kill-switch` → `{ tripped: boolean }`
- `POST /kill-switch/trip` → all executors go cancel-only, no new orders
- `POST /kill-switch/reset` → clear (does not auto-resume disabled strategies)

### Observability (read-only)
- `GET /detections?strategyId=&since=&limit=` — recent emitted detections
- `GET /orders?strategyId=&status=&limit=` — orders the executors placed
- `GET /fills?strategyId=&since=&limit=` — received fills
- `GET /strategies/:id/open-orders` — executor's current open-order state
- `GET /state/:venue/:marketKey/:outcome` — current `NormalizedBook` from the store

## Versioning
- Plugin is `0.1.0`. Breaking changes to the HTTP control plane require a major
  bump. New fields are additive; backward compatibility preserved where possible.
