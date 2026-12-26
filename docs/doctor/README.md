# ToolBridge Doctor

Doctor sends tool-call probes to a local inference server and checks returned names, arguments, and stream endings. Each report records the server version alongside the model, quantization, and chat template.

![Compatibility matrix by server, release, model, and API](../media/matrix.png)

## Quick start

Use Node.js 22 or later and a running inference server with a model installed.

```sh
npm ci
npm pack
npx --yes --package ./oct4pie-toolbridge-2.1.0.tgz -- toolbridge-proxy doctor \
  --url http://127.0.0.1:11434 --model qwen2.5:1.5b --out diagnosis.json
```

Use your server's URL and model ID. Start llama-server with `--jinja`. With Docker, run `npm run build && npm run doctor:site` to browse the matrix.

`toolbridge-proxy doctor recommend --url URL --model ID` compares the two `passTools` settings of the [original proxy](../LEGACY.md) for a model: native tool calls, or calls in XML that ToolBridge asks for in the prompt.

Across 12 matched runs, Ollama passed 160/204 checks and llama.cpp passed 156/204. [Measurements and reproduction](RESULTS.md)

[CLI and probe design](DESIGN.md) · [Deploy the matrix](../../deploy/README.md#doctor-matrix) · [Original proxy](../LEGACY.md) · [MIT](../../LICENSE)

I used AI coding tools. `npm run verify` checks that an approved submission appears in the matrix.
