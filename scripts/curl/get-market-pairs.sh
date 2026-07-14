#!/usr/bin/env bash
# List all market pairs.
# Usage: ./get-market-pairs.sh [marketPairId]   (omit id for the full list)
set -euo pipefail
cd "$(dirname "$0")"
source ./env.sh

path="/market-pairs"
[ $# -gt 0 ] && path="/market-pairs/$1"

echo "GET ${BASE_URL}${path}" >&2
curl -sS "${BASE_URL}${path}" | pretty
