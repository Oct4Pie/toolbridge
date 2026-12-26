import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { sendWithStreamOptions } from "../utils/http/streamOptions.js";

import { CircuitBreaker } from "./breaker.js";
import {
  asObject,
  readBody,
  readUsage,
  trackedStream,
  type TokenUsage,
} from "./providerStream.js";
import { endSpan, providerTrace, type Telemetry } from "./telemetry.js";

import type {
  GatewaySettings,
  ProviderFormat,
  ProviderSettings,
  RouteTarget,
} from "./settings.js";
import type { Context } from "@opentelemetry/api";

export class GatewayError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

interface Call {
  body: string;
  stream: boolean;
  signal: AbortSignal;
  ctx: Context;
  providerSelected: (id: string) => void;
  receivedUsage: (usage: TokenUsage) => void;
  streamFailed: () => void;
  upstreamMs: (elapsed: number) => void;
}

export interface ProviderResult {
  body: unknown;
  format: ProviderFormat;
}

export function isChatResponse(body: unknown, format: ProviderFormat): boolean {
  const payload = asObject(body);
  if (payload["error"]) {
    return false;
  }
  if (format === "ollama") {
    return typeof asObject(payload["message"])["content"] === "string";
  }
  const choices = payload["choices"];
  return (
    Array.isArray(choices) &&
    choices.length > 0 &&
    choices.every((choice: unknown) => {
      const message = asObject(asObject(choice)["message"]);
      return (
        typeof message["content"] === "string" ||
        message["content"] === null ||
        Array.isArray(message["tool_calls"]) ||
        typeof message["refusal"] === "string" ||
        typeof asObject(message["audio"])["id"] === "string"
      );
    })
  );
}

class AttemptFailure extends Error {
  constructor(
    readonly status: number,
    readonly retryable = false,
    /** What the provider said. Never sent to the client. */
    readonly upstreamMessage = "",
  ) {
    super("Upstream request failed");
  }
}

function failureStatus(error: unknown, timedOut: boolean): AttemptFailure {
  if (timedOut) {
    return new AttemptFailure(504);
  }
  if (error instanceof AttemptFailure) {
    return error;
  }
  const cause = error instanceof Error ? error.cause : undefined;
  const code =
    cause && typeof cause === "object" && "code" in cause
      ? cause.code
      : undefined;
  return new AttemptFailure(
    502,
    code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN",
  );
}

function isFailoverStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

async function readJson(
  response: Response,
  format: ProviderFormat,
): Promise<unknown> {
  const body: unknown = JSON.parse(await readBody(response, 16 * 1024 * 1024));
  if (!isChatResponse(body, format)) {
    throw new AttemptFailure(502);
  }
  return body;
}

type Complete = (
  outcome: "answering" | "success" | "failure" | "cancelled",
) => void;

interface SelectedRoute {
  provider: ProviderSettings;
  model: string;
  body: string;
  complete: Complete;
}

interface ProviderPermit {
  deadline: number;
  complete: Complete;
}

function outcomeFor(
  error: unknown,
  signal: AbortSignal,
): Parameters<Complete>[0] {
  if (signal.aborted || !(error instanceof AttemptFailure)) {
    return "cancelled";
  }
  return isFailoverStatus(error.status) ? "failure" : "success";
}

function retryDelay(
  error: unknown,
  attempt: number,
  retries: number,
  deadline: number,
): number {
  if (
    !(error instanceof AttemptFailure) ||
    !error.retryable ||
    attempt >= retries
  ) {
    return 0;
  }
  const wait = Math.floor(Math.random() * (20 * 2 ** attempt)) + 5;
  return performance.now() + wait < deadline ? wait : 0;
}

async function waitBeforeRetry(
  error: unknown,
  wait: number,
  signal: AbortSignal,
): Promise<void> {
  if (!wait) {
    throw error;
  }
  await delay(wait, undefined, { signal });
}

function withoutStreamOptions(call: Call): Call {
  const { stream_options: _, ...body } = asObject(JSON.parse(call.body));
  return { ...call, body: JSON.stringify(body) };
}

async function fetchUpstream(
  provider: ProviderSettings,
  body: string,
  traceHeaders: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  const response = await fetch(provider.url, {
    method: "POST",
    redirect: "manual",
    headers: {
      ...traceHeaders,
      "content-type": "application/json",
      ...(provider.apiKey
        ? { authorization: `Bearer ${provider.apiKey}` }
        : {}),
    },
    body,
    signal,
  });
  if (!response.ok) {
    const { status } = response;
    if (status === 400 || status === 422) {
      const message = await readBody(response, 64 * 1024).catch(() => "");
      throw new AttemptFailure(status, false, message);
    }
    void response.body?.cancel().catch(() => undefined);
    throw new AttemptFailure(status < 400 ? 502 : status);
  }
  return response;
}

interface StreamResultContext {
  call: Call;
  controller: AbortController;
  finish(status: number): void;
  complete: Complete;
}

