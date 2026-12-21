#!/usr/bin/env bash
set -euo pipefail
set -m
cd "$(dirname "$0")/.."
mode="${1:-test}"
if [[ "$mode" != test && "$mode" != site ]]; then
  echo "Usage: $0 test|site" >&2
  exit 2
fi
export DOTENV_CONFIG_PATH=/dev/null RUN_REAL_BACKEND_TESTS=false
if [[ "$mode" == test ]]; then
  npm ci
  npm run build
  node_modules/.bin/mocha --reporter dot 'dist/src/test/**/*.test.js' --exclude 'dist/src/test/gateway/**'
fi
container="toolbridge-doctor-${BASHPID:-$$}-$RANDOM"
mkdir -p .doctor
scratch="$(mktemp -d "$PWD/.doctor/local.XXXXXXXX")"
worker=""
db=""
cleanup() {
  if [[ -n "$worker" ]]; then
    kill -TERM -- "-$worker" 2>/dev/null || true
    wait "$worker" 2>/dev/null || true
  fi
  if [[ -n "$db" ]]; then docker rm -f "$db" >/dev/null; fi
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

db="$(docker run -d --name "$container" -e POSTGRES_USER=doctor -e POSTGRES_PASSWORD=doctor-local -e POSTGRES_DB=doctor -p 127.0.0.1::5432 postgres:17-alpine)"
for ((attempt=0; attempt<60; attempt++)); do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U doctor -d doctor >/dev/null 2>&1; then break; fi
  sleep .25
done
db_port="$(docker port "$db" 5432/tcp)"
export DATABASE_URL="postgres://doctor:doctor-local@$db_port/doctor"
export DATABASE_URL_UNPOOLED="$DATABASE_URL"
node scripts/doctor-db.mjs migrate
node scripts/doctor-db.mjs seed

port="$(node -e 'const net=require("node:net");const server=net.createServer().listen(0,"127.0.0.1",()=>{console.log(server.address().port);server.close()});')"
url="http://127.0.0.1:$port"
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB="$DATABASE_URL" \
CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false \
WRANGLER_SEND_METRICS=false \
node node_modules/wrangler/bin/wrangler.js dev --local --ip 127.0.0.1 --port "$port" --inspector-port 0 >"$scratch/worker.log" 2>&1 &
worker=$!
for ((attempt=0; attempt<120; attempt++)); do
  if curl --max-time 1 -fs "$url/healthz" >/dev/null; then break; fi
  if ! kill -0 "$worker" 2>/dev/null; then break; fi
  sleep .25
done
if ! curl --max-time 3 -fs "$url/api/runs" > /dev/null; then
  cat "$scratch/worker.log" >&2
  exit 1
fi
echo "Doctor matrix at $url"
if [[ "$mode" == test ]]; then
  node scripts/doctor-site-test.mjs "$url" "$scratch" || { cat "$scratch/worker.log" >&2; exit 1; }
else
  wait "$worker"
fi
