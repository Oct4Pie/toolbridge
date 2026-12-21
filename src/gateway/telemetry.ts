import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  NodeTracerProvider,
} from "@opentelemetry/sdk-trace-node";
import { Counter, Gauge, Histogram, Registry } from "prom-client";

import type { BreakerState } from "./breaker.js";

export class Telemetry {
  readonly registry = new Registry();
  readonly requests = new Counter({
    name: "toolbridge_gateway_requests_total",
    help: "Gateway requests by operation and final status",
    labelNames: ["operation", "status"] as const,
    registers: [this.registry],
  });
  readonly latency = new Histogram({
    name: "toolbridge_gateway_request_duration_seconds",
    help: "Gateway request duration including upstream",
    labelNames: ["operation"] as const,
    buckets: [
      0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15,
      60,
    ],
    registers: [this.registry],
  });
  readonly providerCalls = new Counter({
    name: "toolbridge_gateway_provider_attempts_total",
    help: "Upstream attempts by configured provider and outcome",
    labelNames: ["provider", "outcome"] as const,
    registers: [this.registry],
  });
  readonly cache = new Counter({
    name: "toolbridge_gateway_cache_total",
    help: "Cache lookups and errors",
    labelNames: ["outcome"] as const,
    registers: [this.registry],
  });
  readonly usageWrites = new Counter({
    name: "toolbridge_gateway_usage_writes_total",
    help: "Usage write outcomes",
    labelNames: ["outcome"] as const,
    registers: [this.registry],
  });
  readonly quotaOverages = new Counter({
    name: "toolbridge_gateway_quota_overages_total",
    help: "Reported usage exceeded reservation",
    labelNames: ["outcome"] as const,
    registers: [this.registry],
  });
  private readonly breakers = new Gauge({
    name: "toolbridge_gateway_breaker_state",
    help: "Provider breaker state (0 closed, 1 open, 2 half-open)",
    labelNames: ["provider"] as const,
    registers: [this.registry],
  });

  breaker(provider: string, state: BreakerState): void {
    this.breakers.set(
      { provider },
      { closed: 0, open: 1, half_open: 2 }[state],
    );
  }
}

export function structuredLog(
  event: string,
  fields: Record<string, unknown>,
): void {
  process.stdout.write(
    JSON.stringify({ time: new Date().toISOString(), event, ...fields }) + "\n",
  );
}

export function startTracing(): NodeTracerProvider {
  const endpoint = process.env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"];
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": "toolbridge-gateway" }),
    spanProcessors: endpoint
      ? [
          new BatchSpanProcessor(
            new OTLPTraceExporter({ url: endpoint, timeoutMillis: 2000 }),
          ),
        ]
      : [],
  });
  provider.register({ contextManager: new AsyncLocalStorageContextManager() });
  return provider;
}

export function requestTrace(
  operation: string,
  requestId: string,
  headers: Record<string, unknown>,
): { span: Span; ctx: Context } {
  const incoming = propagation.extract(ROOT_CONTEXT, headers);
  const span = trace.getTracer("toolbridge").startSpan(
    operation,
    {
      kind: SpanKind.SERVER,
      attributes: { "toolbridge.request_id": requestId },
    },
    incoming,
  );
  return { span, ctx: trace.setSpan(incoming, span) };
}

export function providerTrace(
  provider: string,
  requestContext: Context,
): { span: Span; headers: Record<string, string> } {
  const span = trace.getTracer("toolbridge").startSpan(
    "provider.chat",
    {
      kind: SpanKind.CLIENT,
      attributes: { "toolbridge.provider": provider },
    },
    requestContext,
  );
  const headers: Record<string, string> = {};
  propagation.inject(trace.setSpan(context.active(), span), headers);
  return { span, headers };
}

export function endSpan(span: Span, status: number): void {
  span.setAttribute("http.response.status_code", status);
  if (status >= 400) {
    span.setStatus({ code: SpanStatusCode.ERROR });
  }
  span.end();
}
