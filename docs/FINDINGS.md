# Responses namespace tools fail on the two tested servers

The native Responses request below used Qwen2.5 Instruct 1.5B Q4_K_M with the same weight file on both servers. Changing only the tool envelope from a flat function to a namespace changed the result.

| Server | Flat function | Namespaced function |
| --- | --- | --- |
| Ollama 0.32.5 | HTTP 200, `function_call` with `{"city":"Oslo"}` | HTTP 500, `Unsupported tool type` |
| llama.cpp b11669 | HTTP 200, `function_call` with `{"city":"Oslo"}` | HTTP 200, explanatory text and zero structured calls |

The prompt-mode control returned the expected city and tool name on both servers. Together with the flat native request, that makes the namespace envelope the useful variable to isolate when debugging this configuration. The pinned version pairs showed the same per-check verdicts across all three GGUFs, including the namespace failures. [llama.cpp namespace report](https://github.com/ggml-org/llama.cpp/issues/24295)

Ollama 0.40.21 later passed both namespace checks on all three GGUFs with the same template hashes. llama.cpp b12977 retained the b11669 verdicts. Use 0.32.5 for the Ollama reproduction below. [Follow-up results](RESULTS.md#follow-up-releases)

## Minimal request

Point `SERVER_URL` and `MODEL` at the server running the 1.5B checkpoint. Run both commands with the same model and server. The second replaces the namespace envelope with its inner function.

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

Run Doctor against the same model to exercise the streaming case and save the full report. [Reference run details](RESULTS.md)
