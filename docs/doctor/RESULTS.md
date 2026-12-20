# Reference measurements

December 5, 2026 · Apple M5 Max, 18 CPU cores, 128 GiB unified memory,
Darwin 27.0.0 arm64 · Metal, 4,096-token context, one request at a time,
temperature 0, 384 output tokens · Qwen2.5 Instruct Q4_K_M, identical GGUFs
across releases, stable template hashes within each server.
[Raw reports](../../data/doctor/)

| Qwen2.5 Instruct | Ollama 0.32.1 / 0.32.5 | llama.cpp b11600 / b11669 | Ollama 0.40.21 | llama.cpp b12977 |
| --- | ---: | ---: | ---: | ---: |
| 0.5B | 24/34 | 24/34 | 26/34 | 24/34 |
| 1.5B | 30/34 | 30/34 | 32/34 | 30/34 |
| 3B | 26/34 | 24/34 | 28/34 | 24/34 |

Initial releases, 12 runs and 408 checks. Latency is nearest-rank per check,
including any prompt-mode control and excluding setup and downloads.

| Server | Passed | Server/parser bug | Inconclusive | Median check | 95th-percentile check |
| --- | ---: | ---: | ---: | ---: | ---: |
| Ollama | 160/204 | 32 | 12 | 256 ms | 817 ms |
| llama.cpp | 156/204 | 24 | 24 | 165 ms | 1,469 ms |

- Both initial release pairs returned identical verdicts. The 1.5B model failed only Responses namespace and freeform tools. The 0.5B model missed the result code on every API and transport. The 3B model missed nested arguments on Chat and Messages, and passed that check on Responses only with Ollama.
- The six follow-up runs added 204 checks. Ollama recovered both namespace checks per model. Freeform still failed. All 102 verdicts on b12977 matched b11669.
- vLLM Metal 0.34.0+cpu passed 8/34, with 20 server/parser bugs and six inconclusive checks. This separate run used the same Mac with active Metal kernels, the Hermes parser, and a pinned MLX 4-bit Qwen2.5 Instruct 0.5B checkpoint. Its quantization and weight digest differ from the GGUF runs.

## Reproduce the runs

```sh
bash scripts/doctor-assets.sh
npm run doctor:matrix

export DOCTOR_OLLAMA_VERSIONS=v0.40.21 DOCTOR_LLAMA_VERSIONS=b12977
bash scripts/doctor-assets.sh
npm run doctor:matrix

brew tap vllm-project/vllm-metal https://github.com/vllm-project/vllm-metal
brew install vllm-project/vllm-metal/vllm-metal
bash scripts/doctor-assets.sh vllm
npm run doctor:matrix -- --vllm
```

The runner saves reports in `.doctor/results/` and records the installed vLLM
version. These are single runs of synthetic probes. Repeat for settings or
templates you plan to use.

## Reproduce the namespace failure

With the 1.5B GGUF, a flat Responses function returned HTTP 200 and
`function_call` with `{"city":"Oslo"}` on Ollama 0.32.5 and llama.cpp b11669.
Wrapping it in a namespace yielded HTTP 500 (`Unsupported tool type`) on
Ollama and HTTP 200 with explanatory text and zero calls on llama.cpp.
The prompt-mode control returned the expected call on both.

Set `SERVER_URL` and `MODEL` for either pinned server and run the same request
with and without the namespace.

```sh
jq -n --arg model "$MODEL" '{
  model: $model,
  input: [{role:"user", content:"Call get_weather in the mcp__weather namespace with city Oslo."}],
  tools: [{type:"namespace", name:"mcp__weather", description:"Weather tools", tools: [{
    type:"function", name:"get_weather", description:"Look up the weather for one city.",
    parameters:{type:"object",properties:{city:{type:"string"}},required:["city"],additionalProperties:false}
  }]}],
  temperature:0, stream:false, store:false, tool_choice:"auto",
  parallel_tool_calls:true, max_output_tokens:384
}' > namespace.json

curl -sS -w '\nHTTP %{http_code}\n' "$SERVER_URL/v1/responses" \
  -H 'content-type: application/json' --data-binary @namespace.json

jq '.tools = .tools[0].tools' namespace.json |
  curl -sS -w '\nHTTP %{http_code}\n' "$SERVER_URL/v1/responses" \
    -H 'content-type: application/json' --data-binary @-
```
