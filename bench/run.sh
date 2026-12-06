#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Docker exec must not consume input that belongs to the caller.
exec </dev/null
compose=(docker compose --env-file /dev/null -f deploy/gateway.compose.yml)
results=${RESULT_DIR:-.cache/benchmark}
mkdir -p "$results"

# Build and start the stack separately, so benchmark time starts with a ready database and provider.
gateway_url="http://$("${compose[@]}" port gateway 3100)"
mock_url="http://$("${compose[@]}" port primary 3400)"
curl -fsS "$gateway_url/readyz" >/dev/null
admin=( "${compose[@]}" exec -T gateway node dist/src/gateway/admin.js )
tenant=$("${admin[@]}" create-tenant "load-$(date +%s)-$$" | node -pe 'JSON.parse(fs.readFileSync(0)).id')
issued=$("${admin[@]}" issue-key "$tenant" demo 1000000 2000000000)
key=$(node -pe 'JSON.parse(fs.readFileSync(0)).secret' <<< "$issued")
key_id=$(node -pe 'JSON.parse(fs.readFileSync(0)).id' <<< "$issued")
trap '"${admin[@]}" revoke-key "$key_id" >/dev/null 2>&1 || true' EXIT

scrape() {
  curl -fsS -H 'Authorization: Bearer toolbridge-local-metrics' "$gateway_url/metrics" | rg '^(toolbridge_gateway_requests_total|toolbridge_gateway_usage_writes_total|toolbridge_gateway_breaker_state)' > "$1"
}
# Warm pools, HTTP keep-alives, JIT and translation code before recording.
URL="$gateway_url" GATEWAY_KEY="$key" RATE=50 DURATION=6s REPORT="$results/warmup.json" k6 run --quiet --log-output=none bench/chat.k6.js
for rate in ${RATES:-25 75 150 300 500 1000}; do
  scrape "$results/gateway-$rate-before.prom"
  URL="$gateway_url" GATEWAY_KEY="$key" RATE="$rate" DURATION="${DURATION:-15s}" REPORT="$results/gateway-$rate.json" k6 run --quiet --log-output=none bench/chat.k6.js
  sleep 3
  scrape "$results/gateway-$rate-after.prom"
done
for rate in ${DIRECT_RATES-25 300 1000}; do
  URL="$mock_url" TARGET=mock RATE="$rate" DURATION="${DURATION:-15s}" REPORT="$results/mock-$rate.json" k6 run --quiet --log-output=none bench/chat.k6.js
done
