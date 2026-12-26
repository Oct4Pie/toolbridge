import express, {
  type ErrorRequestHandler,
  type RequestHandler,
  type Response,
} from "express";
import { Redis } from "ioredis";

import {
  anthropicErrors,
  countTokensHandler,
  prepareMessages,
} from "../handlers/adapters/messages.js";
import { responsesHandler } from "../handlers/adapters/responses/index.js";
import chatCompletionsHandler from "../handlers/chatHandler.js";
import { createClientAuth, extractClientKey } from "../server/clientAuth.js";
import { canSendError } from "../utils/http/errorResponseHandler.js";

import { ReplyCache } from "./cache.js";
import {
  admit,
  createManagedChat,
  type ChatAccounting,
  type ChatServices,
} from "./chat.js";
import { IdentityStore, type GatewayKey } from "./identity.js";
import { GatewayError, ProviderRouter } from "./provider.js";
import { Quota } from "./quota.js";
import { structuredLog, Telemetry } from "./telemetry.js";
import { RequestTracker } from "./tracking.js";
import { usageDays, UsageStore } from "./usage.js";

import type { GatewaySettings } from "./settings.js";

function keyFrom(res: Response): GatewayKey {
  return res.locals["gatewayKey"] as GatewayKey;
}

function errorResponse(res: Response, status: number, message: string): void {
  res.status(status).json({
    error: {
      message,
      type:
        status === 429
          ? "rate_limit_error"
          : status >= 500
            ? "server_error"
            : "invalid_request_error",
      ...(status === 429 ? { code: "rate_limit_exceeded" } : {}),
      ...(status === 401 ? { code: "invalid_api_key" } : {}),
    },
  });
}

function authenticate(identity: IdentityStore): RequestHandler {
  return async (req, res, next) => {
    const start = performance.now();
    let key: GatewayKey | undefined;
    try {
      key = await identity.authenticate(extractClientKey(req));
    } catch {
      throw new GatewayError(503, "Authentication store unavailable");
    }
    if (!key) {
      errorResponse(res, 401, "Invalid or missing API key");
      return;
    }
    res.locals["gatewayKey"] = key;
    const accounting = res.locals["gatewayAccounting"] as ChatAccounting;
    accounting.authMs = performance.now() - start;
    delete req.headers.authorization;
    delete req.headers["x-api-key"];
    next();
  };
}

function validateChatMessages(
  body: Record<string, unknown>,
  acceptsPrompt: boolean,
): void {
  const messages = body["messages"];
  const prompt = body["prompt"];
  const hasPrompt =
    acceptsPrompt && typeof prompt === "string" && prompt.length > 0;
  const validMessages =
    Array.isArray(messages) &&
    messages.every(
      (entry: unknown) =>
        entry !== null &&
        typeof entry === "object" &&
        "role" in entry &&
        typeof entry.role === "string" &&
        entry.role.length > 0,
    );
  if (
    (!validMessages && messages !== undefined) ||
    (!hasPrompt && (!validMessages || !messages.length))
  ) {
    throw new GatewayError(
      400,
      "Provide messages with a role, or a text prompt on /api/chat",
    );
  }
}

function chat(services: ChatServices): RequestHandler {
  return async (req, res) => {
    const body = req.body as Record<string, unknown> | undefined;
    const model = body?.["model"];
    if (
      !body ||
      typeof model !== "string" ||
      !model.trim() ||
      (body["stream"] !== undefined && typeof body["stream"] !== "boolean")
    ) {
      throw new GatewayError(
        400,
        "Provide a model and, if present, a boolean stream setting",
      );
    }
    const key = keyFrom(res);
    if (!key.models.includes(model)) {
      throw new GatewayError(403, "Model is not allowed for this key");
    }
    const targets = services.settings.models.get(model);
    if (!targets) {
      throw new GatewayError(404, "Model is not routed");
    }
    validateChatMessages(body, req.path === "/api/chat");
    const accounting = res.locals["gatewayAccounting"] as ChatAccounting;
    res.locals["managedChat"] = createManagedChat(services, {
      req,
      key,
      targets,
      accounting,
      ctx: res.locals["gatewayContext"],
      signal: res.locals["gatewaySignal"],
    });
    await chatCompletionsHandler(req, res);
  };
}

