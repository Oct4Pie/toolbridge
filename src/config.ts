import "dotenv/config";
import { readFileSync } from "fs";
import { join } from "path";

import { createLogger } from "./logging/configLogger.js";
import { isToolFormat } from "./modelSettings.js";
import { resolveOpenAIChatUrl } from "./utils/url/chatUrl.js";
import { perName, warnUnknownSettings } from "./warnUnknownSettings.js";

import type { ToolFormat } from "./translation/types/index.js";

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
  };
  tools: {
    passTools: boolean;
    toolFormat: ToolFormat;
    askAgain: boolean;
    enableReinjection: boolean;
    reinjectionMessageCount: number;
    reinjectionTokenCount: number;
    reinjectionType: "system" | "user";
  };
  models?: unknown;
  media: {
    policy: "pass" | "strip";
  };
  performance: {
    connectionTimeout: number;
    streamConnectionTimeout: number;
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
    defaultHost: "127.0.0.1",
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
  },
  tools: {
    passTools: false,
    toolFormat: "xml",
    askAgain: false,
    enableReinjection: true,
    reinjectionMessageCount: 10,
    reinjectionTokenCount: 3000,
    reinjectionType: "system",
  },
  media: {
    policy: "pass",
  },
  performance: {
    connectionTimeout: 600_000,
    streamConnectionTimeout: 600_000,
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
  let file: DeepPartial<ToolBridgeConfig>;
  try {
    // Notepad and some other Windows editors save UTF-8 with a byte order mark.
    file = JSON.parse(
      configFile.replace(/^\uFEFF/, ""),
    ) as DeepPartial<ToolBridgeConfig>;
  } catch (error: unknown) {
    throw new Error(
      `Invalid JSON in ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  warnUnknownSettings(configPath, file, {
    ...DEFAULT_CONFIG,
    backends: { ...DEFAULT_CONFIG.backends, modelsPath: "" },
    models: perName(file.models, {
      model: "",
      passTools: true,
      toolFormat: "xml",
    }),
  });
  return file;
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
    toolFormat: fileConfig.tools?.toolFormat ?? DEFAULT_CONFIG.tools.toolFormat,
    askAgain: fileConfig.tools?.askAgain ?? DEFAULT_CONFIG.tools.askAgain,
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
  },
  models: fileConfig.models,
  media: {
    policy: fileConfig.media?.policy ?? DEFAULT_CONFIG.media.policy,
  },
  performance: {
    connectionTimeout:
      fileConfig.performance?.connectionTimeout ??
      DEFAULT_CONFIG.performance.connectionTimeout,
    streamConnectionTimeout:
      fileConfig.performance?.streamConnectionTimeout ??
      DEFAULT_CONFIG.performance.streamConnectionTimeout,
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

/** The key alone, for a value copied from a header as `Bearer <key>`. */
export function bareApiKey(value: string | undefined): string {
  return (value ?? "").trim().replace(/^Bearer(?:\s+|$)/i, "");
}

/**
 * Whether an API key value counts as not set: empty, whitespace, or the
 * placeholder in any letter case (.env.example has it in lowercase).
 */
export function isUnsetApiKey(value: string | undefined): boolean {
  const key = bareApiKey(value);
  return key === "" || key.toLowerCase() === PLACEHOLDER_API_KEY.toLowerCase();
}

export const SERVING_MODE = config.server.servingMode.toLowerCase() as
  "openai" | "ollama";
export const PROXY_PORT = Number(
  getEnv("PROXY_PORT") ?? config.server.defaultPort,
);
export const PROXY_HOST = getEnv("PROXY_HOST") ?? config.server.defaultHost;
export const IS_LOCAL_ONLY = ["127.0.0.1", "localhost", "::1"].includes(
  PROXY_HOST,
);

export const BACKEND_MODE = (
  getEnv("BACKEND_MODE") ?? config.backends.defaultMode
).toLowerCase() as "openai" | "ollama";
export const IS_OLLAMA_MODE = BACKEND_MODE === "ollama";

const defaultBackendUrls = config.backends.defaultBaseUrls;
// Without a config.json nobody chose the default URL, so the key must not go there.
export const OPENAI_BACKEND_URL =
  getEnv("BACKEND_LLM_BASE_URL") ??
  (CONFIG_FILE_FOUND ? defaultBackendUrls?.openai : undefined) ??
  "";
export const OLLAMA_BACKEND_URL =
  getEnv("BACKEND_LLM_BASE_URL") ?? defaultBackendUrls?.ollama ?? "";

export const BACKEND_LLM_BASE_URL = IS_OLLAMA_MODE
  ? OLLAMA_BACKEND_URL
  : OPENAI_BACKEND_URL;

const BACKEND_LLM_CHAT_PATH = config.backends.defaultChatPath;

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
export const ASK_AGAIN =
  parseBooleanFlag(getEnv("TOOLBRIDGE_ASK_AGAIN")) ?? config.tools.askAgain;
export const PASS_TOOLS_HEADER = "x-toolbridge-pass-tools";
export const TOOL_FORMAT = (getEnv("TOOLBRIDGE_TOOL_FORMAT") ??
  config.tools.toolFormat) as ToolFormat;
export const TOOL_FORMAT_HEADER = "x-toolbridge-tool-format";
if (!isToolFormat(TOOL_FORMAT)) {
  throw new Error(
    `The tool format has to be "xml" or "json", not ${JSON.stringify(TOOL_FORMAT)}.`,
  );
}
export const MEDIA_POLICY = String(
  getEnv("TOOLBRIDGE_MEDIA_POLICY") ?? config.media.policy,
).toLowerCase() as "pass" | "strip";
export const ENABLE_TOOL_REINJECTION = config.tools.enableReinjection;
export const TOOL_REINJECTION_MESSAGE_COUNT =
  config.tools.reinjectionMessageCount;
export const TOOL_REINJECTION_TOKEN_COUNT = config.tools.reinjectionTokenCount;
export const TOOL_REINJECTION_TYPE: "system" | "user" =
  config.tools.reinjectionType;

export const CONNECTION_TIMEOUT = config.performance.connectionTimeout;
export const STREAM_CONNECTION_TIMEOUT =
  config.performance.streamConnectionTimeout;

export const HTTP_REFERER = config.headers.httpReferer;
export const X_TITLE = config.headers.xTitle;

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
      "BACKEND_LLM_BASE_URL is required. Set it, or backends.defaultBaseUrls in config.json. For a local Ollama, set BACKEND_MODE=ollama instead.",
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

  if (TOOLBRIDGE_API_KEYS.some((key) => key.length < 16)) {
    errors.push("TOOLBRIDGE_API_KEYS entries must be at least 16 characters");
  }

  if (
    TOOLBRIDGE_API_KEYS.length === 0 &&
    !IS_LOCAL_ONLY &&
    getEnv("TOOLBRIDGE_ALLOW_UNAUTHENTICATED")?.toLowerCase() !== "true"
  ) {
    errors.push(
      `TOOLBRIDGE_API_KEYS is required when listening on ${PROXY_HOST}, because other devices can connect. ` +
        "Set it, or listen on this computer only with PROXY_HOST=127.0.0.1 or server.defaultHost in config.json. " +
        "If something in front of ToolBridge authenticates clients, set TOOLBRIDGE_ALLOW_UNAUTHENTICATED=true.",
    );
  }

  if (errors.length > 0) {
    throw new Error(
      `Configuration validation failed:\n${errors.map((error) => `- ${error}`).join("\n")}`,
    );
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
  if (TOOLBRIDGE_API_KEYS.length === 0 && !IS_LOCAL_ONLY) {
    logger.warn(
      `  WARNING: listening on ${PROXY_HOST} without TOOLBRIDGE_API_KEYS. Anyone who can reach this port can use the backend API key.`,
    );
  }
}
