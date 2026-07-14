#!/usr/bin/env bash
# Create a market pair on the control plane.
# Prints the created pair (stderr) and the new marketPairId (stdout).
set -euo pipefail
cd "$(dirname "$0")"
source ./env.sh

body=$(cat <<JSON
{
  "label": "${LABEL}",
  "polymarketConditionId": "${POLYMARKET_CONDITION_ID}",
  "polymarketYesTokenId": "${POLYMARKET_YES_TOKEN_ID}",
  "polymarketNoTokenId": "${POLYMARKET_NO_TOKEN_ID}",
  "kalshiMarketTicker": "${KALSHI_MARKET_TICKER}",
  "orientation": "${ORIENTATION}"
}
JSON
)

echo "POST ${BASE_URL}/market-pairs" >&2
resp=$(curl -sS -X POST "${BASE_URL}/market-pairs" \
  -H 'content-type: application/json' -d "${body}")
echo "${resp}" | pretty >&2

id=$(echo "${resp}" | json_field id)
if [ -z "${id}" ]; then
  echo "!! failed to create market pair (see response above)" >&2
  exit 1
fi
echo "${id}" > "${PAIR_ID_FILE}"
echo "${id}"
