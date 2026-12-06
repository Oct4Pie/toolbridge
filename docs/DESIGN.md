# ToolBridge Gateway design

ToolBridge already translates OpenAI and Ollama chat and turns text-formatted tool calls into client-native calls. Teams also need per-key controls, shared quotas, provider resilience and request accounting. Gateway mode adds those controls at the existing chat handler's provider boundary. The default startup path remains the original proxy.

```mermaid
flowchart LR
  Client --> HTTP[Gateway HTTP app]
  HTTP --> PG[(Postgres tenants and keys)]
  HTTP --> Chat[Existing chat and tool translation]
  Chat --> Redis[(Redis quota and cache)]
  Chat --> Route[Ordered provider routing]
  Route --> Primary[Primary model runtime]
  Route --> Backup[Fallback model runtime]
  HTTP --> Usage[(DynamoDB usage events)]
  HTTP --> Prom[Prometheus]
  Route --> Trace[OTLP trace collector]
  Prom --> Grafana
```

## Decisions

- **Opt-in gateway mode.** Start it with `TOOLBRIDGE_GATEWAY=true`. It exposes OpenAI and Ollama chat, an allowlist-filtered OpenAI model catalog, tenant usage, health and metrics. The original startup mode retains every existing route. Arbitrary passthrough in gateway mode would bypass model quotas and expose provider operations.
- **Postgres is the identity source.** A directory read on each authenticated request makes revocation effective on subsequent requests across replicas. Administrative access goes through a database CLI. Keys have 256 bits of randomness and the database stores SHA-256 digests. The wire format is distinct from a digest.
- **Redis owns admission.** A single Lua invocation reads Redis time, refills and checks both per-key buckets, and debits both or neither. Reserve a conservative estimate from the translated request plus a bounded completion allowance. Keep the reservation and charge any reported overage to the token bucket. No refund can mint quota after a long request. Redis failure returns 503 before any provider call. A process-local limiter would multiply capacity with replicas.
- **Route by logical model.** Each configured route names one or more OpenAI-compatible or Ollama providers. Translate separately for each provider using the existing engine. Retry only failures known to occur before inference admission, with jitter and within the provider budget. Failover on transient upstream errors remains pre-response and can still cause duplicate upstream compute when acceptance is ambiguous. Breakers are process-local with one half-open probe. A stream is committed when the upstream headers are accepted. Faults from that point terminate the stream with a protocol error and never route to another provider.
- **Cache completed deterministic requests.** Opt-in, short-lived Redis cache, keyed by the authenticated tenant, exact request options, client format and effective translation settings. Admission still applies on cache hits. Share neither prompts nor responses between tenants. Usage is attributed to the cache with zero upstream tokens.
- **DynamoDB stores per-request usage.** Append-heavy, expiring events have different I/O and retention than security-sensitive identity rows. Tenant and UTC day are the partition key; timestamp and request ID are the sort key. Daily rollups query only the selected tenant's day partitions and paginate through matching events. AWS TTL reclaims storage asynchronously, so the reader filters expiry. PostgreSQL aggregation would couple usage write load and retention to authentication. Durable cross-store billing is outside the product scope.
- **Keep telemetry low-cardinality.** Metrics use operation, outcome and configured provider labels. Logs carry generated request IDs and omit bodies and credentials. Request and provider-attempt spans can be exported over OTLP. Local Docker services exercise the real data paths, including DynamoDB Local.
- **Use a small AWS footprint.** An optional standalone Terraform root runs the app, Postgres and Redis on one ARM EC2 instance, with a managed DynamoDB table. This trades host redundancy for a lower fixed cost. The existing EKS reference remains available. No live deployment is needed to validate configuration or measure local performance.
