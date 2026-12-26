import { createHash } from "node:crypto";

import { allowedFields } from "./chatFields.js";
import {
  GatewayError,
  isChatResponse,
  type ProviderResult,
  type ProviderRouter,
} from "./provider.js";
import { asObject, noUsage, type TokenUsage } from "./providerStream.js";

import type { ReplyCache } from "./cache.js";
import type { ManagedChat } from "./chatContext.js";
import type { GatewayKey } from "./identity.js";
import type { Quota } from "./quota.js";
import type {
  GatewaySettings,
  ProviderFormat,
  ProviderSettings,
  RouteTarget,
} from "./settings.js";
import type { Telemetry } from "./telemetry.js";
import type { Context } from "@opentelemetry/api";
import type { Request } from "express";

export interface ChatAccounting {
  usage: TokenUsage;
  provider: string;
  upstreamMs: number;
  authMs: number;
  translationMs: number;
  quotaMs: number;
  reservation: number;
  streamFailed: boolean;
}

export function newChatAccounting(): ChatAccounting {
  return {
    usage: noUsage(),
    provider: "none",
    upstreamMs: 0,
    authMs: 0,
    translationMs: 0,
    quotaMs: 0,
    reservation: 0,
    streamFailed: false,
  };
}

function limit(value: unknown, max?: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    (max !== undefined && value > max)
  ) {
    const range = max === undefined ? "of at least 1" : `in [1, ${max}]`;
    throw new GatewayError(400, `Completion limit must be an integer ${range}`);
  }
  return value;
}

function completionOptions(
  body: Record<string, unknown>,
  settings: GatewaySettings,
): { max: number; n: number; modern: boolean } {
  const legacy = body["max_tokens"];
  const modern = body["max_completion_tokens"];
  const ollama = asObject(body["options"])["num_predict"];
  const specified = [legacy, modern, ollama].filter(
    (value) => value !== undefined,
  );
  if (specified.length > 1) {
    throw new GatewayError(400, "Specify one completion token limit");
  }
  // Coding agents ask for as much as their model can write, on every request.
  const max = Math.min(
    limit(specified.length ? specified[0] : settings.defaultCompletionTokens),
    settings.maxCompletionTokens,
  );
  const n = limit(body["n"] === undefined ? 1 : body["n"], 8);
  return { max, n, modern: modern !== undefined };
}

function providerPayload(
  translated: unknown,
  provider: ProviderSettings,
  model: string,
  options: ReturnType<typeof completionOptions> & { stream: boolean },
): string {
  const { stream } = options;
  const body = asObject(translated);
  const fields: Record<string, unknown> = {
    ...(provider.format === "openai"
      ? allowedFields(body, provider.extraFields)
      : body),
    model,
    stream,
  };
  if (provider.format === "ollama") {
    fields["options"] = {
      ...asObject(fields["options"]),
      num_predict: options.max,
    };
  } else {
    fields[options.modern ? "max_completion_tokens" : "max_tokens"] =
      options.max;
    if (options.n > 1) {
      fields["n"] = options.n;
    }
    if (stream && provider.streamUsage) {
      fields["stream_options"] = {
        ...asObject(fields["stream_options"]),
        include_usage: true,
      };
    }
  }
  return JSON.stringify(fields);
}

export async function admit(
  quota: Quota,
  key: GatewayKey,
  cost: number,
): Promise<void> {
  let wait = 0;
  try {
    wait = await quota.admit(key.id, key.rpm, key.tpm, cost);
  } catch {
    throw new GatewayError(503, "Rate limiter unavailable");
  }
  if (wait) {
    throw new GatewayError(
      429,
      cost > key.tpm
        ? "Request exceeds the key token capacity"
        : "Rate limit exceeded",
      wait,
    );
  }
}

export interface ChatServices {
  quota: Quota;
  cache: ReplyCache;
  router: ProviderRouter;
  settings: GatewaySettings;
  telemetry: Telemetry;
}

interface ChatRequest {
  req: Request;
  key: GatewayKey;
  targets: RouteTarget[];
  signal: AbortSignal;
  ctx: Context;
  accounting: ChatAccounting;
}

async function readCache(
  cache: ReplyCache,
  telemetry: Telemetry,
  key: string,
): Promise<ProviderResult | undefined> {
  try {
    const entry = await cache.read(key);
    if (entry) {
      const value = asObject(JSON.parse(entry));
      if (
        (value["format"] === "openai" || value["format"] === "ollama") &&
        isChatResponse(value["body"], value["format"])
      ) {
        telemetry.cache.inc({ outcome: "hit" });
        return { format: value["format"], body: value["body"] };
      }
      telemetry.cache.inc({ outcome: "error" });
      return undefined;
    }
    telemetry.cache.inc({ outcome: "miss" });
  } catch {
    telemetry.cache.inc({ outcome: "error" });
  }
  return undefined;
}

