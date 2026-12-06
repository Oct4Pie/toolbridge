# Local verification and load results

The last 20-second sweep sustained **800 offered requests/s** with **16,001 valid tool
completions, zero dropped iterations**, and **1.38 / 8.70 / 33.77 ms** p50/p95/p99 gateway
overhead. At **1,000 requests/s**, k6 dropped **799 of 20,001 scheduled iterations** and
the overhead p95 rose to **510.27 ms**. The saturation interval in that sweep was
**above 800 and at or below 1,000 offered requests/s**, using completion of at least
99% of scheduled requests as the cutoff. The earlier sweep missed its target at lower
rates, so this is a short-run result for this workstation and workload.

## Test and workload setup

- Measured on an Apple M5 Max with 18 CPU cores and 128 GiB RAM, macOS 27.0.1. Docker
  Engine 29.5.2 reported 18 CPUs and about 62.7 GiB available to containers.
- k6 2.4.0 ran on the macOS host against one Node 24.23.0 gateway in Docker. Postgres 17,
  Redis 8, DynamoDB Local 3.3.0, two Node mock providers, and the telemetry stack ran in
  the same Docker VM. Cache was disabled and trace export was on.
- Each request sent a non-streaming weather tool prompt at temperature 0.5 with a
  32-token completion bound. The primary waited 5 ms before returning fixed XML and a
  fixed usage payload. A valid gateway response was HTTP 200 with a translated tool call.
  A separate direct run checked the XML response from the same primary mock.
- k6 used constant arrival rates with a warm-up before each sweep. The first sweep used
  15-second holds. The two follow-ups used 20-second holds. The slot count is k6 completed
  iterations plus dropped iterations. A drop means k6 had no free iteration slot at arrival.
- Gateway overhead is the k6 HTTP request duration minus the gateway's upstream timing
  **for each valid response**, followed by percentiles of those differences. This includes
  client-to-gateway HTTP time and gateway processing outside upstream calls. The direct
  mock runs are a capacity control. The end-to-end values below include all attempted HTTP
  calls, including timeouts.

## Gateway measurements

All latency values are in milliseconds. The sweep rows are in execution order within each group.

| Sweep | Offered RPS | Valid / slots | Dropped | Overhead p50 | p95 | p99 | HTTP p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Initial | 25 | 376 / 376 | 0 | 3.27 | 6.64 | 268.63 | 13.59 |
| Initial | 75 | 1,125 / 1,125 | 0 | 2.67 | 13.09 | 55.82 | 22.37 |
| Initial | 150 | 2,189 / 2,251 | 62 | 6.88 | 277.49 | 917.50 | 328.45 |
| Initial | 300 | 4,500 / 4,500 | 0 | 5.61 | 64.84 | 118.72 | 118.05 |
| Initial | 500 | 286 / 7,501 | 6,415 | 286.99 | 1,051.06 | 1,585.03 | 4,000.33 |
| Initial | 1,000 | 1,628 / 15,000 | 11,245 | 572.11 | 2,228.75 | 2,971.39 | 3,999.93 |
| Repeat | 150 | 3,000 / 3,000 | 0 | 1.72 | 3.34 | 4.79 | 9.38 |
| Repeat | 300 | 6,001 / 6,001 | 0 | 2.04 | 4.11 | 7.74 | 10.57 |
| Repeat | 400 | 8,001 / 8,001 | 0 | 1.80 | 3.95 | 6.03 | 10.17 |
| Repeat | 500 | 10,001 / 10,001 | 0 | 1.63 | 7.19 | 16.02 | 14.98 |
| Capacity | 650 | 13,001 / 13,001 | 0 | 1.51 | 4.70 | 11.30 | 11.77 |
| Capacity | 800 | 16,001 / 16,001 | 0 | 1.38 | 8.70 | 33.77 | 18.09 |
| Capacity | 1,000 | 19,202 / 20,001 | 799 | 72.95 | 510.27 | 531.22 | 568.67 |
| Capacity | 1,400 | 26,043 / 28,001 | 1,958 | 19.12 | 504.14 | 593.14 | 545.04 |

