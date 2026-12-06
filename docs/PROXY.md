# ToolBridge proxy

ToolBridge translates requests, replies, and streaming chunks between
OpenAI-compatible APIs and Ollama. In XML mode it gives the model tool
instructions and parses the resulting calls, including calls split across
stream chunks.

## Start the proxy

Use Node.js 20 or later and an OpenAI-compatible endpoint or Ollama instance.

```sh
git clone https://github.com/oct4pie/toolbridge.git
cd toolbridge
npm ci
cp .env.example .env
npm start
```

Before starting, set your endpoint in `config.json` and any backend key in
`.env` (`BACKEND_LLM_API_KEY` or `OLLAMA_API_KEY`). Set
`server.servingMode` to the client format and `backends.defaultMode` to the
provider format (both accept `openai` or `ollama`). The default port is 3100.
A client can override the backend format with `x-backend-format`.

Point OpenAI SDK clients at `http://localhost:3100/v1` and Ollama clients at
`http://localhost:3100`. Use the backend's model ID. The same URLs work as
endpoints for clients such as OpenWebUI and LiteLLM.

Copilot using ToolBridge as its Ollama endpoint:

https://github.com/user-attachments/assets/1992fe23-4b41-472e-a443-836abc2f1cd9

## Tool handling

XML mode removes `tools` and `tool_choice` from the backend request.
For models with native tool support, set `tools.passTools`,
`TOOLBRIDGE_PASS_TOOLS=true`, or send `X-ToolBridge-Pass-Tools: true` on a
request. Both modes return calls in the client format.

With reinjection enabled, XML mode reminds the model of its tools after
10 messages or about 3,000 tokens by default. The reminder goes before
the latest message, with the role set by `tools.reinjectionType`.
See [config.json](../config.json) for thresholds, Ollama context size,
buffer size, and connection timeout. Debug logs include prompts and replies.

## Shared access

Set comma-separated `TOOLBRIDGE_API_KEYS` on a shared listener. Clients send
one as a bearer token or `x-api-key`. The proxy keeps client keys separate
from the backend key. `/healthz` and `/readyz` stay open. Production startup on
a non-loopback address requires client keys unless
`TOOLBRIDGE_ALLOW_UNAUTHENTICATED=true` (for example, behind an authenticating
gateway). With client auth on, bearer-token Ollama routing is disabled, and
Ollama management requires `TOOLBRIDGE_OLLAMA_MANAGEMENT=true`.

The proxy serves chat completions, models, embeddings, completions, and
moderations under `/v1`.

## Deploy

```sh
docker build -t toolbridge .
docker run -p 127.0.0.1:3100:3100 --env-file .env toolbridge
```

The image runs in production mode. Set client keys or use the unauthenticated
override for a loopback-only deployment. See the
[VPS instructions](../deploy/README.md) or [EKS reference](../infra/README.md).
