import { testConfigLoader, type TestingConfig } from "./testConfigLoader.js";

interface ValidationResult {
  valid: boolean;
  errors: string[];
}

const RESERVED_PORTS = [
  22, 25, 53, 80, 110, 143, 443, 465, 587, 993, 995, 3306, 5432, 5984, 6379,
  8080, 8443, 27017, 11434,
];

/**
 * Parse and validate a URL string
 * Ensures the URL is valid HTTP or HTTPS
 *
 * @param url URL string to validate
 * @returns True if URL is valid, false otherwise
 * @internal
 */
function isValidUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function validatePort(port: number, portName: string): string {
  if (!Number.isInteger(port)) {
    return `${portName} must be an integer, got: ${port}`;
  }
  if (port < 1 || port > 65535) {
    return `${portName} must be between 1 and 65535, got: ${port}`;
  }
  return "";
}

function validatePortRange(
  start: number,
  end: number,
  rangeName: string,
): string {
  if (start >= end) {
    return `${rangeName} start (${start}) must be less than end (${end})`;
  }
  return "";
}

function validateModelName(modelName: string, modelLabel: string): string {
  if (typeof modelName !== "string" || modelName.trim().length === 0) {
    return `${modelLabel} must be a non-empty string, got: ${JSON.stringify(modelName)}`;
  }
  return "";
}

function validateTimeout(timeoutMs: number, timeoutLabel: string): string {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    return `${timeoutLabel} must be a positive integer (ms), got: ${timeoutMs}`;
  }
  return "";
}

