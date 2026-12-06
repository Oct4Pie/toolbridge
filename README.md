# ToolBridge

A versatile proxy server that enables tool/function calling capabilities across LLM providers and bridges the gap between different LLM API formats.

## ToolBridge Gateway

The opt-in gateway gives a team separate API keys and model access, shared Redis quotas, usage
history, ordered provider failover, an optional response cache, and request telemetry. It runs
OpenAI and Ollama chat through ToolBridge's existing tool-call translation.

### Run the demo

With Docker running, start the gateway, both mock providers, the databases, and the telemetry
stack with one command. The demo uses loopback ports and local credentials.

```bash
docker compose -f deploy/gateway.compose.yml up --build -d --wait
```

Create a tenant and capture its new key in your shell. The admin CLI prints a plaintext key once
when it issues the key. Postgres stores its hash.

```bash
tb_admin() {
  docker compose -f deploy/gateway.compose.yml exec -T gateway node dist/src/gateway/admin.js "$@"
}
TENANT=$(tb_admin create-tenant "demo-$(date +%s)" | node -pe 'JSON.parse(fs.readFileSync(0)).id')
ISSUED=$(tb_admin issue-key "$TENANT" demo 120 100000)
KEY=$(node -pe 'JSON.parse(fs.readFileSync(0)).secret' <<< "$ISSUED")
KEY_ID=$(node -pe 'JSON.parse(fs.readFileSync(0)).id' <<< "$ISSUED")
```

Ask the mock for a tool call. Expect a structured `weather` call with `city: Paris` in
`choices[0].message.tool_calls`. The provider emits XML for the gateway to translate.

```bash
curl -fsS http://127.0.0.1:53100/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"demo","messages":[{"role":"user","content":"What is the weather in Paris?"}],"tools":[{"type":"function","function":{"name":"weather","description":"Look up weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]}'

curl -fsS http://127.0.0.1:53100/v1/usage -H "Authorization: Bearer $KEY"
```

Usage lands just after the response. Use `?from=YYYY-MM-DD&to=YYYY-MM-DD` for up to 31 inclusive
UTC days. Each key can read its tenant's rollups. The demo's usage history lasts until DynamoDB
Local restarts.

Stop the primary mock and call chat again to see the backup. Restart the primary and wait
two seconds for the breaker probe. Use a plain message like `hello` to see the provider name
in the generated text.

```bash
docker compose -f deploy/gateway.compose.yml stop primary
curl -fsS http://127.0.0.1:53100/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"demo","messages":[{"role":"user","content":"hello"}]}'
docker compose -f deploy/gateway.compose.yml start primary
```

