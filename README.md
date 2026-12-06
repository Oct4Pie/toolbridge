# ToolBridge Doctor

ToolBridge Doctor checks whether a local LLM server returns usable tool calls before you upgrade or connect it to an agent. It probes three API formats and records compatibility by server release, model, quantization, and chat template.

Ollama users reported that a version rollback restored tool calling. llama.cpp users reported valid-looking calls arriving in the reasoning channel and namespace-wrapped tools disappearing from Responses. All three failures can look like “the model ignored my tool” to the calling application. [Ollama rollback](https://github.com/ollama/ollama/issues/17444) · [llama.cpp reasoning leak](https://github.com/ggml-org/llama.cpp/issues/22684) · [llama.cpp namespace handling](https://github.com/ggml-org/llama.cpp/issues/24295)

![The ToolBridge Doctor site showing measured results by server, version, model and API](docs/media/matrix.png)

## Run Doctor

From this checkout, use Node.js 22 or newer and a running local inference server. Build the installable tarball and invoke its CLI with `npx`.

```sh
npm ci
npm pack
npx --yes --package ./toolbridge-1.0.0.tgz -- toolbridge doctor \
  --url http://127.0.0.1:11434 --model qwen2.5:1.5b --out diagnosis.json
```

Use your server's URL and installed model ID. You can omit `--model` when `GET /v1/models` advertises one model. For llama-server, start it with `--jinja` and use its port and advertised model ID or alias. Doctor accepts an origin or a URL ending in `/v1`. Use `--json` for machine-readable stdout, `--timeout SECONDS` for slower inference, or `TOOLBRIDGE_DOCTOR_API_KEY` for an authenticated endpoint.

Each run checks JSON and SSE for Chat Completions, Responses, and Messages. It covers single calls, parallel calls, nested arrays, auto text responses, tool-result history, and the Responses namespace and freeform tool shapes. It checks stop reasons and looks for expected calls in visible text or reasoning. Tools and tool results are synthetic. Exit code **1** means a check failed, was unsupported, or was inconclusive. Exit code **2** means setup or command usage failed.

A **server/parser bug** verdict points to an interface problem or a pass in the prompt-mode control after a native failure. **Model failure** means both paths produced the same wrong output. **Inconclusive** means the requests left attribution unresolved. The control changes how the server presents tools to the model, so use the report detail to distinguish a wire violation from a prompt-mode difference.

## Browse or reproduce the matrix

```sh
npm ci
npm run build
npm run doctor:site
```

Open the loopback URL printed by the command. Docker runs a temporary Postgres instance and Wrangler runs the Worker locally. Filter by model or server and open a version for per-check history, last passing versions, and a copyable README badge. Press Ctrl-C to stop the site and database.

Re-run the pinned reference matrix on macOS arm64 with `bash scripts/doctor-assets.sh && npm run doctor:matrix`. It downloads three GGUFs and server release archives to `.doctor/` and writes reports to `.doctor/results/`. The runner records the raw weight and reported template hashes. [Design](docs/DESIGN.md) · [Measured results](docs/RESULTS.md) · [Deployment and moderation](docs/ROADMAP.md)

## What the reference matrix found

Across **12 matched runs and 408 checks**, Ollama passed **160/204** and llama.cpp passed **156/204**. Qwen2.5 1.5B passed every Chat Completions and Anthropic Messages check on all four builds, while the same setup failed the Responses namespace and freeform cases. Ollama 0.40.21 subsequently passed all six namespace checks with the same weights and templates. The site contains **19 measured runs and 646 checks**, including the latest-release runs and a vLLM Metal run. [Workload and vLLM measurement](docs/RESULTS.md) · [Reproduction](docs/FINDINGS.md)

BFCL measures model tool-use accuracy across a broad task corpus. Forge measures and improves agent workflow reliability with guardrails. Doctor is a compact server release check for wire compatibility with a fixed model and quantization. [BFCL](https://gorilla.cs.berkeley.edu/leaderboard.html) · [Forge](https://github.com/antoinezambelli/forge)

## How this was built

AI coding agents built ToolBridge Doctor on the existing ToolBridge codebase. Protocol fixtures, generated streaming cases, and a Postgres/Worker integration test exercise the code. Review focused on attribution and review-queue visibility. Real local servers supplied the measurements. Run the full offline-provider suite from a fresh checkout with `npm run verify`. It installs locked dependencies and starts and stops its own test services.

The original ToolBridge proxy is available via `npm start`. [Proxy guide](docs/PROXY.md)

[MIT license](LICENSE)
