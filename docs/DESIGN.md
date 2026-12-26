# Gateway design

```mermaid
flowchart LR
  Client --> Gateway
  Gateway --> PG[(Postgres: tenants and key digests)]
  Gateway --> Redis[(Redis: quotas and optional cache)]
  Gateway --> Translation[OpenAI and Ollama translation]
  Translation --> Router[Ordered provider router]
  Router --> Primary
  Router --> Backup
  Gateway --> Usage[(DynamoDB: usage events)]
  Gateway --> Prometheus --> Grafana
  Gateway --> OTLP[OTLP collector]
```

- Route only chat and the model catalog through model policy. Arbitrary passthrough could bypass the allowlist. Request fields are passed on by name for the same reason.
- Look up each key's SHA-256 digest in Postgres. Caching identity would delay revocation. Issued keys have 256 random bits and already admitted requests can finish.
- Debit request and token balances atomically in Redis using server time. Process-local limits would multiply with replicas. Losing Redis data resets the buckets, so use `noeviction`. Admission fails closed on Redis errors. Authenticated routes also require Postgres.
- Keep the byte-based reservation. Refunding late could credit a bucket that has already refilled. Reserve the largest translated UTF-8 JSON payload plus the completion limit per choice. The estimate can overcharge text and undercount unusual or multimodal payloads. Reported overages become token debt asynchronously. Retries and attempts with unknown usage can add work outside the estimate. `/v1/models` is free, and usage reads cost one request.
- Fail over on network errors, timeouts, 408, 429, 5xx, or invalid upstream replies. Other client errors return immediately. Only connection refusal and DNS failures get same-provider retries. Total wait can span several attempt budgets. Failover may duplicate compute already accepted upstream.
- Keep breakers local so attempts need no shared-store round trip. Replicas can trip separately. A single half-open probe gets a new epoch so a stale success can't close a newly opened breaker. Clients that stop reading, and answers that reach a limit below, don't count as provider failures.
- Commit a stream on valid upstream headers. Switching providers later could mix answers. OpenAI requires a complete `[DONE]` frame and Ollama requires `done: true`. Failure gives JSON 502 before client headers or an in-band error after them. Limits are 64 MiB of upstream input, ten minutes total, and 30 seconds without downstream drain. A disconnected client cancels upstream I/O.
- Cache exact non-streaming requests at explicit temperature zero, scoped to the tenant and ordered provider payloads and URLs. Fuzzy or shared hits could return the wrong answer or another tenant's data. Hits still cost quota and record zero upstream tokens. Cache errors act as misses or skipped writes. The cache leaves half of Redis to the quotas, since a full Redis would stop every tenant. Redis holds raw replies, so protect it and keep the TTL short.
- Write usage after the response so DynamoDB latency stays off the chat path. Overload, failed writes, and crashes can leave gaps. Day partitions support tenant-scoped pagination, deduplication, and TTL filtering. Hot partitions can hit the query budget. Rollups include denied and failed authenticated chat and count unknown usage separately. Stream failures that follow HTTP 200 are metered as 502.
- Keep prompts and tenant IDs out of metric dimensions to control cardinality. Request logs carry tenant, provider, and trace IDs. `Server-Timing` stops upstream stream timing at headers, while spans and request histograms include completion.