function collectValidationErrors(config: TestingConfig): ValidationResult {
  const errors: string[] = [];

  const portError = validatePort(config.server.proxyPort, "server.proxyPort");
  if (portError) errors.push(portError);

  if (
    typeof config.server.proxyHost !== "string" ||
    config.server.proxyHost.trim().length === 0
  ) {
    errors.push(
      `server.proxyHost must be a non-empty string, got: ${JSON.stringify(config.server.proxyHost)}`,
    );
  }

  const portRangeStartError = validatePort(
    config.server.portRangeStart,
    "server.portRangeStart",
  );
  if (portRangeStartError) errors.push(portRangeStartError);

  const portRangeEndError = validatePort(
    config.server.portRangeEnd,
    "server.portRangeEnd",
  );
  if (portRangeEndError) errors.push(portRangeEndError);

  const rangeError = validatePortRange(
    config.server.portRangeStart,
    config.server.portRangeEnd,
    "server.portRange",
  );
  if (rangeError) errors.push(rangeError);

  if (
    config.server.proxyPort < 1024 &&
    !RESERVED_PORTS.includes(config.server.proxyPort)
  ) {
    errors.push(
      `server.proxyPort (${config.server.proxyPort}) is in reserved range (< 1024)`,
    );
  }

  const openaiPortError = validatePort(
    config.mockServers.openaiPort,
    "mockServers.openaiPort",
  );
  if (openaiPortError) errors.push(openaiPortError);

  const ollamaPortError = validatePort(
    config.mockServers.ollamaPort,
    "mockServers.ollamaPort",
  );
  if (ollamaPortError) errors.push(ollamaPortError);

  if (config.mockServers.openaiPort === config.mockServers.ollamaPort) {
    errors.push(
      `mockServers.openaiPort and mockServers.ollamaPort cannot be the same: ${config.mockServers.openaiPort}`,
    );
  }

  if (config.mockServers.openaiPort === config.server.proxyPort) {
    errors.push(
      `mockServers.openaiPort (${config.mockServers.openaiPort}) conflicts with server.proxyPort`,
    );
  }

  if (config.mockServers.ollamaPort === config.server.proxyPort) {
    errors.push(
      `mockServers.ollamaPort (${config.mockServers.ollamaPort}) conflicts with server.proxyPort`,
    );
  }

  const responseDelayError = validateTimeout(
    config.mockServers.defaultResponseDelay,
    "mockServers.defaultResponseDelay",
  );
  if (responseDelayError) errors.push(responseDelayError);

  const modelError = validateModelName(
    config.models.openaiCompatible,
    "models.openaiCompatible",
  );
  if (modelError) errors.push(modelError);

  const ollamaModelError = validateModelName(
    config.models.ollama,
    "models.ollama",
  );
  if (ollamaModelError) errors.push(ollamaModelError);

  const fallbackOpenaiError = validateModelName(
    config.models.fallbacks.openaiCompatible,
    "models.fallbacks.openaiCompatible",
  );
  if (fallbackOpenaiError) errors.push(fallbackOpenaiError);

  const fallbackOllamaError = validateModelName(
    config.models.fallbacks.ollama,
    "models.fallbacks.ollama",
  );
  if (fallbackOllamaError) errors.push(fallbackOllamaError);

  if (!isValidUrl(config.backends.openaiCompatibleUrl)) {
    errors.push(
      `backends.openaiCompatibleUrl must be a valid HTTP/HTTPS URL, got: ${config.backends.openaiCompatibleUrl}`,
    );
  }

  if (!isValidUrl(config.backends.ollamaUrl)) {
    errors.push(
      `backends.ollamaUrl must be a valid HTTP/HTTPS URL, got: ${config.backends.ollamaUrl}`,
    );
  }

  const standardTimeoutError = validateTimeout(
    config.timeouts.standard,
    "timeouts.standard",
  );
  if (standardTimeoutError) errors.push(standardTimeoutError);

  const connectionTimeoutError = validateTimeout(
    config.timeouts.connection,
    "timeouts.connection",
  );
  if (connectionTimeoutError) errors.push(connectionTimeoutError);

  const socketTimeoutError = validateTimeout(
    config.timeouts.socket,
    "timeouts.socket",
  );
  if (socketTimeoutError) errors.push(socketTimeoutError);

  const portWaitTimeoutError = validateTimeout(
    config.timeouts.portWait,
    "timeouts.portWait",
  );
  if (portWaitTimeoutError) errors.push(portWaitTimeoutError);

  if (typeof config.features.enableStreamTesting !== "boolean") {
    errors.push(
      `features.enableStreamTesting must be a boolean, got: ${typeof config.features.enableStreamTesting}`,
    );
  }

  if (typeof config.features.enableToolCalling !== "boolean") {
    errors.push(
      `features.enableToolCalling must be a boolean, got: ${typeof config.features.enableToolCalling}`,
    );
  }

  if (typeof config.features.enableDualClient !== "boolean") {
    errors.push(
      `features.enableDualClient must be a boolean, got: ${typeof config.features.enableDualClient}`,
    );
  }

  if (
    !Number.isInteger(config.features.concurrentTestLimit) ||
    config.features.concurrentTestLimit <= 0
  ) {
    errors.push(
      `features.concurrentTestLimit must be a positive integer, got: ${config.features.concurrentTestLimit}`,
    );
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function validateTestConfig(): void {
  const config = testConfigLoader.getConfig();
  const result = collectValidationErrors(config);

  if (!result.valid) {
    const errorMessage = [
      "Test Configuration Validation Failed:",
      "The testing configuration in config.json or environment variables is invalid.",
      "Please review the errors below and correct them before running tests.",
      "",
      "Errors:",
      ...result.errors.map((err) => `  • ${err}`),
      "",
      "Configuration location: ./config.json (testing section)",
      "Environment variable prefix: TEST_ (e.g., TEST_MODEL_OPENAI_COMPATIBLE)",
    ].join("\n");

    throw new Error(errorMessage);
  }
}

export function getValidationReport(): string {
  const config = testConfigLoader.getConfig();
  const result = collectValidationErrors(config);

  const lines = [
    "=== Test Configuration Validation Report ===",
    "",
    `Status: ${result.valid ? "✓ VALID" : "✗ INVALID"}`,
    "",
  ];

  if (result.valid) {
    lines.push("All configuration checks passed.");
    lines.push("");
    lines.push("Configuration Summary:");
    lines.push(
      `  Proxy: ${config.server.proxyHost}:${config.server.proxyPort}`,
    );
    lines.push(
      `  Port Range: ${config.server.portRangeStart}-${config.server.portRangeEnd}`,
    );
    lines.push(`  Mock OpenAI Port: ${config.mockServers.openaiPort}`);
    lines.push(`  Mock Ollama Port: ${config.mockServers.ollamaPort}`);
    lines.push(
      `  Primary Models: ${config.models.openaiCompatible} / ${config.models.ollama}`,
    );
    lines.push(
      `  Features: Stream=${config.features.enableStreamTesting}, Tools=${config.features.enableToolCalling}, DualClient=${config.features.enableDualClient}`,
    );
  } else {
    lines.push(`Found ${result.errors.length} validation error(s):`);
    lines.push("");
    result.errors.forEach((err) => {
      lines.push(`  • ${err}`);
    });
  }

  lines.push("");
  return lines.join("\n");
}
