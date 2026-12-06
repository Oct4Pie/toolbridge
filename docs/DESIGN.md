# ToolBridge Gateway design

ToolBridge translates OpenAI and Ollama chat and turns text-formatted tool calls into client-native
calls. Team operation adds tenant boundaries, shared quotas, provider resilience, and usage
accounting. Gateway mode reuses that translation at the provider boundary. The default startup path
continues to run the original proxy.

```mermaid
flowchart LR
  Client --> HTTP[Gateway HTTP and tenant policy]
  HTTP --> PG[(Postgres tenants and key digests)]
  HTTP --> Chat[Existing chat and tool translation]
  Chat --> Redis[(Redis quotas and optional cache)]
  Chat --> Route[Ordered provider router and circuit breakers]
  Route --> Primary[Primary model runtime]
  Route --> Backup[Fallback model runtime]
  HTTP --> Usage[(DynamoDB usage events)]
  HTTP --> Prom[Prometheus]
  HTTP --> Trace[OTLP collector]
  Route --> Trace
  Prom --> Grafana
```

## Request flow

1. Assign a request ID and begin a request span. Look up the presented key's digest in Postgres
   and remove the client credential from the request. The gateway accepts Bearer or `x-api-key`.
2. Resolve the logical model against the key's allowlist and the route table. Prepare the
   translated payload once per target protocol and apply each provider's configured model ID.
3. Reserve both quotas with a single Redis call. If the request is cache-eligible, check Redis
   for the response. On a miss, try the eligible providers in order.
4. Convert the result back with the existing tool-call handlers. For streams, watch the upstream
   protocol's terminal frame and capture usage as it arrives. OpenAI tool-call parsing keeps
   each choice separate. Ollama's chat format exposes one choice.
5. On response completion or a client disconnect, emit telemetry and enqueue an authenticated
   chat usage event. Post-response usage writes keep the database round trip off the chat
   response path.

Gateway mode serves only routed chat, a filtered OpenAI model catalog, usage, and operational
endpoints. Passing arbitrary requests through would let clients reach provider routes without model
policy. The legacy mode remains the way to use embeddings, generic passthrough, and Ollama management.

## Identity and quota

`tenants` and `api_keys` use UUIDs with a foreign key. The operator CLI generates keys with 256
random bits, stores a unique SHA-256 digest as `bytea`, and prints the secret at issuance. A leaked
digest cannot be replayed as a key. Even adding the expected prefix and encoding produces a different
SHA-256 input. Each request reads the key row, so revocation affects subsequent requests across
replicas. Already-admitted calls can finish.

Each Redis bucket is addressed by the key ID. A Lua script reads Redis server time, refills the
two balances at capacity per minute, and atomically debits both balances or neither. The HTTP
`Retry-After` is the ceiling of the longer wait. A request larger than the entire token bucket
receives 429 with an explanation that it exceeds capacity. Model list and usage reads cost one
request and zero tokens. Invalid or disallowed chat requests stop before admission.

Token admission reserves the largest translated JSON payload's UTF-8 byte count plus the enforced
completion limit times the requested number of choices. This is a conservative text estimate and
a heuristic for provider-specific tokenization and multimodal inputs. The gateway keeps the
reservation, so a late refund cannot mint quota after the bucket has refilled. A provider report
above the estimate creates token debt for subsequent requests. Overage updates are asynchronous,
and errors are counted and logged. Request limits apply to logical client calls. Upstream retries
or attempts that fail without usage can add provider work outside the estimate.

Redis failure at admission returns 503. A fail-open policy would let every replica forward
unlimited requests and expose the team's upstream budget. Use Redis with `noeviction` for quota
state. Losing its data resets buckets. Postgres availability also gates authenticated routes.

## Failover and the stream boundary

A logical model maps to an ordered list of provider IDs and optional upstream model IDs. Each
provider has a time budget covering connection, response headers, and, for JSON, the body. The
total pre-response wait can include the budgets of several providers. Retry connection refusal and DNS failures with jitter inside that budget, since the request did not reach
inference. Move to the next provider for network failures, timeouts, HTTP 408/429, 5xx, or invalid
upstream responses. Other client errors return immediately. A timed-out or disconnected upstream
could already be computing, so failover can duplicate upstream compute even though the client sees
one response.

The breaker counts consecutive transient failures per provider per process. After the cooldown
it offers one half-open probe. A transition increments an epoch so stale in-flight successes
cannot close a newly opened breaker. A replica can trip independently of its peers.

