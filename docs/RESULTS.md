# Local results

Apple M5 Max, 18 cores, 128 GiB, macOS 27.0.1. Colima ran Docker 29.5.2 with 8 vCPUs
and about 23.4 GiB for one Node 24.23.0 gateway, Postgres 17, Redis 8, DynamoDB Local 3.3.0,
mocks, and telemetry. k6 2.4.0 ran on the same host.

Ten-second constant-rate holds used non-streaming weather requests, a 32-token limit,
and a mock that waited 5 ms and returned fixed XML and usage. Cache was off and traces
were on. A valid response contained the Paris weather call and, through the gateway,
`Server-Timing`. Dropped iterations had no k6 slot. The target was 99% of scheduled requests.
Latencies are in ms. Overhead is client HTTP time minus upstream attempt time for each valid
response. HTTP p95 includes timeouts.

| Sweep | Offered requests/s | Valid / scheduled | Dropped | Overhead p50 | Overhead p95 | Overhead p99 | HTTP p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Low to mid | 25 | 250 / 250 | 0 | 2.83 | 4.09 | 8.50 | 10.62 |
| Low to mid | 150 | 1,501 / 1,501 | 0 | 3.41 | 5.30 | 7.00 | 11.70 |
| Low to mid | 300 | 3,001 / 3,001 | 0 | 3.64 | 159.46 | 250.97 | 225.34 |
| Low to mid | 400 | 3,992 / 4,001 | 9 | 1.73 | 201.83 | 299.16 | 313.96 |
| Low to mid | 500 | 5,000 / 5,000 | 0 | 1.60 | 3.48 | 7.82 | 9.68 |
| Low to mid | 650 | 6,500 / 6,500 | 0 | 1.77 | 4.78 | 10.41 | 11.65 |
| Higher | 650 | 6,501 / 6,501 | 0 | 1.88 | 30.29 | 144.00 | 53.12 |
| Higher | 800 | 8,001 / 8,001 | 0 | 1.68 | 4.44 | 8.54 | 11.19 |
| Higher | 1,000 | 10,001 / 10,001 | 0 | 1.93 | 6.88 | 12.83 | 14.13 |
| Higher | 1,400 | 14,001 / 14,001 | 0 | 6.71 | 25.51 | 39.29 | 42.57 |
| Saturation | 1,400 | 13,840 / 14,001 | 161 | 7.88 | 118.37 | 2,230.76 | 150.24 |
| Saturation | 1,800 | 18,001 / 18,001 | 0 | 5.75 | 22.39 | 64.80 | 40.16 |
| Saturation | 2,400 | 19,239 / 24,001 | 4,762 | 245.88 | 281.95 | 306.56 | 304.74 |
| Saturation | 3,200 | 19,898 / 32,001 | 12,103 | 232.18 | 269.54 | 1,145.69 | 291.73 |

| Sweep | Direct mock offered requests/s | Valid / scheduled | Dropped | HTTP p50 | HTTP p95 | HTTP p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Low to mid | 300 | 3,001 / 3,001 | 0 | 6.58 | 7.54 | 9.28 |
| Low to mid | 500 | 5,001 / 5,001 | 0 | 6.24 | 7.22 | 12.64 |
| Low to mid | 650 | 6,501 / 6,501 | 0 | 5.79 | 7.07 | 7.48 |
| Higher | 800 | 8,001 / 8,001 | 0 | 5.74 | 6.92 | 8.44 |
| Higher | 1,000 | 10,001 / 10,001 | 0 | 5.81 | 6.89 | 7.17 |
| Higher | 1,400 | 14,001 / 14,001 | 0 | 5.87 | 6.66 | 7.34 |
| Saturation | 1,800 | 18,000 / 18,000 | 0 | 5.81 | 6.39 | 9.71 |
| Saturation | 2,400 | 24,001 / 24,001 | 0 | 5.61 | 6.27 | 6.78 |
| Saturation | 3,200 | 32,001 / 32,001 | 0 | 5.64 | 6.52 | 7.26 |

The saturation sweep was clean at 1,800 and fell short at 2,400, while the direct mock
kept up. One 1,400 hold met the target and the repeat missed it. The cause of the slow
tails at 300 and 400 is open. Median auth, translation, and admission were
0.21 / 0.04 / 0.13 ms at 650 and 1.151 / 0.015 / 0.459 ms at 1,400 in the higher sweep.
Auth and admission include scheduling and pool wait.

Earlier runs used different VM or host conditions:

- 15 seconds: 4,501/4,501 at 300 requests/s, 4,211/7,501 at 500 with 3,290 drops.
  The Docker connection failed before the control, so the cause is open.
- 20 seconds on the 18-vCPU VM: 1,561/2,001 at 100 with 281 drops; Docker failures also affected the control.
- Another 20-second sweep: 16,001/16,001 at 800 with 1.38 / 8.70 / 33.77 ms p50/p95/p99 overhead.
  At 1,000 it returned 19,202/20,001 with 799 drops. The direct mock returned 28,001/28,001 at 1,400.

## Verification

Previous local runs passed 435, 457, and 470 tests, including 13, 35, and 40 gateway tests.
The last of those measured 95.46% line and 89.36% branch coverage in gateway code, including
the admin CLI. The current suite passes 473 tests with 59 opt-in live cases pending. A fresh local clone passed the demo
and test runner. Local checks covered the Prometheus target, Grafana dashboard, Jaeger span
parentage, graceful shutdown, TypeScript, ESLint, npm audits, shell and workflow lint, and
Terraform, Compose, bootstrap, and Caddy config. AWS and sustained-load results are pending.

## Reproduce

Start the [local stack](OPERATIONS.md#local-stack). With k6, run
`DURATION=10s RATES="1400 1800 2400 3200" DIRECT_RATES="1800 2400 3200" ./bench/run.sh`.
Repeat on a fresh stack for other sweeps. Raw percentiles and scrape counters go to
`.cache/benchmark`. To reproduce coverage:

```sh
mkdir -p .cache
v8_dir=$(mktemp -d "$PWD/.cache/gateway-v8.XXXXXX")
NODE_V8_COVERAGE="$v8_dir" ./scripts/test.sh
./node_modules/.bin/c8 report --temp-directory "$v8_dir" --all --src dist/src/gateway \
  --include 'dist/src/gateway/**/*.js' --reporter text-summary --no-check-coverage
```
