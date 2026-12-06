# ToolBridge Gateway

ToolBridge gives a team one OpenAI- and Ollama-compatible chat endpoint with per-key quotas,
provider failover, and tenant usage. It turns XML emitted by text-only models into structured tool calls.

A client can keep its SDK and model alias when the backend changes. The gateway filters model
access and shares quota state across replicas, so running a second replica doesn't double a key's
budget. See the [design](docs/DESIGN.md) and [operations guide](docs/OPERATIONS.md).

![ToolBridge translates a weather tool call, switches to a backup provider, and reports usage](docs/media/gateway-demo.gif)

## Quick start

With Node.js 24, Docker Compose, and curl, run from the repository root:

```sh
./scripts/demo.sh
./scripts/test.sh
```

The demo prints a translated weather call, stops the primary mock, and shows the backup
response and tenant usage. Both scripts clean up their containers. The test runner installs
dependencies and uses Postgres, Redis, DynamoDB Local, and local provider fixtures. CI runs the same command.

For a running stack or your own providers, see [operations](docs/OPERATIONS.md).
The [AWS reference](infra/gateway/README.md) has deployment steps for a single EC2 host.

## Gateway or standalone proxy

| Mode | Gateway | Standalone proxy |
| --- | --- | --- |
| Chat | OpenAI and Ollama, ordered providers per model | OpenAI and Ollama, one backend per format |
| Access | Tenant keys, model allowlists, quotas, usage | Shared client keys |
| Other routes | Filtered model catalog | Embeddings, selected passthrough, optional Ollama management |

The [standalone proxy](docs/LEGACY.md) is the default when you start ToolBridge without gateway mode.

## Results

At 1,800 offered requests/s, all 18,001 scheduled requests returned a valid tool call in a
10-second hold. Gateway overhead was 22.39 ms p95. At 2,400 requests/s, 19,239 of 24,001
completed. These are local mock-provider runs. See the [full results](docs/RESULTS.md) and
[remaining verification](docs/ROADMAP.md).

## How it was built

The gateway reuses the original proxy's translation and tool-call parser. AI coding agents
helped build and review the gateway. Verification used HTTP integration tests, provider
failure drills, a fresh-clone Docker demo, and k6.

## License

[MIT](LICENSE)
