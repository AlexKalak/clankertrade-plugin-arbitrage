#!/usr/bin/env bash
# List all strategies (with live runtime status).
# Usage: ./get-strategies.sh [strategyId]   (omit id for the full list)
set -euo pipefail
cd "$(dirname "$0")"
source ./env.sh

path="/strategies"
[ $# -gt 0 ] && path="/strategies/$1"

echo "GET ${BASE_URL}${path}" >&2
curl -sS "${BASE_URL}${path}" | pretty