An accepted upstream stream is committed at response headers, after checking the upstream
content type. OpenAI streams require `[DONE]`, and Ollama streams require `done: true`.
The gateway validates complete upstream events before handing them to the translator. It joins
multiline SSE data fields and translates the JSON as one event. After the client receives bytes,
it keeps those bytes and gets an SSE error frame or a final NDJSON error line. The HTTP status is already committed. Before client headers, a failed committed
stream gets JSON 502. Neither path starts a second provider or invents a normal terminal frame.
An idle timeout, a ten-minute stream lifetime, and a 64 MiB total input cap bound resource use.
The translator pauses when the client cannot keep up and closes the socket if it cannot drain
for 30 seconds. Disconnecting the client cancels upstream I/O.

## Cache and usage

The response cache is off by default. It accepts non-streaming requests with explicit temperature
zero. The key uses the tenant ID, client chat path, original JSON as parsed and reserialized,
ordered upstream payloads, and provider URLs. Translated payloads capture tool pass-through
and prompt settings. There is no fuzzy matching or cross-tenant reuse. Hits still consume the
key's quota and record zero upstream tokens, while the client receives the cached response and
its original model usage fields. Cache read and write failures are counted and treated as
cache misses or skipped writes. Redis sees raw upstream responses, so protect it and use a short
TTL if you enable caching.

Identity needs transactional updates, uniqueness, and immediate revocation. Append-heavy usage
has different I/O and retention needs. DynamoDB stores one item per authenticated chat request
under `tenantId#YYYY-MM-DD` and `startedAt#requestId`. Retries of the same write replace the same
item. The API queries the authenticated tenant's day partitions with pagination and filters
expired items while DynamoDB TTL deletion catches up. It sums observed prompt and completion
tokens and counts rows with unknown usage. Unauthenticated requests still appear in request
metrics and logs. Denied, failed, interrupted, and disconnected authenticated chat requests are
part of tenant usage. A failure after HTTP 200 has begun is metered as 502.

Usage writes are asynchronous and bounded to protect chat throughput. Store errors, overload,
and process crashes can leave gaps. These are operational rollups. A tenant driving very high
write volume can make its daily partition hot or hit the API query budget. Sharding and
pre-aggregation are follow-up work for that workload.

## Observability and deployment

Request logs carry generated request and trace IDs, operation, tenant ID, final provider, status
and duration. Metrics use operation, status and configured provider labels, keeping tenant IDs
and prompts out of metric dimensions. Prometheus scrapes request counts and duration
histograms, provider attempts, cache results, circuit state, and metering writes. OpenTelemetry
propagates trace context on the outbound request and exports request and provider attempt spans
when the OTLP endpoint is configured.

Successful chat responses expose auth, request translation, Redis admission, and upstream
time in `Server-Timing`. For streaming, upstream time in that header ends at provider headers.
The request histogram and provider span include stream completion. Readiness checks all three
datastores. Compose assigns loopback ports for the dashboard, metrics and traces. Find them
with `docker compose port`. The local fixture images carry their configuration so Compose can
run from a clone outside the Docker VM's shared directories. The AWS Caddy
configuration serves TLS and keeps metrics and readiness off public HTTP.

The AWS reference runs one ARM EC2 instance with containerized Postgres and Redis, managed
DynamoDB, and a narrowly scoped instance role. It keeps fixed costs low and has one host
failure domain. The original EKS root remains available for the legacy deployment.

### Runtime settings

| Variable | Default |
| --- | --- |
| `GATEWAY_DATABASE_URL`, `GATEWAY_REDIS_URL`, `GATEWAY_ROUTES_JSON` | Required in gateway mode |
| `GATEWAY_DYNAMODB_ENDPOINT` | AWS endpoint resolution and runtime IAM. Set an explicit local endpoint for the emulator |
| `AWS_REGION`, `GATEWAY_USAGE_TABLE`, `GATEWAY_USAGE_RETENTION_DAYS` | `us-east-1`, `toolbridge-usage`, 30 days |
| `GATEWAY_DEFAULT_COMPLETION_TOKENS`, `GATEWAY_MAX_COMPLETION_TOKENS` | 256 default, 8192 max |
| `GATEWAY_BREAKER_THRESHOLD`, `GATEWAY_BREAKER_COOLDOWN_MS` | 3 transient failures, 10000 ms |
| `GATEWAY_CACHE_TTL_SECONDS` | 0, disabled |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Export disabled until an OTLP HTTP endpoint is set |

Per-provider route options default to OpenAI format, a 4000 ms attempt budget, 15000 ms
stream idle timeout, and one retry for a known pre-admission failure. Set `streamUsage: true`
for OpenAI-compatible providers that accept a forced `stream_options.include_usage`. Provider
keys are resolved via `apiKeyEnv`. The gateway sends no client credentials upstream and disables
the legacy prompt and payload debug logs in gateway mode.

Gateway startup stops accepting requests on SIGTERM or SIGINT. After 20 seconds it closes
remaining HTTP connections, then drains tracked usage writes and flushes traces. The Docker
stack allows 30 seconds for that shutdown.
