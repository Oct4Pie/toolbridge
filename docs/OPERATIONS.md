# Gateway operations

## Keep the demo stack running

Run this from the repository root with Node.js 24, Docker Compose, and curl. Compose assigns
loopback ports and keeps state in the named project until you remove it.

```bash
export COMPOSE_PROJECT_NAME="toolbridge-local-$$"
export GATEWAY_LOCAL_IMAGE="${COMPOSE_PROJECT_NAME}:local"
tb() { docker compose --env-file /dev/null -f deploy/gateway.compose.yml "$@"; }
tb up --build -d --wait
BASE="http://$(tb port gateway 3100)"
```

Create a tenant and issue a key. The CLI prints the key once and stores only its digest.

```bash
tb_admin() { tb exec -T gateway node dist/src/gateway/admin.js "$@"; }
TENANT=$(tb_admin create-tenant "local-$(date +%s)" | node -pe 'JSON.parse(fs.readFileSync(0)).id')
ISSUED=$(tb_admin issue-key "$TENANT" demo 120 100000)
KEY=$(node -pe 'JSON.parse(fs.readFileSync(0)).secret' <<< "$ISSUED")
KEY_ID=$(node -pe 'JSON.parse(fs.readFileSync(0)).id' <<< "$ISSUED")
```

```bash
curl -fsS "$BASE/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"demo","messages":[{"role":"user","content":"hello"}]}'
curl -fsS "$BASE/v1/usage" -H "Authorization: Bearer $KEY"
```

Repeat chat after `tb kill primary` to see the backup. After `tb start primary`, allow
two seconds for a breaker probe. Usage writes finish asynchronously. The usage endpoint accepts
`?from=YYYY-MM-DD&to=YYYY-MM-DD` for up to 31 inclusive UTC days. Every valid key can see its
tenant's usage. The emulator loses its usage history on restart.

Print the local dashboard and telemetry URLs.

```bash
printf 'Grafana     http://%s/d/toolbridge-gateway/toolbridge-gateway\n' "$(tb port grafana 3000)"
printf 'Jaeger      http://%s\n' "$(tb port jaeger 16686)"
printf 'Prometheus  http://%s\n' "$(tb port prometheus 9090)"
```

```bash
tb_admin revoke-key "$KEY_ID"
unset KEY KEY_ID ISSUED
tb down --volumes
docker image rm "$GATEWAY_LOCAL_IMAGE"
unset COMPOSE_PROJECT_NAME GATEWAY_LOCAL_IMAGE
```

## Configure a gateway instance

Set `TOOLBRIDGE_GATEWAY=true`, `GATEWAY_DATABASE_URL`, `GATEWAY_REDIS_URL`, and
`GATEWAY_ROUTES_JSON`. Use `GATEWAY_DYNAMODB_ENDPOINT` for DynamoDB Local. For AWS,
set `AWS_REGION` and `GATEWAY_USAGE_TABLE` and give the runtime role access to the table.
Set provider credentials in environment variables named by `apiKeyEnv`. Each URL is a full
chat endpoint controlled by the operator.

```json
{
  "providers": {
    "first": {
      "url": "https://first.example/v1/chat/completions",
      "apiKeyEnv": "FIRST_LLM_KEY",
      "timeoutMs": 4000,
      "streamUsage": true
    },
    "second": {
      "url": "http://ollama:11434/api/chat",
      "format": "ollama",
      "streamIdleMs": 15000
    }
  },
  "models": {
    "team-model": [
      {"provider": "first", "model": "provider-model-id"},
      {"provider": "second", "model": "local-model-id"}
    ]
  }
}
```

A provider ID on its own uses the public model alias upstream. See [DESIGN.md](DESIGN.md)
for optional settings. Initialize Postgres with `node dist/src/gateway/admin.js migrate`.
With a local DynamoDB endpoint, that command also creates the usage table and enables TTL.

Clients present `Authorization: Bearer` or `x-api-key`. Gateway routes include
`POST /v1/chat/completions`, `POST /api/chat`, `GET /v1/models`, and `GET /v1/usage`.
Run without gateway mode for the [original single-user proxy](LEGACY.md).
