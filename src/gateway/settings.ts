export type ProviderFormat = "openai" | "ollama";

export interface ProviderSettings {
  id: string;
  url: string;
  format: ProviderFormat;
  apiKey?: string;
  timeoutMs: number;
  streamIdleMs: number;
  streamUsage: boolean;
  /** Request fields to pass on besides the usual ones. */
  extraFields: string[];
  retries: number;
}

export interface RouteTarget {
  provider: string;
  model: string;
}

export interface GatewaySettings {
  databaseUrl: string;
  redisUrl: string;
  dynamoEndpoint: string | undefined;
  metricsToken?: string | undefined;
  region: string;
  usageTable: string;
  retentionDays: number;
  cacheTtlSeconds: number;
  defaultCompletionTokens: number;
  maxCompletionTokens: number;
  breakerThreshold: number;
  breakerCooldownMs: number;
  providers: Map<string, ProviderSettings>;
  models: Map<string, RouteTarget[]>;
}

type Env = Record<string, string | undefined>;

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected an object in GATEWAY_ROUTES_JSON");
  }
  return value as Record<string, unknown>;
}

function integer(
  value: unknown,
  fallback: number,
  [min, max]: [number, number],
  name: string,
): number {
  const number = Number(value ?? fallback);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be an integer in [${min}, ${max}]`);
  }
  return number;
}

function required(env: Env, name: string): string {
  const value = env[name];
  if (!value?.trim()) {
    throw new Error(`Set ${name}`);
  }
  return value;
}

function httpUrl(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw new Error(`Set the HTTP URL for ${name}`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid HTTP URL for ${name}`);
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `Use an HTTP(S) URL without credentials, query or fragment for ${name}`,
    );
  }
  return url.toString();
}

function providerCredential(
  name: unknown,
  env: Env,
  id: string,
): { apiKey?: string } {
  if (name === undefined) {
    return {};
  }
  if (typeof name !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(name)) {
    throw new Error(`Invalid apiKeyEnv for provider ${id}`);
  }
  return { apiKey: required(env, name) };
}

function fieldNames(value: unknown, id: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (
    !Array.isArray(value) ||
    !value.every((name): name is string => typeof name === "string")
  ) {
    throw new Error(`Invalid extraFields for provider ${id}`);
  }
  return value;
}

function loadProviders(
  value: unknown,
  env: Env,
): Map<string, ProviderSettings> {
  const providers = new Map<string, ProviderSettings>();
  for (const [id, raw] of Object.entries(record(value))) {
    if (!/^[\w-]{1,64}$/.test(id) || ["none", "cache"].includes(id)) {
      throw new Error("Invalid provider ID");
    }
    const entry = record(raw);
    const format = entry["format"] ?? "openai";
    if (format !== "openai" && format !== "ollama") {
      throw new Error(`Invalid format for provider ${id}`);
    }
    if (
      entry["streamUsage"] !== undefined &&
      typeof entry["streamUsage"] !== "boolean"
    ) {
      throw new Error(`Invalid streamUsage for provider ${id}`);
    }
    providers.set(id, {
      id,
      url: httpUrl(entry["url"], id),
      format,
      ...providerCredential(entry["apiKeyEnv"], env, id),
      timeoutMs: integer(entry["timeoutMs"], 4000, [10, 120000], "timeoutMs"),
      streamIdleMs: integer(
        entry["streamIdleMs"],
        15000,
        [10, 300000],
        "streamIdleMs",
      ),
      streamUsage: entry["streamUsage"] === true,
      extraFields: fieldNames(entry["extraFields"], id),
      retries: integer(entry["retries"], 1, [0, 3], "retries"),
    });
  }
  return providers;
}

function loadModels(
  value: unknown,
  providers: Map<string, ProviderSettings>,
): Map<string, RouteTarget[]> {
  const models = new Map<string, RouteTarget[]>();
  for (const [alias, list] of Object.entries(record(value))) {
    if (
      !alias.trim() ||
      alias.length > 200 ||
      !Array.isArray(list) ||
      list.length < 1 ||
      list.length > 8
    ) {
      throw new Error("Each model must name 1–8 provider targets");
    }
    const seen = new Set<string>();
    const targets = list.map((raw: unknown) => {
      const target = typeof raw === "string" ? { provider: raw } : record(raw);
      const provider = target["provider"];
      const model = target["model"] ?? alias;
      if (
        typeof provider !== "string" ||
        !providers.has(provider) ||
        seen.has(provider) ||
        typeof model !== "string" ||
        !model.trim() ||
        model.length > 200
      ) {
        throw new Error(`Invalid or duplicate target for model ${alias}`);
      }
      seen.add(provider);
      return { provider, model };
    });
    models.set(alias, targets);
  }
  if (!models.size) {
    throw new Error("Configure at least one routed model");
  }
  return models;
}

export function loadGatewaySettings(env: Env = process.env): GatewaySettings {
  const parsed = record(JSON.parse(required(env, "GATEWAY_ROUTES_JSON")));
  const providers = loadProviders(parsed["providers"], env);
  const models = loadModels(parsed["models"], providers);
  const maxCompletionTokens = integer(
    env["GATEWAY_MAX_COMPLETION_TOKENS"],
    8192,
    [1, 131072],
    "maximum completion tokens",
  );
  return {
    databaseUrl: required(env, "GATEWAY_DATABASE_URL"),
    redisUrl: required(env, "GATEWAY_REDIS_URL"),
    dynamoEndpoint: env["GATEWAY_DYNAMODB_ENDPOINT"]
      ? httpUrl(env["GATEWAY_DYNAMODB_ENDPOINT"], "DynamoDB")
      : undefined,
    metricsToken: env["GATEWAY_METRICS_TOKEN"]?.trim(),
    region: env["AWS_REGION"] ?? "us-east-1",
    usageTable: env["GATEWAY_USAGE_TABLE"] ?? "toolbridge-usage",
    retentionDays: integer(
      env["GATEWAY_USAGE_RETENTION_DAYS"],
      30,
      [1, 365],
      "usage retention",
    ),
    cacheTtlSeconds: integer(
      env["GATEWAY_CACHE_TTL_SECONDS"],
      0,
      [0, 86400],
      "cache TTL",
    ),
    defaultCompletionTokens: integer(
      env["GATEWAY_DEFAULT_COMPLETION_TOKENS"],
      Math.min(4096, maxCompletionTokens),
      [1, maxCompletionTokens],
      "default completion tokens",
    ),
    maxCompletionTokens,
    breakerThreshold: integer(
      env["GATEWAY_BREAKER_THRESHOLD"],
      3,
      [1, 100],
      "breaker threshold",
    ),
    breakerCooldownMs: integer(
      env["GATEWAY_BREAKER_COOLDOWN_MS"],
      10000,
      [10, 600000],
      "breaker cooldown",
    ),
    providers,
    models,
  };
}
