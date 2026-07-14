#!/usr/bin/env bash
# Enable a strategy so the runtime starts it (subscribes books, runs detection).
# Usage: ./enable-strategy.sh [strategyId]
#   strategyId resolves from: $1  ->  $STRATEGY_ID  ->  .last-strategy-id file
set -euo pipefail
cd "$(dirname "$0")"
source ./env.sh

strategy_id="${1:-${STRATEGY_ID:-}}"
if [ -z "${strategy_id}" ] && [ -f "${STRATEGY_ID_FILE}" ]; then
  strategy_id=$(cat "${STRATEGY_ID_FILE}")
fi
if [ -z "${strategy_id}" ]; then
  echo "usage: $0 <strategyId>  (or run create-strategy.sh first, or set STRATEGY_ID)" >&2
  exit 1
fi

echo "POST ${BASE_URL}/strategies/${strategy_id}/enable" >&2
curl -sS -X POST "${BASE_URL}/strategies/${strategy_id}/enable" | pretty