async function writeCache(
  { cache, telemetry, settings }: ChatServices,
  key: string,
  result: ProviderResult,
): Promise<void> {
  const value = JSON.stringify(result);
  if (Buffer.byteLength(value) > 256 * 1024) {
    return;
  }
  try {
    if (!(await cache.store(key, value, settings.cacheTtlSeconds))) {
      telemetry.cache.inc({ outcome: "full" });
    }
  } catch {
    telemetry.cache.inc({ outcome: "error" });
  }
}

async function prepareBodies(
  translate: Parameters<ManagedChat["dispatch"]>[0],
  settings: GatewaySettings,
  targets: RouteTarget[],
  options: ReturnType<typeof completionOptions> & { stream: boolean },
): Promise<{ bodies: Map<string, string>; cost: number }> {
  const translations = new Map<ProviderFormat, unknown>();
  const bodies = new Map<string, string>();
  let promptEstimate = 0;
  for (const target of targets) {
    const provider = settings.providers.get(target.provider);
    if (!provider) {
      throw new Error("Incomplete route");
    }
    if (!translations.has(provider.format)) {
      translations.set(provider.format, await translate(provider.format));
    }
    const payload = providerPayload(
      translations.get(provider.format),
      provider,
      target.model,
      options,
    );
    bodies.set(target.provider, payload);
    promptEstimate = Math.max(promptEstimate, Buffer.byteLength(payload));
  }
  return { bodies, cost: promptEstimate + options.max * options.n };
}

function streamError(accounting: ChatAccounting): ManagedChat["streamError"] {
  return (res, format) => {
    accounting.streamFailed = true;
    if (res.destroyed || res.writableEnded) {
      return;
    }
    const error = {
      message: "Provider stream ended before completion",
      type: "upstream_error",
    };
    if (!res.headersSent) {
      res.status(502).type("application/json").json({ error });
    } else if (format === "openai") {
      res.end(`data: ${JSON.stringify({ error })}\n\n`);
    } else {
      res.end(JSON.stringify({ error: error.message }) + "\n");
    }
  };
}

function exactCacheKey(
  request: ChatRequest,
  settings: GatewaySettings,
  material: string,
  bodies: Map<string, string>,
): string {
  const urls = request.targets.map(
    (target) => settings.providers.get(target.provider)?.url,
  );
  const bytes = JSON.stringify([
    request.key.tenantId,
    request.req.path,
    material,
    [...bodies],
    urls,
  ]);
  return "tb:cache:v1:" + createHash("sha256").update(bytes).digest("hex");
}

async function dispatchPrepared(
  services: ChatServices,
  request: ChatRequest,
  {
    bodies,
    material,
    stream,
  }: {
    bodies: Map<string, string>;
    material: string | undefined;
    stream: boolean;
  },
): Promise<ProviderResult> {
  const { cache, router, settings, telemetry } = services;
  const { targets, signal, ctx, accounting } = request;
  const cacheKey =
    material === undefined
      ? undefined
      : exactCacheKey(request, settings, material, bodies);
  if (cacheKey) {
    const hit = await readCache(cache, telemetry, cacheKey);
    if (hit) {
      accounting.provider = "cache";
      accounting.usage = { promptTokens: 0, completionTokens: 0 };
      return hit;
    }
  }

  const result = await router.dispatch(targets, bodies, {
    stream,
    signal,
    ctx,
    providerSelected: (id) => {
      accounting.provider = id;
    },
    receivedUsage: (usage) => {
      accounting.usage = usage;
    },
    upstreamMs: (elapsed) => {
      accounting.upstreamMs += elapsed;
    },
    streamFailed: () => {
      accounting.streamFailed = true;
    },
  });
  if (cacheKey) {
    await writeCache(services, cacheKey, result);
  }
  return result;
}

export function createManagedChat(
  services: ChatServices,
  request: ChatRequest,
): ManagedChat {
  const { settings, quota } = services;
  const { req, key, targets, accounting } = request;
  const raw = asObject(req.body);
  const stream = raw["stream"] === true;
  const options = { ...completionOptions(raw, settings), stream };
  const temperature =
    req.path === "/api/chat"
      ? asObject(raw["options"])["temperature"]
      : raw["temperature"];
  const cacheMaterial =
    settings.cacheTtlSeconds && !stream && temperature === 0
      ? JSON.stringify(raw)
      : undefined;
  return {
    async dispatch(translate) {
      const start = performance.now();
      const { bodies, cost } = await prepareBodies(
        translate,
        settings,
        targets,
        options,
      );
      const beforeQuota = performance.now();
      accounting.translationMs = beforeQuota - start;
      await admit(quota, key, cost);
      accounting.quotaMs = performance.now() - beforeQuota;
      accounting.reservation = cost;

      return dispatchPrepared(services, request, {
        bodies,
        material: cacheMaterial,
        stream,
      });
    },
    serverTiming: () =>
      [
        ["auth", accounting.authMs],
        ["translate", accounting.translationMs],
        ["quota", accounting.quotaMs],
        ["upstream", accounting.upstreamMs],
      ]
        .map(([name, ms]) => `${name};dur=${Number(ms).toFixed(3)}`)
        .join(", "),
    streamError: streamError(accounting),
  };
}
