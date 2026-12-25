# Doctor design

```mermaid
flowchart LR
  Runner[Version runner] --> Server[Inference server]
  Runner --> CLI[Doctor CLI]
  CLI -->|JSON and SSE| Server
  CLI --> Report[JSON report]
  Report -->|Signed upload| Worker
  Worker <-->|Hyperdrive| DB[(Postgres)]
  Worker -->|Approved runs| Browser
```

- Inspect native output. A repair layer would hide calls emitted as text or reasoning.
- Use synthetic tools and canned results. Executing calls would make a server check depend on external systems.
- Inject tool-result history directly. A live first turn could fail before the history path runs.
- Run a prompt-mode control after a native miss. If the control returns the expected call, the server can produce it through a different API path.
- Pin weight bytes and record the template hash. A model score would hide release differences, and grouping by template would hide changes introduced by an upgrade.
- Keep pending and approved runs in Postgres. A separate queue would require synchronizing approval across stores.
- Sign report bytes with Ed25519. Anonymous payloads would give moderators no stable submitter ID. Review and reproduction establish whether a run is credible.

The 34 probes cover single and parallel calls, nested arguments, automatic text
replies, tool-result history, terminal signals, and Responses namespace and
freeform tools. Chat and Messages assemble deltas by index. Responses prefers
the final snapshot when it contains output because it can repeat streamed items.
When it's empty, Doctor uses the streamed items.

A server/parser bug verdict means Doctor found a wire violation or recovered the
expected call from a leak or control. The control changes the prompt and can
change decoding, so its success locates an API-path difference. Model failure
requires the same wrong output on both paths. Ambiguous cases stay inconclusive.

An error in the middle of a stream gets the verdict of the HTTP status the
server could no longer send. A rate limit or an overloaded server is
inconclusive.

The matrix groups by suite, model, quantization, weight digest, server, runtime
profile, and source. It compares the preceding measured release and keeps
template changes visible. An inconclusive result leaves any regression unresolved.
Upload validation checks the full probe set. The store hashes normalized fields
for retry deduplication and locks queue admission for the transaction.

[Roadmap](ROADMAP.md)

## CLI behavior

Doctor checks JSON and SSE on Chat Completions, Responses, and Messages. Exit code 1 means a check failed, was unsupported, or was inconclusive. Exit code 2 means setup or usage failed, for example an unreachable server, a model it doesn't have, a refused API key, or a report that can't be saved. Doctor finds these before or on the first check.

You can omit `--model` when `GET /v1/models` lists exactly one. For llama-server, start it with `--jinja` and use its advertised model ID or alias. Use `--json` for JSON on stdout, `--timeout SECONDS` for slow inference, or `TOOLBRIDGE_DOCTOR_API_KEY` for authentication.

`doctor recommend` starts ToolBridge in front of the server, with the `config.json` of the current folder, and runs the ten Chat Completions checks with `passTools` on and off. It recommends the setting that passes more checks, and native calls if both pass as many, since those need no instructions in the prompt. The checks go through ToolBridge both times because clients get its output, not the server's. Exit code 1 means the model made no tool calls with either setting. The result isn't a report and can't be uploaded.
