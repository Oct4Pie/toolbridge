#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# Docker exec must not consume input that belongs to the caller.
exec </dev/null

project="toolbridge-demo-$$-${RANDOM}"
export GATEWAY_LOCAL_IMAGE="$project:local"
compose() {
  docker compose --env-file /dev/null -p "$project" -f deploy/gateway.compose.yml "$@"
}
cleanup() {
  local status=$?
  trap - EXIT
  local removed=0
  if (( status != 0 )); then compose logs --tail=15 >&2 || true; fi
  compose down --volumes --rmi local >&2 || removed=1
  if docker image inspect "$GATEWAY_LOCAL_IMAGE" >/dev/null 2>&1; then
    docker image rm "$GATEWAY_LOCAL_IMAGE" >&2 || removed=1
  fi
  if (( removed == 0 )); then
    printf '\nDemo containers and local data removed.\n'
  fi
  if (( status != 0 )); then exit "$status"; fi
  exit "$removed"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

printf 'Starting ToolBridge Gateway with two mock providers…\n'
compose up --build -d --wait --wait-timeout 120 >&2
base="http://$(compose port gateway 3100)"
admin() {
  compose exec -T gateway node dist/src/gateway/admin.js "$@"
}
tenant=$(admin create-tenant demo | node -pe 'JSON.parse(fs.readFileSync(0)).id')
key=$(admin issue-key "$tenant" demo 120 100000 | node -pe 'JSON.parse(fs.readFileSync(0)).secret')

api() {
  local path=$1
  shift
  curl --fail --silent --show-error --max-time 8 \
    -H "Authorization: Bearer $key" -H 'Content-Type: application/json' "$@" "$base$path"
}

from=$(date -u +%F)
printf '\nPOST /v1/chat/completions  →  primary\n'
api /v1/chat/completions -d '{"model":"demo","messages":[{"role":"user","content":"What is the weather in Paris?"}],"tools":[{"type":"function","function":{"name":"weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]}' |
  node -e '
    const result = JSON.parse(require("node:fs").readFileSync(0));
    const call = result.choices[0].message.tool_calls[0].function;
    const args = JSON.parse(call.arguments);
    require("node:assert/strict").deepEqual([result.provider, call.name, args.city], ["primary", "weather", "Paris"]);
    console.log("  Translated tool call:", call.name + "(" + JSON.stringify(args) + ")");
  '

printf '\nStop the primary mock container.\n'
compose kill primary >&2
printf 'POST /v1/chat/completions  →  automatic failover\n'
api /v1/chat/completions -d '{"model":"demo","messages":[{"role":"user","content":"hello"}]}' |
  node -e '
    const result = JSON.parse(require("node:fs").readFileSync(0));
    require("node:assert/strict").equal(result.provider, "backup");
    console.log("  " + result.choices[0].message.content);
  '

printf '\nGET /v1/usage  →  authenticated tenant only\n'
to=$(date -u +%F)
usage=
for ((attempt = 0; attempt < 20; attempt++)); do
  usage=$(api "/v1/usage?from=$from&to=$to")
  if node -e 'const {data} = JSON.parse(require("node:fs").readFileSync(0)); process.exit(data.reduce((sum, day) => sum + day.requests, 0) === 2 ? 0 : 1)' <<< "$usage"; then
    break
  fi
  sleep 0.2
done
node -e '
  const {data} = JSON.parse(require("node:fs").readFileSync(0));
  const totals = ["requests", "prompt_tokens", "completion_tokens"].map((field) =>
    data.reduce((sum, day) => sum + day[field], 0));
  require("node:assert/strict").deepEqual(totals, [2, 24, 8]);
  console.log("  %d requests · %d prompt tokens · %d completion tokens", ...totals);
' <<< "$usage"
