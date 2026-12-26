# Gateway operations

## Local stack

From the repository root, use Node.js 24, Docker Compose, and curl.

```sh
export COMPOSE_PROJECT_NAME="toolbridge-local-$$"
export GATEWAY_LOCAL_IMAGE="${COMPOSE_PROJECT_NAME}:local"
tb() { docker compose --env-file /dev/null -f deploy/gateway.compose.yml "$@"; }
tb up --build -d --wait
BASE="http://$(tb port gateway 3100)"
tb_admin() { tb exec -T gateway node dist/src/gateway/admin.js "$@"; }
TENANT=$(tb_admin create-tenant "local-$(date +%s)" | node -pe 'JSON.parse(fs.readFileSync(0)).id')
ISSUED=$(tb_admin issue-key "$TENANT" demo 120 100000)
KEY=$(node -pe 'JSON.parse(fs.readFileSync(0)).secret' <<< "$ISSUED")
KEY_ID=$(node -pe 'JSON.parse(fs.readFileSync(0)).id' <<< "$ISSUED")

curl -fsS "$BASE/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"demo","messages":[{"role":"user","content":"hello"}]}'
curl -fsS "$BASE/v1/usage" -H "Authorization: Bearer $KEY"
```

Repeat chat after `tb kill primary`. Use `tb start primary` to restore it and give the breaker
two seconds before probing. Usage writes are asynchronous and the emulator loses them on restart.
Use `tb port` with `grafana 3000`, `jaeger 16686`, or `prometheus 9090` for loopback URLs.
Grafana provisions the `toolbridge-gateway` dashboard. The scrape token in this stack is a local fixture.

```sh
tb_admin revoke-key "$KEY_ID"
unset KEY KEY_ID ISSUED
tb down --volumes --rmi local
unset COMPOSE_PROJECT_NAME GATEWAY_LOCAL_IMAGE
```

## Gateway configuration

Build with `npm ci && npm run build`, or `docker build -t toolbridge .`. Set
`TOOLBRIDGE_GATEWAY=true`, `GATEWAY_DATABASE_URL`, `GATEWAY_REDIS_URL`, and
`GATEWAY_ROUTES_JSON`. Point `GATEWAY_DYNAMODB_ENDPOINT` at DynamoDB Local, or give the
runtime IAM role access to the AWS table. Defaults are `us-east-1`, table
`toolbridge-usage`, and 30 days of retention.

```json
{
  "providers": {
    "first": { "url": "https://first.example/v1/chat/completions", "apiKeyEnv": "FIRST_LLM_KEY" },
    "second": { "url": "http://ollama:11434/api/chat", "format": "ollama" }
  },
  "models": {
    "team-model": [{ "provider": "first", "model": "upstream-model" }, "second"]
  }
}
```

A request without a token limit gets 4,096 completion tokens. All of them count against the key's
tokens per minute, however short the reply is. `GATEWAY_DEFAULT_COMPLETION_TOKENS` changes the limit.

Use full provider chat URLs. A bare provider ID uses the client-facing model name upstream.
Provider defaults are OpenAI format, a 4,000 ms attempt budget, a 15,000 ms stream idle
limit, and one connection retry. Use `streamUsage: true` only on providers that accept
`stream_options.include_usage`. If a provider refuses it anyway, the gateway sends the
request again without it, and those streams have no token usage. Completion limits default
to 256 with an 8,192 cap.
OpenAI-format providers get the common chat fields only, so that a request can't choose another
model (`models`, `route`), be stored (`store`) or cost more (`service_tier`, `plugins`). To pass
on more fields, list them in the provider's `extraFields`, such as `["service_tier"]`.
The breaker opens after three consecutive transient failures and cools down for 10 seconds.
Then one request tries the provider, and the others follow once its answer starts.
The cache is off unless `GATEWAY_CACHE_TTL_SECONDS` is positive. It stores nothing more once
Redis uses half of its `maxmemory`, so that the quotas always have room. Set a `maxmemory`:
without one there is no limit.

Run `node dist/src/gateway/admin.js migrate` to initialize Postgres and, with a local
DynamoDB endpoint, the usage table and its TTL. Start with `npm run start:js`.
Clients send the issued key as Bearer or `x-api-key`. Every tenant key can read that tenant's
usage for up to 31 inclusive UTC days with `?from=YYYY-MM-DD&to=YYYY-MM-DD`.

Set `GATEWAY_METRICS_TOKEN` to a separate secret and configure Prometheus to send it as
a Bearer token. Without a token configured, `/metrics` returns 404.
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` enables trace export.
`/readyz` checks all three stores, and that Redis accepts writes. Shutdown allows 20 seconds
for active HTTP connections, then drains usage writes and flushes traces. Compose gives the
process 30 seconds.

See the [AWS reference](../infra/gateway/README.md) for a TLS deployment.
