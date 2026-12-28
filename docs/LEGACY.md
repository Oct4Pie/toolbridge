# Standalone proxy

Use Node.js 20 or newer. Clone the [repository](https://github.com/Oct4Pie/toolbridge) and run:

```sh
npm ci
cp .env.example .env
npm start
```

Set `BACKEND_LLM_API_KEY` for an OpenAI-compatible backend or configure an Ollama URL and
`OLLAMA_API_KEY` if it requires one. In `config.json`, choose the client protocol with
`server.servingMode` and the upstream with `backends.defaultMode`. The upstream's URL is in
`backends.defaultBaseUrls`, unless `BACKEND_LLM_BASE_URL` is set. Clients use
`http://localhost:3100/v1` for OpenAI or `http://localhost:3100` for Ollama. The
`x-backend-format` header selects the upstream protocol for a request.

Without `OLLAMA_API_KEY`, a client's own `Authorization` header is forwarded to Ollama.
Keys checked against `TOOLBRIDGE_API_KEYS` are never forwarded.

Each key goes to its own server only: `BACKEND_LLM_API_KEY` to the `openai` URL in
`backends.defaultBaseUrls` and `OLLAMA_API_KEY` to the `ollama` one. `BACKEND_LLM_BASE_URL`
replaces both URLs with one server, which gets the key of `backends.defaultMode` in either
format.

With an Ollama backend, `/api/generate` requests go to Ollama's own `/api/generate`, so `raw`,
`suffix`, `template` and `context` work. Requests with tools or messages are sent as a chat. An
OpenAI-compatible backend only takes chats: there, those four options are an error, and an empty
prompt, which loads a model in Ollama, does nothing.

For an OpenAI-compatible gateway whose routes are not `/v1/chat/completions` and `/v1/models`
under its base URL, set `backends.defaultChatPath` and `backends.modelsPath` in `config.json`.
A path is appended to the base URL, and a full `https://` URL is used as is. Unset, they keep
the `/v1` routes.

A model can have settings of its own in `config.json`, under the name that clients use for it:

```json
{
  "models": {
    "gpt-oss:20b": { "passTools": true },
    "lfm3": { "toolFormat": "json" },
    "claude-haiku-4-5": { "model": "qwen3:8b" }
  }
}
```

`passTools` and `toolFormat` replace the settings for all models, but not the `X-ToolBridge-Pass-Tools`
and `X-ToolBridge-Tool-Format` headers.
`model` is the name to send to the backend, for clients that ask for a model it doesn't have. The
model lists have these names too. Requests that are passed on as they are, such as embeddings, keep
the name they came with.

```sh
docker build -t toolbridge .
docker run -p 127.0.0.1:3100:3100 --env-file .env toolbridge
```

ToolBridge listens on `127.0.0.1`, so only this computer can connect. To let other devices in, set
`TOOLBRIDGE_API_KEYS` and one of these, the first of which wins:

- `toolbridge-proxy start --host 0.0.0.0`
- `PROXY_HOST=0.0.0.0`
- `"defaultHost": "0.0.0.0"` under `server` in `config.json`

`0.0.0.0` is every network interface; the address of one interface works too. In Docker, ToolBridge
listens on the container's interfaces and `-p` decides who can connect, so leave `PROXY_HOST` unset.

`TOOLBRIDGE_API_KEYS` holds comma-separated client keys. Without any, ToolBridge doesn't start on an
address that other devices can reach, in Docker too, unless you set
`TOOLBRIDGE_ALLOW_UNAUTHENTICATED=true`. Reserve that setting for local use or an authenticating
front proxy. Anyone who can call an open proxy can spend its upstream key. Client auth disables
`Bearer ollama` routing and blocks Ollama model management unless
`TOOLBRIDGE_OLLAMA_MANAGEMENT=true`. Keep debug logging off when prompts are sensitive.

Your browser counts as this computer. ToolBridge refuses ordinary cross-site requests from web pages,
but without client keys it doesn't stop DNS rebinding, where a malicious site points its own domain at
your computer. Recent versions of Chrome ask before a site connects to your computer, but not every
browser does. Deny that for sites you don't trust, or set `TOOLBRIDGE_API_KEYS`, which stops it in any
browser.

Each chat request gets a line in the log: its path, status, duration and model, and how many tools and
tool calls there were, but none of the text. A warning follows when a reply looks like a tool call
that ToolBridge couldn't read.

ToolBridge can ask the model once more in that case, and send the new call to the client instead. Set
`tools.askAgain` to `true` in `config.json`, or `TOOLBRIDGE_ASK_AGAIN=true`. It then also asks again when
`tool_choice` requires a call and the reply has none. It's off by default, since the second request
takes time and tokens of its own. The client gets the token usage of the first reply.

The release downloads trust the CAs that your system trusts, such as your company's own. With npm
or `npm start`, set `NODE_OPTIONS=--use-system-ca` in the environment for that. It needs Node.js 22.15,
23.9 or newer.

For any other self-signed or private-CA certificate, set `NODE_EXTRA_CA_CERTS` to that
certificate or CA file in PEM format in the environment that starts ToolBridge:
`NODE_EXTRA_CA_CERTS=/path/to/ca.pem npm start`. Node reads it when it starts, before ToolBridge loads
`.env`, so there it only works for Docker's `--env-file`. Node then trusts the file on top of the usual
CAs and still verifies every backend. Avoid `NODE_TLS_REJECT_UNAUTHORIZED=0`, which turns verification
off for all of them.

Clients send an attached image again on every turn, so one image a model can't read fails every
later message too. Set `media.policy` to `"strip"` in `config.json`, or `TOOLBRIDGE_MEDIA_POLICY=strip`,
to retry a refused request with the attachment replaced by a short text note. ToolBridge remembers
the refusal per model and kind of attachment until it restarts. It also adds the note for audio, video and
files that an Ollama backend can't take. The default, `"pass"`, sends attachments unchanged and
returns the backend's error.

Images in tool results are sent as well, in the user message after the result. If the model can't
read them, they become a note with either policy. Ollama takes the data of an image, not a link: a
link is an error, or a note with `"strip"`.

The default prompts for XML tool calls, and also reads the formats that models were trained on: those of
Qwen, Hermes, Llama, DeepSeek, GLM, Kimi, MiniMax and Mistral, and JSON. In a code span or block, such
a call is an example and stays text, unless it is the whole reply. Enable native tools with `tools.passTools`,
`TOOLBRIDGE_PASS_TOOLS`, or the `X-ToolBridge-Pass-Tools` request header. In XML mode the
default reminder threshold is 10 messages or roughly 3,000 tokens.

To ask for JSON calls instead of XML, set `tools.toolFormat` to `"json"`, `TOOLBRIDGE_TOOL_FORMAT=json`,
or the `X-ToolBridge-Tool-Format` request header. Small models can do better with it. Some servers,
such as Ollama, may take JSON calls out of the reply, so try both with your model.

The prompt tells models to make calls that don't need each other's results in one reply. With
`parallel_tool_calls: false`, it asks for one call at a time.

A model can go on after a call and make up the tool's result. A streamed reply ends there, without
the token usage, and the backend request is cancelled.

ToolBridge waits up to 10 minutes for the backend to start its reply, or to finish one that isn't
streamed. Change this in milliseconds with `performance.streamConnectionTimeout` and
`performance.connectionTimeout` in `config.json`. A request that timed out isn't sent again, since the
backend may still be working on it. When the client leaves, the backend request is cancelled.
A tool call is sent once it is complete. While the model writes a long one, a streamed reply gets a
keep-alive every 10 seconds.

Anthropic clients can use `POST /v1/messages` and `/v1/messages/count_tokens` (a rough
estimate). Requests become chat completions, so XML tool calls work there too. The model's thinking
is returned to clients that ask for its text. Claude Code asks for it with
`"showThinkingSummaries": true` in its settings. To use Claude Code:

```sh
export ANTHROPIC_BASE_URL=http://localhost:3100
export ANTHROPIC_AUTH_TOKEN=<a TOOLBRIDGE_API_KEYS key, or anything without one>
export ANTHROPIC_MODEL=qwen3 ANTHROPIC_DEFAULT_HAIKU_MODEL=qwen3
```

Set `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and `CLAUDE_CODE_MAX_OUTPUT_TOKENS` when the model's
context is smaller than Claude's. `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` trims beta
fields the proxy ignores anyway.

`POST /v1/responses` takes OpenAI Responses API requests and runs them through the same chat path,
so XML tools and Ollama backends work there too. It is stateless: send the full input each time, as
Codex does. `previous_response_id` and `conversation` return 400. Custom tools such as Codex's
`apply_patch` reach the model as a function with one `input` string. Hosted tools like `web_search`
are dropped. To use it from Codex, add this to `~/.codex/config.toml`:

```toml
model = "qwen3"
model_provider = "toolbridge"

[model_providers.toolbridge]
name = "ToolBridge"
base_url = "http://localhost:3100/v1"
wire_api = "responses"
```

[Copilot and Ollama demo](https://github.com/user-attachments/assets/1992fe23-4b41-472e-a443-836abc2f1cd9) ·
[VPS deployment](../deploy/README.md) · [EKS reference](../infra/README.md)
