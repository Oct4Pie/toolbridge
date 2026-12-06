# ToolBridge Gateway

ToolBridge Gateway gives small teams one OpenAI- and Ollama-compatible endpoint with per-key
quotas, provider failover, and usage tracking. It turns text-formatted model output into
structured tool calls, even when the upstream model lacks native tool calling.

![Terminal recording of ToolBridge translating a weather tool call, failing over after the primary stops, and reporting tenant usage](docs/media/gateway-demo.gif)

## Run it locally

```bash
./scripts/demo.sh
```

With Node.js and Docker Compose, the demo starts a local stack, translates `weather({"city":"Paris"})`,
kills the primary mock, and shows the backup response and tenant usage. It cleans up on exit.

## Run the tests

```bash
./scripts/test.sh
```

CI runs the same command. It uses real Postgres and Redis, DynamoDB Local, and fault-injection
provider fixtures. Use Node.js 24 for the same runtime as CI.

## Architecture

Postgres stores tenants and hashed API keys. Redis shares quotas across replicas and backs the optional
response cache. Each gateway routes and translates chat, tracks provider circuit breakers, and writes
usage events to DynamoDB. Prometheus, Grafana, and OpenTelemetry show what happened on each path.
[Design and tradeoffs](docs/DESIGN.md)

## Measured results

**1,800 requests/s** and **22.39 ms p95 gateway overhead** in a 10-second local k6 hold
against a mock provider. All 18,001 scheduled requests returned a valid tool call.
[Workload, percentiles, and test results](docs/RESULTS.md)

## How this was built

AI coding agents built and reviewed the gateway upgrade. Verification used unit and HTTP
integration tests, provider failure drills, a Docker demo from a fresh clone, and k6 load
tests against a local mock provider. [Brief checklist and review findings](docs/REVIEW_GUIDE.md)

[Operations](docs/OPERATIONS.md) · [Original proxy](docs/LEGACY.md) · [AWS reference](infra/gateway/README.md) · [Next steps](docs/NEXT_STEPS.md) · [MIT license](LICENSE)
