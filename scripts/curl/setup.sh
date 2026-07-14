#!/usr/bin/env bash
# One-shot: create the market pair, create a detection-only strategy, enable it.
# All values come from env.sh (override by exporting before running).
set -euo pipefail
cd "$(dirname "$0")"

pair_id=$(./create-market-pair.sh)
echo "market pair: ${pair_id}" >&2

strategy_id=$(./create-strategy.sh "${pair_id}")
echo "strategy:    ${strategy_id}" >&2

./enable-strategy.sh "${strategy_id}"

echo >&2
echo "watch detections:  curl -s '${BASE_URL:-http://localhost:8082}/detections?strategyId=${strategy_id}&limit=20' | jq" >&2
