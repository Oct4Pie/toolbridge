# ToolBridge Gateway

ToolBridge serves OpenAI- and Ollama-compatible chat requests with per-key quotas and provider failover. It parses XML tool replies into structured calls.

![A translated weather call, backup provider response, and tenant usage](docs/media/gateway-demo.gif)

## Quick start

Run both commands from the checkout with Node.js 24, Docker Compose, and curl installed.

```sh
./scripts/demo.sh
./scripts/test.sh
```

The demo stops the primary mock provider and shows the backup response. At 1,800 offered requests/s with local mock providers, all 18,001 requests returned a valid tool call and gateway overhead was 22.39 ms p95. [Results](docs/RESULTS.md)

## Doctor

`toolbridge doctor` sends tool-call probes to a local inference server and checks returned names, arguments, and stream endings. [Doctor quick start and matrix](docs/doctor/README.md)

[Design](docs/DESIGN.md) · [Operations](docs/OPERATIONS.md) · [AWS reference](infra/gateway/README.md) · [Standalone proxy](docs/LEGACY.md) · [MIT](LICENSE)

I used AI coding tools. HTTP tests check quota enforcement and provider failover.
