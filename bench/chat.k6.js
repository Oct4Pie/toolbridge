import http from "k6/http";
import { Counter, Rate, Trend } from "k6/metrics";

const gateway = __ENV.TARGET !== "mock";
const overhead = new Trend("gateway_overhead_ms", true);
const upstream = new Trend("gateway_upstream_ms", true);
const auth = new Trend("gateway_auth_ms", true);
const translation = new Trend("gateway_translation_ms", true);
const quota = new Trend("gateway_quota_ms", true);
const success = new Counter("successful_completions");
const invalid = new Rate("invalid_completion");
const rate = Number(__ENV.RATE ?? 100);
const duration = __ENV.DURATION ?? "15s";
const url =
  __ENV.URL ?? (gateway ? "http://127.0.0.1:53100" : "http://127.0.0.1:53400");

export const options = {
  summaryTrendStats: ["count", "med", "p(95)", "p(99)"],
  scenarios: {
    chat: {
      executor: "constant-arrival-rate",
      rate,
      timeUnit: "1s",
      duration,
      preAllocatedVUs: Number(
        __ENV.VUS ?? Math.max(96, Math.min(512, Math.ceil(rate * 0.4))),
      ),
      gracefulStop: "6s",
    },
  },
};

const body = JSON.stringify({
  model: "demo",
  temperature: 0.5,
  max_tokens: 32,
  messages: [{ role: "user", content: "What is the weather in Paris?" }],
  tools: [
    {
      type: "function",
      function: {
        name: "weather",
        description: "Look up local weather",
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
    },
  ],
});
const headers = {
  "Content-Type": "application/json",
  ...(gateway ? { Authorization: `Bearer ${__ENV.GATEWAY_KEY}` } : {}),
};

export function setup() {
  if (gateway && !__ENV.GATEWAY_KEY) {
    throw new Error("Set GATEWAY_KEY to a local benchmark key");
  }
}

function validCompletion(response) {
  if (response.status !== 200) {
    return false;
  }
  try {
    if (!gateway) {
      return (
        response.json("choices.0.message.content") ===
        "<toolbridge_calls><weather><city>Paris</city></weather></toolbridge_calls>"
      );
    }
    const call = response.json("choices.0.message.tool_calls.0.function");
    return (
      call.name === "weather" && JSON.parse(call.arguments).city === "Paris"
    );
  } catch {
    return false;
  }
}

export default function () {
  const response = http.post(url + "/v1/chat/completions", body, {
    headers,
    timeout: "4s",
  });
  const serverTiming =
    /^auth;dur=([\d.]+), translate;dur=([\d.]+), quota;dur=([\d.]+), upstream;dur=([\d.]+)$/.exec(
      response.headers["Server-Timing"] ?? "",
    );
  const ok = validCompletion(response) && (!gateway || Boolean(serverTiming));
  invalid.add(!ok);
  if (!ok) {
    return;
  }
  success.add(1);
  if (gateway && serverTiming) {
    const [, authMs, translateMs, quotaMs, upstreamMs] = serverTiming;
    const elapsed = Number(upstreamMs);
    auth.add(Number(authMs));
    translation.add(Number(translateMs));
    quota.add(Number(quotaMs));
    upstream.add(elapsed);
    overhead.add(response.timings.duration - elapsed);
  }
}

export function handleSummary(data) {
  const report = JSON.stringify(
    { target: gateway ? "gateway" : "mock", rate, duration, ...data },
    null,
    2,
  );
  return {
    [__ENV.REPORT ?? ".cache/k6-report.json"]: report + "\n",
    stdout: `${gateway ? "gateway" : "mock"} ${rate}/s: ${data.metrics.successful_completions?.values.count ?? 0} valid completions, ${data.metrics.dropped_iterations?.values.count ?? 0} dropped iterations\n`,
  };
}