Open [Grafana](http://127.0.0.1:53000/d/toolbridge-gateway/toolbridge-gateway),
[Jaeger](http://127.0.0.1:56686), or [Prometheus](http://127.0.0.1:59090).
Revoke the demo key and stop the stack when you're done.

```bash
tb_admin revoke-key "$KEY_ID"
unset KEY ISSUED
docker compose -f deploy/gateway.compose.yml down
```

### Configure and verify

Gateway mode is selected by `TOOLBRIDGE_GATEWAY=true`. It serves `POST /v1/chat/completions`,
`POST /api/chat`, `GET /v1/models`, and `GET /v1/usage`. Both `Authorization: Bearer` and
`x-api-key` are accepted. Run without that setting for the original single-user proxy and
its existing routes.

Set `GATEWAY_DATABASE_URL`, `GATEWAY_REDIS_URL`, and `GATEWAY_ROUTES_JSON`. Use
`GATEWAY_DYNAMODB_ENDPOINT` for the local emulator. For AWS, configure `AWS_REGION` and
`GATEWAY_USAGE_TABLE` and give the runtime IAM access to the table. Point provider credentials at
environment variable names with `apiKeyEnv`. The JSON URL is the full chat endpoint.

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

A provider ID on its own uses the public model alias as its upstream model ID. Optional settings
are documented in [DESIGN.md](docs/DESIGN.md). Enable caching by setting a positive
`GATEWAY_CACHE_TTL_SECONDS`. Use `node dist/src/gateway/admin.js migrate` to initialize Postgres.
When a local DynamoDB endpoint is set, the same command creates the usage table and enables TTL.

Run the full local test suite with Node, npm, and Docker Compose available. The script starts
and removes its own test services.

```bash
./scripts/test.sh
```

The gateway upgrade was built with AI coding agents. We verified it with the existing Mocha suites,
HTTP integration tests against Docker Postgres, Redis and DynamoDB Local, fault-injection mock
providers, an end-to-end Docker demo, k6 load tests, and offline Terraform checks.

- [Design and operating behavior](docs/DESIGN.md)
- [Owner's code review guide and interview questions](docs/REVIEW_GUIDE.md)
- [Local benchmark and verification results](docs/RESULTS.md)
- [Follow-up verification and deployment commands](docs/NEXT_STEPS.md)

## Original ToolBridge proxy

## Table of Contents

- [Introduction](#introduction)
- [Quick Start Guide](#quick-start-guide)
- [Usage Examples](#usage-examples)
- [Free Models for Testing](#free-models-for-testing)
- [Configuration](#configuration)
- [Advanced Options](#advanced-options)
- [Integration Examples](#integration-examples)
- [Use Cases](#use-cases)
- [License](#license)

## Introduction

### Overview

ToolBridge acts as a bridge between different LLM APIs (primarily OpenAI and Ollama), enabling seamless communication regardless of the underlying formats. Its most powerful feature is enabling tool/function calling capabilities for models that don't natively support it, making advanced AI agent capabilities accessible with any LLM provider.

### Key Features

- **Universal Tool/Function Calling**: Enable tool calling for any LLM, even those without native support
- **Bidirectional Format Translation**: Seamlessly convert between OpenAI and Ollama API formats
- **Flexible Backend Selection**: Choose your target backend (OpenAI-compatible or Ollama)
- **Robust XML Parsing**: Handles malformed XML, streaming fragments, and edge cases
- **Streaming Support**: Works with both streaming and non-streaming responses
- **API Key Management**: Handle authentication for the configured backend
- **Tool Instruction Reinjection**: Automatically reinsert tool definitions for long conversations

## Quick Start Guide

### Prerequisites

- Node.js 20+
- npm or yarn
- An API key for your endpoint API(s) or access to OpenAI API compatible LLM APIs
- Optional: Ollama installation for local hosting

### Installation

1. Clone the repository:

   ```bash
   git clone https://github.com/oct4pie/toolbridge.git
   cd toolbridge
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Configure environment:

   ```bash
   cp .env.example .env
   ```

4. Configure application settings:

   **Edit `config.json`** for general settings:
   ```json
    {
      "server": {
        "defaultHost": "0.0.0.0",
        "defaultPort": 3100,
        "servingMode": "openai",         // "openai" or "ollama" (Client API format)
        "defaultDebugMode": false
      },
      "backends": {
        "defaultMode": "openai",         // "openai" or "ollama" (Target Provider)
        "defaultBaseUrls": {
          "openai": "https://api.openai.com/v1",
          "ollama": "http://localhost:11434"
        },
        "ollama": {
          "defaultContextLength": 32768,
          "defaultUrl": "http://localhost:11434"
        }
      },
      "tools": {
        "passTools": false,              // true: send native tools instead of XML instructions
        "enableReinjection": true,       // Repeat the tool list in long conversations
        "reinjectionMessageCount": 10,
        "reinjectionTokenCount": 3000,
        "reinjectionType": "system"
      },
      "performance": {
        "maxBufferSize": 1048576,        // 1MB
        "connectionTimeout": 120000
      }
    }
   ```

   **Edit `.env`** for secrets:
   ```properties
   BACKEND_LLM_API_KEY=your_api_key_here
   ```

5. Start the proxy:
   ```bash
   npm start
   ```

### Docker

```bash
docker build -t toolbridge .
docker run -p 127.0.0.1:3100:3100 --env-file .env toolbridge
```

The image runs with `NODE_ENV=production`, so set `TOOLBRIDGE_API_KEYS` in `.env`, or
`TOOLBRIDGE_ALLOW_UNAUTHENTICATED=true` for local-only use (see
[Securing a Shared Deployment](#securing-a-shared-deployment)). For a VPS behind Traefik, see
[`deploy/`](deploy/README.md).

## Usage Examples

### Demo: GitHub Copilot with Ollama

1. Configure GitHub Copilot to use Ollama as the endpoint
2. Then set up the proxy to communicate with your endpoint of choice
3. GitHub Copilot will now be able to use your model choice model with tools enabled



https://github.com/user-attachments/assets/1992fe23-4b41-472e-a443-836abc2f1cd9



### Using OpenAI Client with Ollama Backend

```javascript
const openai = new OpenAI({
  baseURL: "http://localhost:3100/v1", // Point to the proxy
});

const response = await openai.chat.completions.create({
  model: "llama3", // Ollama model name
  messages: [{ role: "user", content: "Hello, world!" }],
  tools: [
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "Get the current weather",
        parameters: {
          type: "object",
          properties: {
            location: { type: "string" },
          },
          required: ["location"],
        },
      },
    },
  ],
});
```

### Using Ollama Client with OpenAI Backend

```javascript
const response = await fetch("http://localhost:3100/api/chat", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    model: "gpt-4",
    prompt: "What's the weather like?",
    stream: false,
  }),
});
```


## Free Models for Testing

Several platforms provide free access to powerful open-source language models that work great with ToolBridge:

### Available Platforms

- **[Chutes.ai](https://chutes.ai)**: Numerous deployed open-source AI models, many free for experimental usage
- **[OpenRouter](https://openrouter.ai)**: Access to many free-tier models with a unified API
- **[Targon.com](https://targon.com)**: High-performance inference for multiple models, with free models

#### Notable Free Models

- **DeepSeek V3 & R1**: 685B-parameter MoE model and 671B-parameter flagship model
- **Qwen 2.5-3**: MoE model developed by Qwen, excellent reasoning
- **Llama-4-Maverick/Scout**: Meta's latest models, including the 400B MoE model with 17B active parameters
- **Google Gemini-2.5-Pro**: Advanced model with large context support
- **Mistral Small 3.1 (24B)**: Tuned for instruction-following tasks

These platforms make it easy to experiment with cutting-edge open-source models without investing in costly hardware or API credits.

## Configuration

ToolBridge uses a dual-configuration approach for security and clarity:
1. **`config.json`**: Primary configuration (server modes, ports, timeouts, URLs).
2. **`.env`**: Secrets only (API keys).

### 1. `config.json` (Main Settings)

Configure your server behavior, backend modes, and performance settings here.

```json
{
  "server": {
    "defaultHost": "0.0.0.0",
    "defaultPort": 3100,
    "servingMode": "openai",         // "openai" or "ollama" (Client API format)
    "defaultDebugMode": false
  },
  "backends": {
    "defaultMode": "openai",         // "openai" or "ollama" (Target Provider)
    "defaultBaseUrls": {
      "openai": "https://api.openai.com/v1",
      "ollama": "http://localhost:11434"
    },
    "ollama": {
      "defaultContextLength": 32768,
      "defaultUrl": "http://localhost:11434"
    }
  },
  "tools": {
    "passTools": false,              // true: send native tools instead of XML instructions
    "enableReinjection": true,       // Repeat the tool list in long conversations
    "reinjectionMessageCount": 10,
    "reinjectionTokenCount": 3000,
    "reinjectionType": "system"
  },
  "performance": {
    "maxBufferSize": 1048576,        // 1MB
    "connectionTimeout": 120000
  }
}
```

### 2. `.env` (Secrets & Overrides)

Use this file for API keys and local test overrides.

```properties
# === Secrets ===
# API Key for OpenAI or compatible provider
BACKEND_LLM_API_KEY=sk-your-api-key-here
# Optional: Ollama key if authenticating
OLLAMA_API_KEY=

# === Client authentication (recommended for any non-localhost deployment) ===
# Comma-separated keys clients must send as "Authorization: Bearer <key>" or "x-api-key"
TOOLBRIDGE_API_KEYS=

# === Overrides ===
# Overrides server.defaultDebugMode (debug logs contain full prompts and responses)
DEBUG_MODE=false
# Overrides tools.passTools
TOOLBRIDGE_PASS_TOOLS=false

# === Test Config ===
RUN_REAL_BACKEND_TESTS=false
```

### Securing a Shared Deployment

ToolBridge sends its own `BACKEND_LLM_API_KEY` with every backend request, so anyone who can
reach the port can spend that key. Set client keys for anything not bound to `127.0.0.1`:

```bash
TOOLBRIDGE_API_KEYS=$(openssl rand -hex 32)
```

Clients use that value as their API key (`Authorization: Bearer <key>` or `x-api-key`). The
client key is never forwarded to the backend. `/healthz` and `/readyz` stay open for health
checks.

With `NODE_ENV=production` the server won't start on a non-loopback address without keys.
Set `TOOLBRIDGE_ALLOW_UNAUTHENTICATED=true` to override, e.g. when a gateway in front already
authenticates clients. Per-request `Authorization: Bearer ollama` routing is unavailable while
client auth is on.

Under `/v1`, only chat completions, models, embeddings, completions and moderations are
served. With an Ollama backend, model management routes (`/api/pull`, `/api/delete`, ...) are
off while client auth is on; set `TOOLBRIDGE_OLLAMA_MANAGEMENT=true` to enable them.

### Backend Modes

- **OpenAI Mode** (`backends.defaultMode = "openai"`): Proxies to OpenAI-compatible APIs (OpenAI, Groq, OpenRouter).
- **Ollama Mode** (`backends.defaultMode = "ollama"`): Proxies to a local or remote Ollama instance.


## Advanced Options

### Backend Selection Header

You can override the default backend _per request_ by sending the `x-backend-format` header:

- `x-backend-format: openai` - Force OpenAI format for backend communication
- `x-backend-format: ollama` - Force Ollama format for backend communication

### Native Tools vs XML

By default (`tools.passTools: false`) ToolBridge removes `tools`/`tool_choice` from the backend
request and describes the tools in the system prompt as XML instructions. Set `passTools` to
`true` to send the tools natively instead, for models with working function calling. Tool calls
come back in the client's format either way.

`TOOLBRIDGE_PASS_TOOLS=true|false` overrides `config.json`, and clients can choose per request:

```bash
curl https://toolbridge.example.com/v1/chat/completions \
  -H "Authorization: Bearer $TOOLBRIDGE_KEY" \
  -H "X-ToolBridge-Pass-Tools: true" \
  -H "Content-Type: application/json" \
  -d '{"model": "openai/gpt-4o-mini", "messages": [...], "tools": [...]}'
```

### Tool Instruction Reinjection

In XML mode, once a conversation has `reinjectionMessageCount` messages or roughly
`reinjectionTokenCount` tokens after the system prompt, ToolBridge adds a short reminder of the
tool list and call format just before the latest message. `reinjectionType` sets its role
(`system` or `user`).

```json
"tools": {
  "enableReinjection": true,
  "reinjectionTokenCount": 3000,
  "reinjectionMessageCount": 10,
  "reinjectionType": "system"
}
```

### Performance Settings

```json
"performance": {
  "maxBufferSize": 1048576,
  "connectionTimeout": 120000
}
```

## Integration Examples

### OpenWebUI + ToolBridge

[OpenWebUI](https://openwebui.com) is a web interface for LLM endpoints. By connecting it to ToolBridge:

1. Set ToolBridge as the API endpoint in OpenWebUI
2. Gain full tool/function calling support for any model
3. Benefit from bidirectional format translation

### LiteLLM + ToolBridge

Create a powerful proxy chain with [LiteLLM](https://litellm.ai) and ToolBridge:

```
Client → LiteLLM Proxy → ToolBridge → Various LLM Providers
```

This setup enables provider routing, load balancing, and universal tool calling capabilities.

## Use Cases

### Enable Agent Mode with Custom Models

- Connect to Ollama/OpenAI Compatible API or any other provider (liteLLM/openrouter)
- Enable agent functionality with any model
- Use your preferred local or cloud-hosted models with full tool capabilities

### Add Function Calling to Open Source Models

- Transform XML outputs from open source models into structured function calls
- Make models like Llama, Mistral, or Gemma compatible with tools-based applications
- Eliminate the need to fine-tune models specifically for function calling

### LangChain/LlamaIndex Agent Development

- Use the same code to test agents across different model providers
- Develop with cheaper/faster models locally, then deploy with high-performance models

### API Gateway

- Centralize authentication and API key management
- Implement consistent logging and monitoring
- Standardize the format of interactions with various LLM services

### Featured Tools & Frameworks

- **Development Tools**: GitHub Copilot, VS Code AI Extensions, JetBrains AI Assistant
- **AI Frameworks**: LangChain, LlamaIndex, CrewAI, Auto-GPT
- **Web Interfaces**: OpenWebUI, LiteLLM, etc.


## License

ToolBridge is released under the MIT [License](./LICENSE). See the LICENSE file for more details.