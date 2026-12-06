# Local verification and load results

The highest clean hold delivered **18,001 of 18,001** scheduled tool completions at
**1,800 offered requests/s** with **5.75 / 22.39 / 64.80 ms** p50/p95/p99 gateway overhead.
At **2,400 requests/s** the gateway completed **19,239 of 24,001** while the direct mock
completed **24,001 of 24,001**. That puts the observed high-rate saturation interval
**above 1,800 and at or below 2,400 requests/s** for these 10-second holds.

## Workload and measurement

- Apple M5 Max, 18 host CPU cores, 128 GiB RAM, macOS 27.0.1. The final sweep ran one
  Node 24.23.0 gateway in Docker Engine 29.5.2 on a Colima VM with 8 vCPUs and about
  23.4 GiB RAM available to Docker. Postgres 17, Redis 8, DynamoDB Local 3.3.0, the two
  mock providers, and the telemetry stack shared that VM. k6 2.4.0 ran on the macOS host.
- Each request sent a non-streaming weather tool prompt with a 32-token completion bound.
  The mock waited 5 ms, then returned fixed XML and token usage. Cache was disabled and
  trace export was on. A valid response contained the `weather` tool call with `city: Paris`
  and, for the gateway, a complete `Server-Timing` header.
- k6 offered constant arrival rates. Each hold in the final sweep lasted 10 seconds. A
  scheduled request is a completed k6 iteration or a dropped iteration. A drop means k6
  had no free iteration slot when the request was due.
- For each valid gateway response, subtract measured upstream attempt time from k6's HTTP
  request duration and then compute percentiles. The difference includes gateway processing
  and client-to-gateway HTTP time. The direct control runs the same request against the mock.
  An end-to-end HTTP p95 includes all attempted HTTP calls, including timeouts.

## Low-to-mid-rate sweep

Latencies are in milliseconds. A rate meets the completion target when at least 99% of its
scheduled requests return a valid tool call.

| Offered requests/s | Valid / scheduled | Dropped | Overhead p50 | Overhead p95 | Overhead p99 | HTTP p95 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 25 | 250 / 250 | 0 | 2.83 | 4.09 | 8.50 | 10.62 |
| 150 | 1,501 / 1,501 | 0 | 3.41 | 5.30 | 7.00 | 11.70 |
| 300 | 3,001 / 3,001 | 0 | 3.64 | 159.46 | 250.97 | 225.34 |
| 400 | 3,992 / 4,001 | 9 | 1.73 | 201.83 | 299.16 | 313.96 |
| 500 | 5,000 / 5,000 | 0 | 1.60 | 3.48 | 7.82 | 9.68 |
| 650 | 6,500 / 6,500 | 0 | 1.77 | 4.78 | 10.41 | 11.65 |

| Direct mock offered requests/s | Valid / scheduled | Dropped | HTTP p50 | HTTP p95 | HTTP p99 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 300 | 3,001 / 3,001 | 0 | 6.58 | 7.54 | 9.28 |
| 500 | 5,001 / 5,001 | 0 | 6.24 | 7.22 | 12.64 |
| 650 | 6,501 / 6,501 | 0 | 5.79 | 7.07 | 7.48 |

Median authentication, translation, and Redis admission at 650 requests/s were **0.21, 0.04,
and 0.13 ms**. The slower tails at 300 and 400 show how much latency varied across holds.
Auth and quota timings include client and pool scheduling, leaving the cause of those
slowdowns open. The sweep reached 650 with every rate meeting the 99% completion target.

## Higher-rate sweep

I started a fresh stack with the same application build and Docker VM settings. Each hold
lasted 10 seconds.

| Offered requests/s | Valid / scheduled | Dropped | Overhead p50 | Overhead p95 | Overhead p99 | HTTP p95 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 650 | 6,501 / 6,501 | 0 | 1.88 | 30.29 | 144.00 | 53.12 |
| 800 | 8,001 / 8,001 | 0 | 1.68 | 4.44 | 8.54 | 11.19 |
| 1,000 | 10,001 / 10,001 | 0 | 1.93 | 6.88 | 12.83 | 14.13 |
| 1,400 | 14,001 / 14,001 | 0 | 6.71 | 25.51 | 39.29 | 42.57 |

| Direct mock offered requests/s | Valid / scheduled | Dropped | HTTP p50 | HTTP p95 | HTTP p99 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 800 | 8,001 / 8,001 | 0 | 5.74 | 6.92 | 8.44 |
| 1,000 | 10,001 / 10,001 | 0 | 5.81 | 6.89 | 7.17 |
| 1,400 | 14,001 / 14,001 | 0 | 5.87 | 6.66 | 7.34 |

Median authentication, translation, and Redis admission at 1,400 requests/s were **1.151,
0.015, and 0.459 ms**. Compared with the 1,000 hold, authentication and Redis admission
rose more than translation, while the direct mock stayed near its earlier latency. The stage
timings include queueing and scheduling around the datastore calls.

## Saturation sweep

This final sweep used another fresh stack with the same build and runtime configuration.