function streamResult(
  response: Response,
  provider: ProviderSettings,
  stream: StreamResultContext,
): Readable {
  const type = response.headers.get("content-type") ?? "";
  const supported =
    provider.format === "openai"
      ? type.includes("text/event-stream")
      : /(?:ndjson|application\/json)/i.test(type);
  if (!response.body || !supported) {
    void response.body?.cancel().catch(() => undefined);
    throw new AttemptFailure(502);
  }
  let finished = false;
  const finish = (status: number, providerFailed = false): void => {
    if (finished) {
      return;
    }
    finished = true;
    stream.complete(
      providerFailed ? "failure" : status === 200 ? "success" : "cancelled",
    );
    stream.finish(status);
  };
  const output = Readable.from(
    trackedStream(response.body, provider, {
      ...stream,
      finish,
      answering: () => stream.complete("answering"),
    }),
    { objectMode: false },
  );
  // Connection closed before the Readable's generator started.
  output.once("close", () => {
    stream.controller.abort();
    finish(499);
  });
  return output;
}

export class ProviderRouter {
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(
    private readonly settings: GatewaySettings,
    private readonly telemetry: Telemetry,
  ) {
    for (const id of settings.providers.keys()) {
      this.breakers.set(
        id,
        new CircuitBreaker(
          settings.breakerThreshold,
          settings.breakerCooldownMs,
          (state) => telemetry.breaker(id, state),
        ),
      );
    }
  }

  async dispatch(
    targets: RouteTarget[],
    bodies: Map<string, string>,
    call: Omit<Call, "body">,
  ): Promise<ProviderResult> {
    let status = 503;
    for (const target of targets) {
      if (call.signal.aborted) {
        throw new GatewayError(499, "Client disconnected");
      }
      const route = this.pick(target, bodies);
      if (!route) {
        continue;
      }
      call.providerSelected(route.provider.id);
      try {
        return await this.tryProvider(route, { ...call, body: route.body });
      } catch (error) {
        if (!(error instanceof AttemptFailure)) {
          throw error;
        }
        status = error.status;
        if (!isFailoverStatus(status)) {
          throw new GatewayError(status, "Provider rejected the request");
        }
      }
    }
    throw new GatewayError(
      status,
      "No eligible provider completed the request",
    );
  }

  private pick(
    target: RouteTarget,
    bodies: Map<string, string>,
  ): SelectedRoute | undefined {
    const provider = this.settings.providers.get(target.provider);
    const breaker = this.breakers.get(target.provider);
    const body = bodies.get(target.provider);
    if (!provider || !breaker || body === undefined) {
      throw new Error("Incomplete route");
    }
    const complete = breaker.acquire();
    return complete
      ? { provider, model: target.model, body, complete }
      : undefined;
  }

  private async tryProvider(
    { provider, model, complete }: SelectedRoute,
    call: Call,
  ): Promise<ProviderResult> {
    const deadline = performance.now() + provider.timeoutMs;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const permit = { deadline, complete };
          return call.stream
            ? await sendWithStreamOptions(provider.url, model, (withOptions) =>
                this.attempt(
                  provider,
                  withOptions ? call : withoutStreamOptions(call),
                  permit,
                ),
              )
            : await this.attempt(provider, call, permit);
        } catch (error) {
          const wait = retryDelay(error, attempt, provider.retries, deadline);
          await waitBeforeRetry(error, wait, call.signal);
        }
      }
    } catch (error) {
      complete(outcomeFor(error, call.signal));
      if (call.signal.aborted) {
        throw new GatewayError(499, "Client disconnected");
      }
      throw error;
    }
  }

  private async attempt(
    provider: ProviderSettings,
    call: Call,
    permit: ProviderPermit,
  ): Promise<ProviderResult> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.max(1, permit.deadline - performance.now()),
    );
    const signal = AbortSignal.any([call.signal, controller.signal]);
    const { span, headers } = providerTrace(provider.id, call.ctx);
    const start = performance.now();
    const end = (status: number): void => {
      endSpan(span, status);
      this.telemetry.providerCalls.inc({
        provider: provider.id,
        outcome: status === 200 ? "ok" : String(status),
      });
    };
    let streaming = false;
    try {
      const response = await fetchUpstream(
        provider,
        call.body,
        headers,
        signal,
      );
      if (call.stream) {
        const body = streamResult(response, provider, {
          call,
          controller,
          finish: end,
          complete: permit.complete,
        });
        streaming = true;
        return { body, format: provider.format };
      }
      const body = await readJson(response, provider.format);
      call.receivedUsage(readUsage(body, provider.format));
      permit.complete("success");
      end(200);
      return { body, format: provider.format };
    } catch (error) {
      const failure = failureStatus(error, controller.signal.aborted);
      end(call.signal.aborted ? 499 : failure.status);
      throw failure;
    } finally {
      call.upstreamMs(performance.now() - start);
      clearTimeout(timer);
      if (!streaming) {
        controller.abort();
      }
    }
  }
}