function dailyUsage(usage: UsageStore, quota: Quota): RequestHandler {
  return async (req, res) => {
    let days: string[];
    try {
      days = usageDays(req.query["from"], req.query["to"]);
    } catch {
      throw new GatewayError(
        400,
        "Use valid UTC dates (YYYY-MM-DD) covering at most 31 days",
      );
    }
    const key = keyFrom(res);
    await admit(quota, key, 0);
    const data = await usage.daily(key.tenantId, days).catch(() => {
      throw new GatewayError(503, "Usage store unavailable");
    });
    res.json({ tenant_id: key.tenantId, data });
  };
}

const onError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
  if (res.destroyed || res.writableEnded) {
    return;
  }
  if (!canSendError(res)) {
    res.destroy();
    return;
  }
  if (error instanceof GatewayError) {
    if (error.retryAfter) {
      res.setHeader("Retry-After", String(error.retryAfter));
    }
    errorResponse(res, error.status, error.message);
    return;
  }
  const status =
    error && typeof error === "object" && "status" in error
      ? error.status
      : undefined;
  const parserStatus = [400, 413, 415].find((code) => code === status);
  if (parserStatus !== undefined) {
    errorResponse(res, parserStatus, "Invalid request body");
    return;
  }
  structuredLog("gateway_internal_error", {
    request_id: res.getHeader("X-Request-Id"),
  });
  errorResponse(res, 500, "Internal server error");
};

function readiness(
  identity: IdentityStore,
  quota: Quota,
  usage: UsageStore,
): RequestHandler {
  return async (_req, res) => {
    try {
      await Promise.all([identity.ready(), quota.ready(), usage.ready()]);
      res.json({ status: "ready" });
    } catch {
      res.status(503).json({ status: "unavailable" });
    }
  };
}

function messageRoutes(
  app: express.Express,
  tracker: RequestTracker,
  auth: RequestHandler,
  chatRoute: RequestHandler,
): void {
  const json = express.json({ limit: "2mb" });
  app.use("/v1/messages", anthropicErrors);
  app.post(
    "/v1/messages",
    tracker.middleware("chat"),
    auth,
    json,
    prepareMessages,
    chatRoute,
  );
  app.post(
    "/v1/messages/count_tokens",
    tracker.middleware("count_tokens"),
    auth,
    json,
    countTokensHandler,
  );
}

export function createGateway(settings: GatewaySettings): {
  app: express.Express;
  close: () => Promise<void>;
} {
  const identity = new IdentityStore(settings.databaseUrl);
  const redis = new Redis(settings.redisUrl, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout: 750,
    connectTimeout: 1000,
    autoResendUnfulfilledCommands: false,
    connectionName: "toolbridge-gateway",
  });
  redis.on("error", () => structuredLog("redis_connection_error", {}));
  const usage = new UsageStore(
    settings.usageTable,
    settings.retentionDays,
    settings.dynamoEndpoint,
    settings.region,
  );
  const telemetry = new Telemetry();
  const quota = new Quota(redis);
  const router = new ProviderRouter(settings, telemetry);
  const tracker = new RequestTracker(telemetry, usage, quota);
  const cache = new ReplyCache(redis);
  const services = { quota, cache, router, settings, telemetry };
  const auth = authenticate(identity);

  const app = express();
  app.disable("x-powered-by");
  app.enable("case sensitive routing");
  app.enable("strict routing");
  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });
  app.get("/readyz", readiness(identity, quota, usage));
  if (settings.metricsToken) {
    app.get(
      "/metrics",
      createClientAuth([settings.metricsToken]),
      async (_req, res) => {
        res
          .set("Content-Type", telemetry.registry.contentType)
          .send(await telemetry.registry.metrics());
      },
    );
  }
  app.get("/v1/models", tracker.middleware("models"), auth, (_req, res) => {
    const key = keyFrom(res);
    const data = key.models
      .filter((model) => settings.models.has(model))
      .map((id) => ({
        id,
        object: "model",
        created: 0,
        owned_by: "toolbridge",
      }));
    res.json({ object: "list", data });
  });
  app.get(
    "/v1/usage",
    tracker.middleware("usage"),
    auth,
    dailyUsage(usage, quota),
  );
  const chatJson = express.json({ limit: "2mb" });
  const chatRoute = [tracker.middleware("chat"), auth, chatJson];
  app.post(["/v1/chat/completions", "/api/chat"], chatRoute, chat(services));
  app.post("/v1/responses", chatRoute, responsesHandler(chat(services)));
  messageRoutes(app, tracker, auth, chat(services));
  app.use((_req, res) => {
    errorResponse(res, 404, "Endpoint not found");
  });
  app.use(onError);

  return {
    app,
    async close() {
      await tracker.drain();
      redis.disconnect();
      usage.close();
      await identity.close();
    },
  };
}
