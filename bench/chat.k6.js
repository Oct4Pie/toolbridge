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
const url = __ENV.URL ?? (gateway ? "http://127.0.0.1:53100" : "http://127.0.0.1:53400");

export const options = {
  summaryTrendStats: ["count", "med", "p(95)", "p(99)"],
  scenarios: {
    chat: {
      executor: "constant-arrival-rate",
      rate,
      timeUnit: "1s",
      duration,
      preAllocatedVUs: Number(__ENV.VUS ?? Math.max(96, Math.min(512, Math.ceil(rate * 0.4)))),
      gracefulStop: "6s",
    },
  },
};

const body = JSON.stringify({
  model: "demo",
  temperature: 0.5,
  max_tokens: 32,
  messages: [{ role: "user", content: "What is the weather in Paris?" }],
  tools: [{
    type: "function",
    function: {
      name: "weather",
      description: "Look up local weather",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    },
  }],
});
const headers = {
  "Content-Type": "application/json",
  ...(gateway ? { Authorization: `Bearer ${__ENV.GATEWAY_KEY}` } : {}),
};

export function setup() {
  if (gateway && !__ENV.GATEWAY_KEY) { throw new Error("Set GATEWAY_KEY to a local benchmark key"); }
}

export default function () {
  const response = http.post(url + "/v1/chat/completions", body, { headers, timeout: "4s" });
  const ok = response.status === 200 && (gateway
    ? response.body.includes('"tool_calls"')
    : response.body.includes("<weather>"));
  const serverTiming = /^auth;dur=([\d.]+), translate;dur=([\d.]+), quota;dur=([\d.]+), upstream;dur=([\d.]+)$/
    .exec(response.headers["Server-Timing"] ?? "");
  invalid.add(!ok || (gateway && !serverTiming));
  if (!ok) { return; }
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
  const report = JSON.stringify({ target: gateway ? "gateway" : "mock", rate, duration, ...data }, null, 2);
  return { [__ENV.REPORT ?? ".cache/k6-report.json"]: report + "\n", stdout: `${gateway ? "gateway" : "mock"} ${rate}/s: ${data.metrics.successful_completions?.values.count ?? 0} valid completions, ${data.metrics.dropped_iterations?.values.count ?? 0} dropped iterations\n` };
}