The direct control completed **15,000 / 15,000 at 1,000 RPS** and **28,001 / 28,001 at
1,400 RPS**, with no drops. Its HTTP p50/p95/p99 at 1,400 RPS were **6.91 / 9.42 / 12.14 ms**.
This puts the practical throughput limit in the gateway stack under the tested settings.

At 800 RPS, median measured Postgres authentication, request translation, and Redis admission
were **0.159, 0.025, and 0.098 ms**. At 1,000 RPS in the capacity sweep those medians were
**35.901, 0.019, and 10.110 ms**. Waiting around authentication and Redis mattered much more
than request translation under load. The measurements include client/pool scheduling and do
not isolate time inside either database. The first 500 RPS run also recorded **273 failed
usage writes** and **11 overload drops**. The repeated 500 RPS run recorded all **10,001**
usage writes with zero write errors or overload drops. The capacity sweep recorded all
**16,001** writes at 800 RPS. The cause of the between-run variation remains open.

## Local checks

The baseline ran the original `npm run test:all` with the three Docker datastores and Node
22.18.0. The second pass ran `./scripts/test.sh` with Node 24.23.0 and Docker Engine 29.5.2
on the same Apple M5 Max (18 cores, 128 GiB RAM, macOS 27.0.1). Both runs used the local
Mocha workload. The gateway tests exercised real Postgres 17, Redis 8, and DynamoDB Local
3.3.0 with loopback HTTP provider fixtures.

| Mocha results | Before | After |
| --- | ---: | ---: |
| Passing | 435 | 457 |
| Gateway tests passing | 13 | 35 |
| Pending live-provider cases | 59 | 59 |

V8/c8 measured **94.85%** line coverage and **88.75%** branch coverage across `src/gateway`
in the updated suite, including the compiled operator CLI. Coverage here describes the
gateway source files.

The added cases verified simultaneous key revocation and metering retries, cross-tenant
usage isolation with real tenant IDs, shared quota debt, provider failure classification,
stream cancellation and error framing, and pagination through real DynamoDB cursors.
The regression tests caught explicit null limits reaching the provider and a JSON 502
carrying the stream media type before the first client byte.

### First-pass smoke and infrastructure checks

- Type checking, ESLint with zero errors, production dependency audit, GitHub Actions
  validation with actionlint, and shell syntax checks passed.
- The Compose demo returned a translated weather call and a tenant usage rollup. Stopping the
  primary returned output from the backup, and restarting the primary restored it. Prometheus
  scraped the gateway, Grafana loaded the dashboard, and Jaeger showed the provider span
  parented to its chat request. The original proxy image passed its health and auth smoke check.
- Terraform formatting, validation and tflint passed offline. The rendered AWS Compose,
  bootstrap shell syntax, and Caddy configuration passed local checks.

### Reproduce test coverage

```bash
mkdir -p .cache
v8_dir=$(mktemp -d "$PWD/.cache/gateway-v8.XXXXXX")
NODE_V8_COVERAGE="$v8_dir" ./scripts/test.sh
./node_modules/.bin/c8 report --temp-directory "$v8_dir" --all --src dist/src/gateway \
  --include 'dist/src/gateway/**/*.js' --reporter text-summary --no-check-coverage
```

## Reproduce load sweeps

```bash
docker compose -f deploy/gateway.compose.yml up --build -d --wait
RESULT_DIR=.cache/benchmark-final ./bench/run.sh
RESULT_DIR=.cache/benchmark-repeat DURATION=20s RATES="150 300 400 500" DIRECT_RATES="" ./bench/run.sh
RESULT_DIR=.cache/benchmark-capacity DURATION=20s RATES="650 800 1000 1400" DIRECT_RATES="1400" ./bench/run.sh
```

The script writes k6 summaries and before/after Prometheus counter snapshots. Cloud
performance, real-provider behavior, and longer-duration capacity are **not yet measured**.
The commands for those checks are in [NEXT_STEPS.md](NEXT_STEPS.md).