| Offered requests/s | Valid / scheduled | Dropped | Overhead p50 | Overhead p95 | Overhead p99 | HTTP p95 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,400 | 13,840 / 14,001 | 161 | 7.88 | 118.37 | 2,230.76 | 150.24 |
| 1,800 | 18,001 / 18,001 | 0 | 5.75 | 22.39 | 64.80 | 40.16 |
| 2,400 | 19,239 / 24,001 | 4,762 | 245.88 | 281.95 | 306.56 | 304.74 |
| 3,200 | 19,898 / 32,001 | 12,103 | 232.18 | 269.54 | 1,145.69 | 291.73 |

| Direct mock offered requests/s | Valid / scheduled | Dropped | HTTP p50 | HTTP p95 | HTTP p99 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1,800 | 18,000 / 18,000 | 0 | 5.81 | 6.39 | 9.71 |
| 2,400 | 24,001 / 24,001 | 0 | 5.61 | 6.27 | 6.78 |
| 3,200 | 32,001 / 32,001 | 0 | 5.64 | 6.52 | 7.26 |

At 1,400, the earlier sweep met the target and this sweep missed it. Treat 1,800 as the
highest successful short hold on this workstation. The direct controls sustained all tested
rates, so the high-rate drop occurred in the gateway stack under these conditions.

### Earlier sweeps and interruptions

- A 15-second run during this pass completed **4,501 / 4,501 at 300 requests/s**.
  It delivered **4,211 / 7,501 at 500**, with **3,290 drops**. The Docker host connection
  went away before the direct control. This shows a throughput drop in that run and leaves
  its cause open.
- A 20-second run on the 18-vCPU default Colima VM returned **1,561 / 2,001 at 100** with
  **281 drops**. The direct control later suffered connection failures as the Docker socket
  became unavailable. Those figures describe a degraded run.
- The preceding pass completed **16,001 / 16,001 at 800** with overhead of
  **1.38 / 8.70 / 33.77 ms**. At **1,000** it completed **19,202 / 20,001** with
  **799 drops**. The direct control completed **28,001 / 28,001 at 1,400**. That
  20-second sweep put its saturation above 800 and at or below 1,000. Different Docker
  VM configurations and shared-host conditions make the comparisons approximate.

## Local verification

The default runner builds TypeScript and uses real Postgres and Redis, DynamoDB Local, and
local HTTP provider fixtures. Final verification used Node 22.18.0 on this host and the same
test command CI uses with Node 24.

| Mocha results | First pass | Second pass | Third pass |
| --- | ---: | ---: | ---: |
| Passing | 435 | 457 | 470 |
| Gateway tests passing | 13 | 35 | 40 |
| Pending opt-in live-provider cases | 59 | 59 | 59 |

- The demo and test runner passed from a local clone under `$TMPDIR`. I selected the
  working `colima-recon-platform` Docker context after the default host socket failed.
  The clone used no ToolBridge configuration overrides, credentials, or pre-existing npm cache
  directory. I removed the clone after the checks.
- Docker Compose returned the translated weather call, the backup response after the primary
  stopped, and both usage events. Prometheus reported the gateway target up, Grafana served the
  provisioned dashboard, and Jaeger returned a provider span parented to its chat span. The
  benchmark gateway exited with code 0 on Docker stop after the load ended.
- TypeScript, ESLint with zero errors, both npm audits, actionlint, shellcheck, offline
  Terraform formatting and validation, and tflint passed. The rendered AWS Compose, bootstrap
  shell syntax, and Caddy configuration passed local checks.

V8/c8 measured **95.46% line coverage** and **89.36% branch coverage** across
`src/gateway`, including the compiled admin CLI.

### Reproduce test coverage

```bash
mkdir -p .cache
v8_dir=$(mktemp -d "$PWD/.cache/gateway-v8.XXXXXX")
NODE_V8_COVERAGE="$v8_dir" ./scripts/test.sh
./node_modules/.bin/c8 report --temp-directory "$v8_dir" --all --src dist/src/gateway \
  --include 'dist/src/gateway/**/*.js' --reporter text-summary --no-check-coverage
```

## Reproduce the load sweeps

Start the named stack from [Operations](OPERATIONS.md#keep-the-demo-stack-running).
This function runs the direct controls first, followed by the gateway holds, using dynamically
assigned ports. It saves k6 summaries and before/after Prometheus counters.

```bash
sweep() {
  local result_dir=$1 gateway_rates=$2
  shift 2
  mkdir -p "$result_dir"
  for rate in "$@"; do
    TARGET=mock URL="http://$(tb port primary 3400)" RATE="$rate" DURATION=10s \
      REPORT="$result_dir/mock-$rate.json" k6 run --quiet --log-output=none bench/chat.k6.js
  done
  RESULT_DIR="$result_dir" DURATION=10s RATES="$gateway_rates" DIRECT_RATES="" ./bench/run.sh
}

sweep .cache/benchmark-low-to-mid "25 150 300 400 500 650" 300 500 650
tb down --volumes --rmi local
tb up --build -d --wait
sweep .cache/benchmark-higher "650 800 1000 1400" 800 1000 1400
tb down --volumes --rmi local
tb up --build -d --wait
sweep .cache/benchmark-saturation "1400 1800 2400 3200" 1800 2400 3200
tb down --volumes --rmi local
```

[Further provider, AWS, and sustained-load verification](NEXT_STEPS.md)
