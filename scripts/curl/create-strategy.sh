#!/usr/bin/env bash
# Create a strategy for a market pair (detection-only: dryRun=true).
# Usage: ./create-strategy.sh [marketPairId]
#   marketPairId resolves from: $1  ->  $MARKET_PAIR_ID  ->  .last-pair-id file
# Prints the created strategy (stderr) and the new strategyId (stdout).
set -euo pipefail
cd "$(dirname "$0")"
source ./env.sh

market_pair_id="${1:-${MARKET_PAIR_ID:-}}"
if [ -z "${market_pair_id}" ] && [ -f "${PAIR_ID_FILE}" ]; then
  market_pair_id=$(cat "${PAIR_ID_FILE}")
fi
if [ -z "${market_pair_id}" ]; then
  echo "usage: $0 <marketPairId>  (or run create-market-pair.sh first, or set MARKET_PAIR_ID)" >&2
  exit 1
fi

body=$(cat <<JSON
{
  "marketPairId": "${market_pair_id}",
  "type": "${STRATEGY_TYPE}",
  "params": { "minNetEdge": "${STRATEGY_MIN_NET_EDGE}" },
  "maxPositionSize": "${MAX_POSITION_SIZE}",
  "maxNotional": "${MAX_NOTIONAL}",
  "dryRun": ${DRY_RUN}
}
JSON
)

echo "POST ${BASE_URL}/strategies (marketPairId=${market_pair_id})" >&2
resp=$(curl -sS -X POST "${BASE_URL}/strategies" \
  -H 'content-type: application/json' -d "${body}")
echo "${resp}" | pretty >&2

id=$(echo "${resp}" | json_field id)
if [ -z "${id}" ]; then
  echo "!! failed to create strategy (see response above)" >&2
  exit 1
fi
echo "${id}" > "${STRATEGY_ID_FILE}"
echo "${id}"
