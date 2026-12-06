#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

npm ci --cache .cache/npm --include=dev --no-audit

project="toolbridge-test-$$-${RANDOM}"
compose() {
  docker compose --env-file /dev/null -p "$project" -f deploy/gateway-test.compose.yml "$@"
}
cleanup() {
  local status=$?
  trap - EXIT
  if (( status != 0 )); then
    compose logs --tail=50 >&2 || true
  fi
  compose down --volumes || { if (( status == 0 )); then status=1; fi; }
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

compose up -d --wait --wait-timeout 90
postgres=$(compose port postgres 5432)
redis=$(compose port redis 6379)
dynamo=$(compose port dynamodb 8000)

# These fixtures always use the isolated local stack.
export GATEWAY_TEST_DATABASE_URL="postgres://toolbridge:local-dev@$postgres/toolbridge"
export GATEWAY_TEST_REDIS_URL="redis://$redis"
export GATEWAY_TEST_DDB_ENDPOINT="http://$dynamo"
export DOTENV_CONFIG_PATH=/dev/null RUN_REAL_BACKEND_TESTS=false
export BACKEND_LLM_API_KEY=local-test-only BACKEND_LLM_BASE_URL=http://127.0.0.1:1/v1
export OLLAMA_BASE_URL=http://127.0.0.1:1

npm run test:all -- "$@"
