#!/usr/bin/env bash
# Shared config + helpers for the arbitrage-plugin control-plane curl scripts.
# Sourced by the other scripts. Override any value by exporting it first, e.g.
#   ORIENTATION=inverted ./create-market-pair.sh
#   BASE_URL=http://host:8082 ./create-strategy.sh <marketPairId>

# --- Control plane ---
: "${BASE_URL:=http://localhost:8082}"

# --- Market pair: the real-world event linked across both venues ---
: "${LABEL:=TEST_LEBRON}"

# Polymarket binary market: condition id + the two outcome token ids.
: "${POLYMARKET_CONDITION_ID:=0x0ff22cf1f7f86a8f6a1f46ebff9afc02d2f2f8be82ed1655a079fd2f8b8d450e}"
: "${POLYMARKET_YES_TOKEN_ID:=62429084067171308316390058541012087925567325563248051217584518806867987132248}"
: "${POLYMARKET_NO_TOKEN_ID:=89875746697207293701645144951802475381650054489316986030574927315911706093686}"

# Kalshi market ticker.
: "${KALSHI_MARKET_TICKER:=KXNEXTTEAMNBA-26LJAM-MIA}"

# Orientation of Polymarket-YES vs. Kalshi:
#   aligned  -> Polymarket-YES  means the SAME outcome as Kalshi-YES
#   inverted -> Polymarket-YES  means the SAME outcome as Kalshi-NO
# !!! VERIFY THIS against what each venue's YES actually resolves to before
# trusting any detection — a wrong orientation silently inverts the edge math.
: "${ORIENTATION:=aligned}"

# --- Strategy defaults (detection-only: dryRun=true) ---
: "${STRATEGY_TYPE:=arbitrage}"
: "${STRATEGY_MIN_NET_EDGE:=0.01}"   # per-share net edge to label an arb_edge
: "${MAX_POSITION_SIZE:=100}"        # caps are inert until M6, but required fields
: "${MAX_NOTIONAL:=100}"
: "${DRY_RUN:=true}"                 # keep true — never place orders

# --- Where the scripts stash created ids so they can chain ---
: "${PAIR_ID_FILE:=$(dirname "${BASH_SOURCE[0]}")/.last-pair-id}"
: "${STRATEGY_ID_FILE:=$(dirname "${BASH_SOURCE[0]}")/.last-strategy-id}"

# Pretty-print JSON from stdin if jq is available, else pass through.
pretty() {
  if command -v jq >/dev/null 2>&1; then jq .; else cat; fi
}

# Extract a top-level JSON string field from stdin. json_field id
json_field() {
  local field="$1"
  if command -v jq >/dev/null 2>&1; then
    jq -r ".${field} // empty"
  else
    python3 -c "import sys,json;print(json.load(sys.stdin).get('${field}',''))"
  fi
}
