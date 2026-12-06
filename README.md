# ToolBridge Doctor

ToolBridge Doctor checks whether a local inference server returns usable tool calls.
It records results by server release, model, quantization, and chat template.

An upgrade can break tool calling while chat still works. Ollama users restored
calls by rolling back, and llama.cpp users found calls in reasoning text or lost
them when tools were wrapped in a namespace.
[Ollama rollback](https://github.com/ollama/ollama/issues/17444) ·
[llama.cpp reasoning](https://github.com/ggml-org/llama.cpp/issues/22684) ·
[llama.cpp namespaces](https://github.com/ggml-org/llama.cpp/issues/24295)

![Compatibility matrix by server, release, model, and API](docs/media/matrix.png)

## Quick start

Use Node.js 22 or later and a running inference server with a model installed.

```sh
npm ci
npm pack
npx --yes --package ./toolbridge-1.0.0.tgz -- toolbridge doctor \
  --url http://127.0.0.1:11434 --model qwen2.5:1.5b --out diagnosis.json
```

Use your server's URL (with or without `/v1`) and model ID. You can omit
`--model` if `GET /v1/models` lists exactly one. For llama-server, start with
`--jinja` and use its advertised model ID or alias. Use `--json` for JSON on
stdout, `--timeout SECONDS` for slow inference, or `TOOLBRIDGE_DOCTOR_API_KEY`
for authentication.

Doctor checks JSON and SSE on Chat Completions, Responses, and Messages. Exit
code 1 means a check failed, was unsupported, or was inconclusive. Exit code 2
means setup or usage failed. [Probe design and verdicts](docs/DESIGN.md)

To browse the matrix locally, run `npm run build && npm run doctor:site` after
`npm ci`. Open the printed URL to filter runs, compare releases, and copy a
badge. Ctrl-C stops Wrangler and the Docker database.
[Deploy or moderate submissions](deploy/README.md#doctor-matrix)

## Results

Across 12 matched runs, Ollama passed 160/204 checks and llama.cpp passed
156/204. The 1.5B checkpoint passed all Chat Completions and Messages checks
on the four builds. Ollama 0.40.21 later recovered all six Responses namespace
checks with the same weights and templates. The matrix holds 19 runs and 646
checks, including a separate vLLM Metal run.
[Numbers and reproduction](docs/RESULTS.md)

[BFCL](https://gorilla.cs.berkeley.edu/leaderboard.html) scores model tool use
across a task corpus. [Forge](https://github.com/antoinezambelli/forge) measures
agent workflows. Doctor compares the API behavior of server releases with the
model and quantization held fixed.

## How it was built

Doctor reuses ToolBridge's SSE and XML parsing code. The measurements came
from local inference servers, and `npm run verify` runs the tests and checks
submission and approval with Docker Postgres and a local Worker.

The original [ToolBridge proxy](docs/PROXY.md) runs with `npm start`. It
translates between OpenAI and Ollama and can turn XML tool replies into calls.

[MIT license](LICENSE)
