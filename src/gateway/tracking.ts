import { randomUUID } from "node:crypto";

import { newChatAccounting, type ChatAccounting } from "./chat.js";
import {
  endSpan,
  requestTrace,
  structuredLog,
  type Telemetry,
} from "./telemetry.js";

import type { GatewayKey } from "./identity.js";
import type { Quota } from "./quota.js";
import type { UsageEvent, UsageStore } from "./usage.js";
import type { RequestHandler, Response } from "express";

function finalStatus(res: Response, accounting: ChatAccounting): number {
  if (!res.writableFinished) {
    return 499;
  }
  return accounting.streamFailed ? 502 : res.statusCode;
}

export class RequestTracker {
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly telemetry: Telemetry,
    private readonly usage: UsageStore,
    private readonly quota: Quota,
  ) {}

  middleware(
    operation: "chat" | "usage" | "models" | "count_tokens",
  ): RequestHandler {
    return (req, res, next) => {
      const start = performance.now();
      const startedAt = new Date().toISOString();
      const requestId = randomUUID();
      const { span, ctx } = requestTrace(operation, requestId, req.headers);
      const controller = new AbortController();
      const accounting = newChatAccounting();
      res.locals["gatewayAccounting"] = accounting;
      res.locals["gatewaySignal"] = controller.signal;
      res.locals["gatewayContext"] = ctx;
      res.setHeader("X-Request-Id", requestId);

      const finalize = (): void => {
        res.removeListener("finish", finalize);
        res.removeListener("close", finalize);
        if (!res.writableFinished) {
          controller.abort();
        }
        const status = finalStatus(res, accounting);
        const latencyMs = performance.now() - start;
        const key = res.locals["gatewayKey"] as GatewayKey | undefined;
        endSpan(span, status);
        this.telemetry.requests.inc({ operation, status: String(status) });
        this.telemetry.latency.observe({ operation }, latencyMs / 1000);
        structuredLog("gateway_request", {
          request_id: requestId,
          trace_id: span.spanContext().traceId,
          operation,
          tenant_id: key?.tenantId,
          provider: accounting.provider,
          status,
          latency_ms: latencyMs,
        });
        if (key && operation === "chat") {
          this.account(key, accounting, {
            requestId,
            startedAt,
            status,
            latencyMs,
          });
        }
      };
      res.once("finish", finalize);
      res.once("close", finalize);
      next();
    };
  }

  private account(
    key: GatewayKey,
    accounting: ChatAccounting,
    event: Pick<UsageEvent, "requestId" | "startedAt" | "status" | "latencyMs">,
  ): void {
    const { promptTokens, completionTokens } = accounting.usage;
    const extra =
      (promptTokens ?? 0) + (completionTokens ?? 0) - accounting.reservation;
    if (extra > 0 && accounting.reservation > 0) {
      const debit = this.quota.accountOverage(key.id, key.rpm, key.tpm, extra);
      this.track(
        debit,
        this.telemetry.quotaOverages,
        "quota_overage_failed",
        event.requestId,
      );
    }
    if (this.pending.size >= 256) {
      this.telemetry.usageWrites.inc({ outcome: "overloaded" });
      structuredLog("usage_write_overloaded", { request_id: event.requestId });
      return;
    }
    const write = this.usage.record({
      ...event,
      promptTokens,
      completionTokens,
      tenantId: key.tenantId,
      provider: accounting.provider,
    });
    this.track(
      write,
      this.telemetry.usageWrites,
      "usage_write_failed",
      event.requestId,
    );
  }

  private track(
    task: Promise<void>,
    metric: Telemetry["usageWrites"],
    logEvent: string,
    requestId: string,
  ): void {
    const tracked = task
      .then(
        () => metric.inc({ outcome: "ok" }),
        () => {
          metric.inc({ outcome: "error" });
          return structuredLog(logEvent, { request_id: requestId });
        },
      )
      .finally(() => {
        this.pending.delete(tracked);
      });
    this.pending.add(tracked);
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.pending);
  }
}
