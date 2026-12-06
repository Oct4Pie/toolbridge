# Reference measurements

Measured on December 5, 2026 local time on an Apple M5 Max with 18 reported CPU cores, 128 GiB of unified memory, and Darwin 27.0.0 arm64. Ollama 0.32.1 and 0.32.5 and llama.cpp b11600 and b11669 ran natively with Metal enabled, a 4,096-token context, one probe request at a time, temperature zero, and an output cap of 384 tokens. Each server used the same three Qwen2.5 Instruct Q4_K_M GGUF files. The weight hashes match across servers. Ollama and llama.cpp report different template hashes, which remain constant within each server's two releases.

Each cell is one run of 34 assertions. Failed semantic probes can make one extra prompt-mode request. The committed JSON reports record each assertion, attribution, control status, and elapsed time. [Reports](../data/doctor/)

| Qwen2.5 Instruct | Ollama 0.32.1 | Ollama 0.32.5 | llama.cpp b11600 | llama.cpp b11669 |
| --- | ---: | ---: | ---: | ---: |
| 0.5B | 24/34 | 24/34 | 24/34 | 24/34 |
| 1.5B | 30/34 | 30/34 | 30/34 | 30/34 |
| 3B | 26/34 | 26/34 | 24/34 | 24/34 |

| Server | Passed | Server/parser bug | Inconclusive | Median check | 95th-percentile check |
| --- | ---: | ---: | ---: | ---: | ---: |
| Ollama | 160/204 | 32 | 12 | 256 ms | 817 ms |
| llama.cpp | 156/204 | 24 | 24 | 165 ms | 1,469 ms |

Times use nearest-rank percentiles over all 204 check durations for each server. They include requests and any control, so a check can involve more than one generation. They exclude server setup and weight downloads and reflect this probe order and feature mix.

- No check moved from pass to fail across either pinned release pair. The release-specific Ollama rollback report remains a reason to test the exact client, template, and model that you run.
- The 1.5B quant passed every regular function case on both servers. Responses namespace and custom tools account for its four failures in each run.
- The 0.5B quant missed the exact synthetic result code on all three APIs and both transports. The controls left the cause unresolved.
- The 3B quant missed the nested argument case on Chat Completions and Messages in both servers. It passed that case in Ollama's Responses API and missed it in llama.cpp's. The 1.5B quant passed the same nested case, so size alone is a poor guide to this integration.

Reproduce the workload with `bash scripts/doctor-assets.sh && npm run doctor:matrix`. The matrix uses a small, synthetic interoperability suite. Extrapolation to different agents, temperatures, quantizations, thinking modes, or templates requires another run.

## Follow-up releases

The local nightly runner discovered Ollama 0.40.21 and llama.cpp b12977. It re-ran the same three model files on the same Mac with the Metal settings above. The 6 additional runs contain 204 checks. Each model retained its previous server-specific template hash and GGUF digest.

| Qwen2.5 Instruct | Ollama 0.40.21 | llama.cpp b12977 |
| --- | ---: | ---: |
| 0.5B | 26/34 | 24/34 |
| 1.5B | 32/34 | 30/34 |
| 3B | 28/34 | 24/34 |

The two namespace checks changed from failure to pass for every model on Ollama. The custom tool cases still failed. All 102 verdicts on b12977 matched b11669.

```sh
export DOCTOR_OLLAMA_VERSIONS=v0.40.21 DOCTOR_LLAMA_VERSIONS=b12977
bash scripts/doctor-assets.sh
npm run doctor:matrix
```

## vLLM Metal

A separate `vllm-metal` 0.34.0+cpu run on the same Mac used the Metal plugin, Hermes parser, and a pinned MLX 4-bit Qwen2.5 0.5B Instruct checkpoint. It passed **8/34** checks. Twenty were labeled server/parser bug and six were inconclusive. The package version suffix is `+cpu`, and the startup log reported active Metal memory and paged-attention kernels. Its weight digest and quantization differ from the matched GGUF runs.

```sh
brew tap vllm-project/vllm-metal https://github.com/vllm-project/vllm-metal
brew install vllm-project/vllm-metal/vllm-metal
bash scripts/doctor-assets.sh vllm
npm run doctor:matrix -- --vllm
```

This run uses the installed vLLM release and stores the version it reports. [vLLM Metal installation](https://github.com/vllm-project/vllm-metal)
