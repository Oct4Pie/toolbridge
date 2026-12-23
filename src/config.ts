import "dotenv/config";
import { readFileSync } from "fs";
import { join } from "path";

import { createLogger } from "./logging/configLogger.js";
import { resolveOpenAIChatUrl } from "./utils/url/chatUrl.js";

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

interface ToolBridgeConfig {
  server: {
    defaultHost: string;
    defaultPort: string;
    servingMode: "openai" | "ollama";
    defaultDebugMode: boolean;
  };
  backends: {
    defaultMode: "openai" | "ollama";
    defaultChatPath: string;
    modelsPath?: string;
    defaultBaseUrls?: {
      openai?: string;
      ollama?: string;
    };
    ollama: {
      defaultContextLength: number;
      defaultUrl: string;
    };
  };
  tools: {
    passTools: boolean;
    enableReinjection: boolean;
    reinjectionMessageCount: number;
    reinjectionTokenCount: number;
    reinjectionType: "system" | "user";
    maxIterations: number;
  };
  media: {
    policy: "pass" | "strip";
  };
  performance: {
    maxBufferSize: number;
    connectionTimeout: number;
    maxStreamBufferSize: number;
    streamConnectionTimeout: number;
    maxToolCallBufferSize: number;
  };
  headers: {
    httpReferer: string;
    xTitle: string;
  };

  validation: {
    placeholders: {
      apiKey: string;
    };
  };
  testing?: {
    models?: {
      openai?: string;
      ollama?: string;
    };
  };
}

const DEFAULT_CONFIG: ToolBridgeConfig = {
  server: {
    defaultHost: "0.0.0.0",
    defaultPort: "3100",
    servingMode: "openai",
    defaultDebugMode: false,
  },
  backends: {
    defaultMode: "openai",
    defaultChatPath: "/chat/completions",
    defaultBaseUrls: {
      openai: "https://api.openai.com/v1",
      ollama: "http://localhost:11434",
    },
    ollama: {
      defaultContextLength: 32768,
      defaultUrl: "http://localhost:11434",
    },
  },
  tools: {
    passTools: false,
    enableReinjection: true,
    reinjectionMessageCount: 10,
    reinjectionTokenCount: 3000,
    reinjectionType: "system",
    maxIterations: 5,
  },
  media: {
    policy: "pass",
  },
  performance: {
    maxBufferSize: 1024 * 1024,
    connectionTimeout: 120_000,
    maxStreamBufferSize: 1024 * 1024,
    streamConnectionTimeout: 120_000,

    maxToolCallBufferSize: 10 * 1024,
  },
  headers: {
    httpReferer: "https://github.com/Oct4Pie/toolbridge",
    xTitle: "toolbridge",
  },

  validation: {
    placeholders: {
      apiKey: "YOUR_API_KEY_HERE",
    },
  },
  testing: {
    models: {
      openai: "gpt-4o",
      ollama: "llama3.2:1b",
    },
  },
};

function getEnv(key: string): string | undefined {
  const value = process.env[key];
  if (value === undefined || value === "") {
    return undefined;
  }
  return value;
}

