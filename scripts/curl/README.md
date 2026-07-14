# control-plane curl scripts

Small helpers for driving the arbitrage-plugin HTTP control plane (`:8082`) to
create a market pair and a **detection-only** strategy. Nothing here places
orders — strategies are created with `dryRun: true` and the plugin has no live
executor yet (M6).

Prereqs: the plugin (`npm run dev`) and both data plugins running; `jq`
recommended (falls back to `python3`).

## Quick start

```bash
cd scripts/curl
./setup.sh            # create pair + strategy + enable, using env.sh defaults
```

Or step by step:

```bash
pair=$(./create-market-pair.sh)     # prints marketPairId
strat=$(./create-strategy.sh "$pair")
./enable-strategy.sh "$strat"
```

Each script also stashes the id (`.last-pair-id`, `.last-strategy-id`), so with
no argument the next script picks it up automatically.

## Reads

```bash
./get-market-pairs.sh            # list all pairs
./get-market-pairs.sh <id>       # one pair
./get-strategies.sh              # list all strategies (with runtime status)
./get-strategies.sh <id>         # one strategy
```

## Configuration

All values live in `env.sh` and are overridable via environment variables:

```bash
ORIENTATION=inverted ./create-market-pair.sh
STRATEGY_MIN_NET_EDGE=0 ./create-strategy.sh   # record even marginal edges
BASE_URL=http://host:8082 ./setup.sh
```

The default pair is preloaded with the WTA-doubles event:
`KXWTADOUBLES-26JUL06NOSSRAPITSIS-NOSSRA` ↔ Polymarket condition
`0x08bbbf…3ad2`.

> **Verify `ORIENTATION`.** `aligned` assumes Polymarket-YES resolves to the same
> outcome as Kalshi-YES; use `inverted` otherwise. A wrong value silently flips
> the edge math.

## Watch it

```bash
curl -s "localhost:8082/detections?strategyId=$strat&limit=20" | jq
# Polymarket books are keyed by conditionId + outcome (like Kalshi's ticker):
curl -s "localhost:8082/state/polymarket/$POLYMARKET_CONDITION_ID/YES" | jq
curl -s "localhost:8082/state/kalshi/$KALSHI_MARKET_TICKER/NO" | jq
curl -s localhost:8082/healthz | jq
```
