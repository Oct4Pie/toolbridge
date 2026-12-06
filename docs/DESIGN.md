# ToolBridge Doctor design

Doctor is for people pinning a local inference server for an agent, model publishers checking their tool template, and maintainers testing an upgrade. Ollama users reported that rolling back restored tool calling in a VS Code integration. llama.cpp users reported tool markup landing in the reasoning channel, and a separate Responses integration reported dropped namespace tools. These failures occur at interfaces where a model-only score offers little help. [Ollama rollback report](https://github.com/ollama/ollama/issues/17444) · [llama.cpp reasoning report](https://github.com/ggml-org/llama.cpp/issues/22684) · [llama.cpp namespace report](https://github.com/ggml-org/llama.cpp/issues/24295)

```mermaid
flowchart LR
  Runner[Version runner] --> Server[Local inference server]
  Runner --> CLI[Doctor CLI]
  CLI -->|JSON and SSE| Server
  CLI --> Report[Versioned JSON report]
  Report -->|Signed upload| Worker
  Worker -->|Hyperdrive| DB[(Postgres)]
  DB -->|Approved runs| Worker[Matrix Worker]
  Worker --> Browser
```

Each probe uses synthetic tool arguments and local canned results. Doctor never executes a returned tool. Adapters expose structured calls, visible content, reasoning, and terminal signals separately. An alternate prompt-mode request asks for the same call as inline JSON. A matching leak or a repeatable protocol violation identifies where interoperability broke. If the control also fails or returns no usable evidence, the attribution stays inconclusive. A passing control shows a model can produce the arguments under the control prompt, which can change templating and decoding.

The runner reuses byte-identical GGUFs across releases and records the weight and template digests alongside the model, quant, runtime version, and settings. Changes in a rendered template are worth surfacing because they can explain changes in tool behavior. Reports record observed compatibility at temperature zero on a stated machine. Repeated runs can still differ.

The Worker serves HTML and JSON from Postgres. The moderation queue is a table state so publication and deduplication can be transactional. A client signature authenticates the submitted bytes to a key and gives reviewers a stable submitter identifier. Evidence of a real run comes from reproducibility and review.

A model leaderboard would collapse server releases and transports into a single score. An automatic repair layer would also hide the behavior this project is trying to measure. The existing ToolBridge proxy has its own entry point and remains available.