function coalesceEnv(...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = getEnv(key);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function loadConfigFromFile(): DeepPartial<ToolBridgeConfig> | null {
  const configPath = join(process.cwd(), "config.json");
  let configFile: string;
  try {
    configFile = readFileSync(configPath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      console.warn(`[CONFIG] ${configPath} not found. Using defaults.`);
      return null;
    }
    throw new Error(
      `Cannot read ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    // Notepad and some other Windows editors save UTF-8 with a byte order mark.
    return JSON.parse(
      configFile.replace(/^\uFEFF/, ""),
    ) as DeepPartial<ToolBridgeConfig>;
  } catch (error: unknown) {
    throw new Error(
      `Invalid JSON in ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const loadedConfig = loadConfigFromFile();
const CONFIG_FILE_FOUND = loadedConfig !== null;
const fileConfig = loadedConfig ?? {};

const debugMode =
  fileConfig.server?.defaultDebugMode ?? DEFAULT_CONFIG.server.defaultDebugMode;
const logger = createLogger(debugMode);

const fileBaseUrls = fileConfig.backends?.defaultBaseUrls;
const defaultBaseUrlsConfig = DEFAULT_CONFIG.backends.defaultBaseUrls;
const resolvedBaseUrls: ToolBridgeConfig["backends"]["defaultBaseUrls"] = {};
const resolvedTestingModels: NonNullable<
  NonNullable<ToolBridgeConfig["testing"]>["models"]
> = {};

if (fileBaseUrls?.openai !== undefined) {
  resolvedBaseUrls.openai = fileBaseUrls.openai;
} else if (defaultBaseUrlsConfig?.openai !== undefined) {
  resolvedBaseUrls.openai = defaultBaseUrlsConfig.openai;
}

if (fileBaseUrls?.ollama !== undefined) {
  resolvedBaseUrls.ollama = fileBaseUrls.ollama;
} else if (defaultBaseUrlsConfig?.ollama !== undefined) {
  resolvedBaseUrls.ollama = defaultBaseUrlsConfig.ollama;
}

const fileTestingModels = fileConfig.testing?.models;
const defaultTestingModels = DEFAULT_CONFIG.testing?.models;

if (fileTestingModels?.openai !== undefined) {
  resolvedTestingModels.openai = fileTestingModels.openai;
} else if (defaultTestingModels?.openai !== undefined) {
  resolvedTestingModels.openai = defaultTestingModels.openai;
}

if (fileTestingModels?.ollama !== undefined) {
  resolvedTestingModels.ollama = fileTestingModels.ollama;
} else if (defaultTestingModels?.ollama !== undefined) {
  resolvedTestingModels.ollama = defaultTestingModels.ollama;
}

export const config: ToolBridgeConfig = {
  backends: {
    defaultMode:
      fileConfig.backends?.defaultMode ?? DEFAULT_CONFIG.backends.defaultMode,
    defaultChatPath:
      fileConfig.backends?.defaultChatPath ??
      DEFAULT_CONFIG.backends.defaultChatPath,
    ...(fileConfig.backends?.modelsPath !== undefined && {
      modelsPath: fileConfig.backends.modelsPath,
    }),
    defaultBaseUrls: resolvedBaseUrls,
    ollama: {
      defaultContextLength:
        fileConfig.backends?.ollama?.defaultContextLength ??
        DEFAULT_CONFIG.backends.ollama.defaultContextLength,
      defaultUrl:
        fileConfig.backends?.ollama?.defaultUrl ??
        DEFAULT_CONFIG.backends.ollama.defaultUrl,
    },
  },
  server: {
    defaultHost:
      fileConfig.server?.defaultHost ?? DEFAULT_CONFIG.server.defaultHost,
    defaultPort:
      fileConfig.server?.defaultPort ?? DEFAULT_CONFIG.server.defaultPort,
    servingMode:
      fileConfig.server?.servingMode ?? DEFAULT_CONFIG.server.servingMode,
    defaultDebugMode:
      fileConfig.server?.defaultDebugMode ??
      DEFAULT_CONFIG.server.defaultDebugMode,
  },
  tools: {
    passTools: fileConfig.tools?.passTools ?? DEFAULT_CONFIG.tools.passTools,
    enableReinjection:
      fileConfig.tools?.enableReinjection ??
      DEFAULT_CONFIG.tools.enableReinjection,
    reinjectionMessageCount:
      fileConfig.tools?.reinjectionMessageCount ??
      DEFAULT_CONFIG.tools.reinjectionMessageCount,
    reinjectionTokenCount:
      fileConfig.tools?.reinjectionTokenCount ??
      DEFAULT_CONFIG.tools.reinjectionTokenCount,
    reinjectionType:
      fileConfig.tools?.reinjectionType ?? DEFAULT_CONFIG.tools.reinjectionType,
    maxIterations:
      fileConfig.tools?.maxIterations ?? DEFAULT_CONFIG.tools.maxIterations,
  },
  media: {
    policy: fileConfig.media?.policy ?? DEFAULT_CONFIG.media.policy,
  },
  performance: {
    maxBufferSize:
      fileConfig.performance?.maxBufferSize ??
      DEFAULT_CONFIG.performance.maxBufferSize,
    connectionTimeout:
      fileConfig.performance?.connectionTimeout ??
      DEFAULT_CONFIG.performance.connectionTimeout,
    maxStreamBufferSize:
      fileConfig.performance?.maxStreamBufferSize ??
      DEFAULT_CONFIG.performance.maxStreamBufferSize,
    streamConnectionTimeout:
      fileConfig.performance?.streamConnectionTimeout ??
      DEFAULT_CONFIG.performance.streamConnectionTimeout,
    maxToolCallBufferSize:
      fileConfig.performance?.maxToolCallBufferSize ??
      DEFAULT_CONFIG.performance.maxToolCallBufferSize,
  },
  headers: {
    httpReferer:
      fileConfig.headers?.httpReferer ?? DEFAULT_CONFIG.headers.httpReferer,
    xTitle: fileConfig.headers?.xTitle ?? DEFAULT_CONFIG.headers.xTitle,
  },

  validation: {
    placeholders: {
      apiKey:
        fileConfig.validation?.placeholders?.apiKey ??
        DEFAULT_CONFIG.validation.placeholders.apiKey,
    },
  },
  ...(Object.keys(resolvedTestingModels).length > 0
    ? { testing: { models: resolvedTestingModels } }
    : {}),
};

export const PLACEHOLDER_API_KEY = config.validation.placeholders.apiKey;

/**
 * Whether an API key value counts as not set: empty, whitespace, or the
 * placeholder in any letter case (.env.example has it in lowercase).
 */
export function isUnsetApiKey(value: string | undefined): boolean {
  const key = value?.trim() ?? "";
  return key === "" || key.toLowerCase() === PLACEHOLDER_API_KEY.toLowerCase();
}

export const SERVING_MODE = config.server.servingMode.toLowerCase() as
  | "openai"
  | "ollama";
export const PROXY_PORT = Number(
  getEnv("PROXY_PORT") ?? config.server.defaultPort,
);
export const PROXY_HOST = config.server.defaultHost;
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"];

export const BACKEND_MODE = (
  getEnv("BACKEND_MODE") ?? config.backends.defaultMode
).toLowerCase() as "openai" | "ollama";
export const IS_OLLAMA_MODE = BACKEND_MODE === "ollama";
export const IS_OPENAI_MODE = BACKEND_MODE === "openai";

const defaultBackendUrls = config.backends.defaultBaseUrls;
export const OPENAI_BACKEND_URL =
  getEnv("BACKEND_LLM_BASE_URL") ?? defaultBackendUrls?.openai ?? "";
export const OLLAMA_BACKEND_URL =
  getEnv("BACKEND_LLM_BASE_URL") ??
  defaultBackendUrls?.ollama ??
  config.backends.ollama.defaultUrl;

export const BACKEND_LLM_BASE_URL = IS_OLLAMA_MODE
  ? OLLAMA_BACKEND_URL
  : OPENAI_BACKEND_URL;

const BACKEND_LLM_CHAT_PATH = config.backends.defaultChatPath;

export const OLLAMA_DEFAULT_CONTEXT_LENGTH =
  config.backends.ollama.defaultContextLength;

export const OLLAMA_EFFECTIVE_BACKEND_URL = IS_OLLAMA_MODE
  ? BACKEND_LLM_BASE_URL
  : OLLAMA_BACKEND_URL;

const DEBUG_MODE_ENV = getEnv("DEBUG_MODE")?.toLowerCase();
export const DEBUG_MODE =
  process.env["TOOLBRIDGE_GATEWAY"] !== "true" &&
  (DEBUG_MODE_ENV === undefined
    ? config.server.defaultDebugMode
    : DEBUG_MODE_ENV === "true" || DEBUG_MODE_ENV === "1");

const ENV_BACKEND_LLM_API_KEY =
  coalesceEnv(
    "BACKEND_LLM_API_KEY",
    "OPENAI_API_KEY",
    "OpenAI Backend_API_KEY",
  ) ?? "";
export const OLLAMA_API_KEY = getEnv("OLLAMA_API_KEY") ?? "";
export const OPENAI_BACKEND_API_KEY = ENV_BACKEND_LLM_API_KEY;
export const BACKEND_LLM_API_KEY = IS_OLLAMA_MODE
  ? OLLAMA_API_KEY
  : ENV_BACKEND_LLM_API_KEY;

export const TOOLBRIDGE_API_KEYS: string[] = (
  getEnv("TOOLBRIDGE_API_KEYS") ?? ""
)
  .split(",")
  .map((key) => key.trim())
  .filter((key) => key.length > 0);

const OLLAMA_MANAGEMENT_ENV = getEnv(
  "TOOLBRIDGE_OLLAMA_MANAGEMENT",
)?.toLowerCase();
export const OLLAMA_MANAGEMENT_ENABLED =
  OLLAMA_MANAGEMENT_ENV === undefined
    ? TOOLBRIDGE_API_KEYS.length === 0
    : OLLAMA_MANAGEMENT_ENV === "true" || OLLAMA_MANAGEMENT_ENV === "1";

export const MAX_TOOL_ITERATIONS = config.tools.maxIterations;
export function parseBooleanFlag(
  value: string | undefined,
): boolean | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  return undefined;
}

export const PASS_TOOLS =
  parseBooleanFlag(getEnv("TOOLBRIDGE_PASS_TOOLS")) ?? config.tools.passTools;
export const PASS_TOOLS_HEADER = "x-toolbridge-pass-tools";
export const MEDIA_POLICY = String(
  getEnv("TOOLBRIDGE_MEDIA_POLICY") ?? config.media.policy,
).toLowerCase() as "pass" | "strip";
export const ENABLE_TOOL_REINJECTION = config.tools.enableReinjection;
export const TOOL_REINJECTION_MESSAGE_COUNT =
  config.tools.reinjectionMessageCount;
export const TOOL_REINJECTION_TOKEN_COUNT = config.tools.reinjectionTokenCount;
export const TOOL_REINJECTION_TYPE: "system" | "user" =
  config.tools.reinjectionType;

export const MAX_BUFFER_SIZE = config.performance.maxBufferSize;
export const CONNECTION_TIMEOUT = config.performance.connectionTimeout;
export const MAX_STREAM_BUFFER_SIZE = config.performance.maxStreamBufferSize;
export const STREAM_CONNECTION_TIMEOUT =
  config.performance.streamConnectionTimeout;

export const HTTP_REFERER = config.headers.httpReferer;
export const X_TITLE = config.headers.xTitle;

export const OPENAI_API_KEY = getEnv("OPENAI_API_KEY") ?? "";

export const TEST_MODEL = config.testing?.models?.openai ?? "gpt-4o";
export const TEST_MODEL_OPENAI = config.testing?.models?.openai ?? "gpt-4o";
export const TEST_MODEL_OLLAMA =
  config.testing?.models?.ollama ?? "qwen3:latest";

const sanitizedBackendBaseUrl = BACKEND_LLM_BASE_URL.replace(/\/+$/, "");
const normalizedChatPath = BACKEND_LLM_CHAT_PATH.startsWith("/")
  ? BACKEND_LLM_CHAT_PATH
  : `/${BACKEND_LLM_CHAT_PATH}`;
export const OPENAI_CHAT_URL = resolveOpenAIChatUrl(
  OPENAI_BACKEND_URL,
  BACKEND_LLM_CHAT_PATH,
);
export const CHAT_COMPLETIONS_FULL_URL = IS_OLLAMA_MODE
  ? sanitizedBackendBaseUrl === ""
    ? ""
    : `${sanitizedBackendBaseUrl}${normalizedChatPath}`
  : OPENAI_CHAT_URL;

export function validateConfig(): void {
  const errors: string[] = [];

  const validServingModes = ["openai", "ollama"];
  if (!validServingModes.includes(SERVING_MODE)) {
    errors.push(
      `SERVING_MODE must be one of: ${validServingModes.join(", ")}. Got: ${SERVING_MODE}. Auto-detection is not supported.`,
    );
  }

  const validBackendModes = ["openai", "ollama"];
  if (!validBackendModes.includes(BACKEND_MODE)) {
    errors.push(
      `BACKEND_MODE must be one of: ${validBackendModes.join(", ")}. Got: ${BACKEND_MODE}. Backend mode MUST be explicitly set by the user, never 'auto'.`,
    );
  }

  if (!["pass", "strip"].includes(MEDIA_POLICY)) {
    errors.push(
      `media.policy must be "pass" or "strip". Got: ${MEDIA_POLICY}. Set it in config.json or TOOLBRIDGE_MEDIA_POLICY.`,
    );
  }

  if (BACKEND_LLM_BASE_URL === "") {
    errors.push(
      "BACKEND_LLM_BASE_URL is required. Configure backends.defaultBaseUrls in config.json",
    );
  }

  if (!IS_OLLAMA_MODE) {
    if (isUnsetApiKey(BACKEND_LLM_API_KEY)) {
      errors.push(
        "BACKEND_LLM_API_KEY is required for OpenAI-compatible backends (set in .env)",
      );
    }
  }

  if (Number.isNaN(PROXY_PORT) || PROXY_PORT < 1 || PROXY_PORT > 65_535) {
    errors.push("PROXY_PORT must be a valid port number between 1 and 65535");
  }

  if (!CONFIG_FILE_FOUND && getEnv("BACKEND_LLM_BASE_URL") === undefined) {
    errors.push(
      "config.json not found: set BACKEND_LLM_BASE_URL so the backend key is not sent to a default URL",
    );
  }

  if (TOOLBRIDGE_API_KEYS.some((key) => key.length < 16)) {
    errors.push("TOOLBRIDGE_API_KEYS entries must be at least 16 characters");
  }

  if (
    TOOLBRIDGE_API_KEYS.length === 0 &&
    !LOOPBACK_HOSTS.includes(PROXY_HOST) &&
    process.env["NODE_ENV"] === "production" &&
    getEnv("TOOLBRIDGE_ALLOW_UNAUTHENTICATED")?.toLowerCase() !== "true"
  ) {
    errors.push(
      `TOOLBRIDGE_API_KEYS is required in production when listening on ${PROXY_HOST}. ` +
        "Set it, bind to 127.0.0.1, or set TOOLBRIDGE_ALLOW_UNAUTHENTICATED=true if an upstream gateway authenticates clients.",
    );
  }

  if (errors.length > 0) {
    const errorMessage = `Configuration validation failed:\n${errors.map((error) => `- ${error}`).join("\n")}`;
    logger.error(errorMessage);
    throw new Error(errorMessage);
  }

  logger.info("ToolBridge configuration:");
  logger.info(
    `  Serving Mode: ${SERVING_MODE.toUpperCase()} (clients use ${SERVING_MODE.toUpperCase()} API format)`,
  );
  logger.info(
    `  Backend Mode: ${BACKEND_MODE.toUpperCase()} (connecting to ${BACKEND_MODE.toUpperCase()} provider)`,
  );
  logger.info(`  Backend URL: ${BACKEND_LLM_BASE_URL}`);
  logger.info(`  Proxy: ${PROXY_HOST}:${PROXY_PORT}`);
  logger.info(
    `  Tool Configuration: Pass Tools=${PASS_TOOLS}, Reinjection=${ENABLE_TOOL_REINJECTION}`,
  );
  logger.info(
    `  Client Auth: ${TOOLBRIDGE_API_KEYS.length > 0 ? `ENABLED (${TOOLBRIDGE_API_KEYS.length} key(s))` : "DISABLED"}`,
  );
  if (
    TOOLBRIDGE_API_KEYS.length === 0 &&
    !LOOPBACK_HOSTS.includes(PROXY_HOST)
  ) {
    logger.warn(
      `  WARNING: listening on ${PROXY_HOST} without TOOLBRIDGE_API_KEYS. Anyone who can reach this port can use the backend API key.`,
    );
  }
}
