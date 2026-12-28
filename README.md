<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/logo-dark.svg">
    <img src="docs/media/logo-light.svg" alt="ToolBridge" width="460">
  </picture>
</h1>

<p align="center">
  <strong>Tool calling for models that don't support it natively,<br>through the OpenAI, Anthropic and Ollama APIs your clients already use.</strong>
</p>

<p align="center">
  <a href="https://github.com/Oct4Pie/toolbridge/actions/workflows/ci.yml"><img src="https://github.com/Oct4Pie/toolbridge/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-24735E.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/Node.js-20%2B-24735E.svg" alt="Node.js 20 or newer">
  <a href="https://github.com/Oct4Pie/toolbridge/stargazers"><img src="https://img.shields.io/github/stars/Oct4Pie/toolbridge?style=flat&color=24735E" alt="GitHub stars"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#connect-a-client">Clients</a> ·
  <a href="#gateway">Gateway</a> ·
  <a href="#doctor">Doctor</a> ·
  <a href="#documentation">Docs</a>
</p>

---

ToolBridge sits between your client and the model. It describes the client's tools in the prompt, reads the XML the model writes back, and returns it as a normal structured tool call.

<table>
<tr><th>The model writes</th><th>Your client receives</th></tr>
<tr><td>

```xml
<toolbridge_calls>
  <get_weather>
    <city>Paris</city>
  </get_weather>
</toolbridge_calls>
```

</td><td>

```json
"tool_calls": [{
  "type": "function",
  "function": {
    "name": "get_weather",
    "arguments": "{\"city\":\"Paris\"}"
  }
}]
```

</td></tr>
</table>

## What's inside

|                                      | Use it to                                                                     |
| ------------------------------------ | ----------------------------------------------------------------------------- |
| **[Standalone proxy](#quick-start)** | Give one backend tool calling and translate between API formats               |
| **[Gateway](#gateway)**              | Share models with a team: per-key quotas, provider failover and usage history |
| **[Doctor](#doctor)**                | Check how well a local inference server handles tool calls                    |

## Quick start

You need [Node.js](https://nodejs.org) 20 or newer. With a local Ollama server running:

```sh
npm install -g @oct4p1e/toolbridge
BACKEND_MODE=ollama toolbridge-proxy start
```

`toolbridge-proxy --help` lists the other settings. Or run it from source:

```sh
git clone https://github.com/Oct4Pie/toolbridge.git
cd toolbridge
npm ci
cp .env.example .env
```

Choose a backend in `.env`:

```sh
# A local Ollama server
BACKEND_MODE=ollama

# Or OpenRouter, the default
BACKEND_LLM_API_KEY=your_api_key_here
```

For another OpenAI-compatible service, also set `BACKEND_LLM_BASE_URL`. Then start the proxy:

```sh
npm start
```

Ask for a tool call, using a model your backend has:

```sh
curl http://localhost:3100/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "qwen3",
    "messages": [{"role": "user", "content": "What is the weather in Paris?"}],
    "tools": [{"type": "function", "function": {
      "name": "get_weather",
      "parameters": {
        "type": "object",
        "properties": {"city": {"type": "string"}},
        "required": ["city"]
      }
    }}]
  }'
```

If your model already supports tools, set `TOOLBRIDGE_PASS_TOOLS=true` to send them natively. To find out, run `node dist/src/cli.js doctor recommend --url http://127.0.0.1:11434 --model your-model`.

> [!IMPORTANT]
> Only this computer can connect by default. To let other devices in, set `TOOLBRIDGE_API_KEYS` and `PROXY_HOST=0.0.0.0`. ToolBridge doesn't start on a network without client keys, because anyone who could reach it would be able to use your backend API key.

## Connect a client

| Client API                       | Endpoint                     | Point the client at        |
| -------------------------------- | ---------------------------- | -------------------------- |
| OpenAI Chat Completions          | `/v1/chat/completions`       | `http://localhost:3100/v1` |
| OpenAI Responses (Codex)         | `/v1/responses`              | `http://localhost:3100/v1` |
| Anthropic Messages (Claude Code) | `/v1/messages`               | `http://localhost:3100`    |
| Ollama                           | `/api/chat`, `/api/generate` | `http://localhost:3100`    |

Each works with an OpenAI-compatible or an Ollama backend. The [proxy guide](docs/LEGACY.md) has the settings for Claude Code and Codex, Docker, authentication and private certificates.

## Gateway

The gateway gives each team its own keys, quotas and usage history, and moves to a backup provider when one fails.

![A translated weather call, backup provider response, and tenant usage](docs/media/gateway-demo.gif)

Run the demo from the checkout with Node.js 24, Docker Compose and curl. It uses mock providers, so no API key is needed:

```sh
./scripts/demo.sh
```

At 1,800 offered requests/s with local mock providers, all 18,001 requests returned a valid tool call, and gateway overhead was 22.39 ms p95. [Results](docs/RESULTS.md) · [Design](docs/DESIGN.md) · [Operations](docs/OPERATIONS.md)

## Doctor

`toolbridge-proxy doctor` sends tool-call probes to a local inference server and checks the returned names, arguments and stream endings. Recorded runs for Ollama, llama.cpp and vLLM Metal are in the compatibility matrix.

<details>
<summary>See the matrix</summary>

![Compatibility matrix by server, release, model, and API](docs/media/matrix.png)

</details>

[Doctor quick start](docs/doctor/README.md) · [Measurements](docs/doctor/RESULTS.md)

## Documentation

| Topic            | Guides                                                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Standalone proxy | [Setup and settings](docs/LEGACY.md) · [Results by model](docs/MODELS.md) · [VPS deployment](deploy/README.md) · [EKS reference](infra/README.md)                |
| Gateway          | [Design](docs/DESIGN.md) · [Operations](docs/OPERATIONS.md) · [Results](docs/RESULTS.md) · [AWS reference](infra/gateway/README.md) · [Roadmap](docs/ROADMAP.md) |
| Doctor           | [Quick start](docs/doctor/README.md) · [Design](docs/doctor/DESIGN.md) · [Results](docs/doctor/RESULTS.md) · [Roadmap](docs/doctor/ROADMAP.md)                   |

## Contributing

Issues and pull requests are welcome. With Node.js 24 and Docker Compose, run the checks CI uses:

```sh
./scripts/test.sh
npm run lint
```

I used AI coding tools. HTTP tests check quota enforcement and provider failover.

## License

[MIT](LICENSE)
