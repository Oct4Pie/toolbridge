import { readFileSync } from "fs";
import { join } from "path";

export interface TestingConfig {
  server: {
    proxyPort: number;
    proxyHost: string;
    portRangeStart: number;
    portRangeEnd: number;
  };

  mockServers: {
    openaiPort: number;
    ollamaPort: number;
    defaultResponseDelay: number;
  };

  models: {
    openaiCompatible: string;
    ollama: string;
    fallbacks: {
      openaiCompatible: string;
      ollama: string;
    };
  };

  backends: {
    openaiCompatibleUrl: string;
    ollamaUrl: string;
  };

  timeouts: {
    standard: number;
    connection: number;
    socket: number;
    portWait: number;
  };

  features: {
    enableStreamTesting: boolean;
    enableToolCalling: boolean;
    enableDualClient: boolean;
    concurrentTestLimit: number;
  };
}

const DEFAULT_CONFIG: TestingConfig = {
  server: {
    proxyPort: 3100,
    proxyHost: "localhost",
    portRangeStart: 3100,
    portRangeEnd: 3100,
  },
  mockServers: {
    openaiPort: 3001,
    ollamaPort: 3002,
    defaultResponseDelay: 100,
  },
  models: {
    openaiCompatible: "deepseek/deepseek-chat-v3.1:free",
    ollama: "llama3.2:1b",
    fallbacks: {
      openaiCompatible: "gpt-4o",
      ollama: "qwen3:latest",
    },
  },
  backends: {
    openaiCompatibleUrl:
      process.env["OPENAI_BACKEND_URL"] ?? "https://api.openai.com/v1",
    ollamaUrl:
      process.env["OLLAMA_BACKEND_URL"] ??
      process.env["OLLAMA_HOST"] ??
      "http://localhost:11434",
  },
  timeouts: {
    standard: 30000,
    connection: 120000,
    socket: 1000,
    portWait: 30000,
  },
  features: {
    enableStreamTesting: true,
    enableToolCalling: true,
    enableDualClient: true,
    concurrentTestLimit: 5,
  },
};

interface ConfigJsonStructure {
  testing?: Partial<TestingConfig>;
}

class TestConfigLoader {
  private static instance: TestConfigLoader;

  private config: Readonly<TestingConfig>;

  private constructor() {
    this.config = Object.freeze(this.loadConfiguration());
  }

  static getInstance(): TestConfigLoader {
    if (!TestConfigLoader.instance) {
      TestConfigLoader.instance = new TestConfigLoader();
    }
    return TestConfigLoader.instance;
  }

  getConfig(): Readonly<TestingConfig> {
    return this.config;
  }

  private loadConfiguration(): TestingConfig {
    const fileConfig = this.loadConfigJson();

    return {
      server: {
        proxyPort: this.getEnvNumber(
          "PROXY_PORT",
          fileConfig.server?.proxyPort ?? DEFAULT_CONFIG.server.proxyPort,
        ),
        proxyHost: this.getEnvString(
          "PROXY_HOST",
          fileConfig.server?.proxyHost ?? DEFAULT_CONFIG.server.proxyHost,
        ),
        portRangeStart: this.getEnvNumber(
          "PORT_RANGE_START",
          fileConfig.server?.portRangeStart ??
            DEFAULT_CONFIG.server.portRangeStart,
        ),
        portRangeEnd: this.getEnvNumber(
          "PORT_RANGE_END",
          fileConfig.server?.portRangeEnd ?? DEFAULT_CONFIG.server.portRangeEnd,
        ),
      },
      mockServers: {
        openaiPort: this.getEnvNumber(
          "MOCK_OPENAI_PORT",
          fileConfig.mockServers?.openaiPort ??
            DEFAULT_CONFIG.mockServers.openaiPort,
        ),
        ollamaPort: this.getEnvNumber(
          "MOCK_OLLAMA_PORT",
          fileConfig.mockServers?.ollamaPort ??
            DEFAULT_CONFIG.mockServers.ollamaPort,
        ),
        defaultResponseDelay: this.getEnvNumber(
          "MOCK_DEFAULT_RESPONSE_DELAY",
          fileConfig.mockServers?.defaultResponseDelay ??
            DEFAULT_CONFIG.mockServers.defaultResponseDelay,
        ),
      },
      models: {
        openaiCompatible: this.getEnvString(
          "TEST_MODEL_OPENAI_COMPATIBLE",
          fileConfig.models?.openaiCompatible ??
            DEFAULT_CONFIG.models.openaiCompatible,
        ),
        ollama: this.getEnvString(
          "TEST_MODEL_OLLAMA",
          fileConfig.models?.ollama ?? DEFAULT_CONFIG.models.ollama,
        ),
        fallbacks: {
          openaiCompatible: this.getEnvString(
            "TEST_MODEL_OPENAI_COMPATIBLE_FALLBACK",
            fileConfig.models?.fallbacks?.openaiCompatible ??
              DEFAULT_CONFIG.models.fallbacks.openaiCompatible,
          ),
          ollama: this.getEnvString(
            "TEST_MODEL_OLLAMA_FALLBACK",
            fileConfig.models?.fallbacks?.ollama ??
              DEFAULT_CONFIG.models.fallbacks.ollama,
          ),
        },
      },
      backends: {
        openaiCompatibleUrl: this.getEnvString(
          "TEST_BACKEND_OPENAI_COMPATIBLE_URL",
          fileConfig.backends?.openaiCompatibleUrl ??
            DEFAULT_CONFIG.backends.openaiCompatibleUrl,
        ),
        ollamaUrl: this.getEnvString(
          "TEST_BACKEND_OLLAMA_URL",
          fileConfig.backends?.ollamaUrl ?? DEFAULT_CONFIG.backends.ollamaUrl,
        ),
      },
      timeouts: {
        standard: this.getEnvNumber(
          "TEST_TIMEOUT_STANDARD",
          fileConfig.timeouts?.standard ?? DEFAULT_CONFIG.timeouts.standard,
        ),
        connection: this.getEnvNumber(
          "TEST_TIMEOUT_CONNECTION",
          fileConfig.timeouts?.connection ?? DEFAULT_CONFIG.timeouts.connection,
        ),
        socket: this.getEnvNumber(
          "TEST_TIMEOUT_SOCKET",
          fileConfig.timeouts?.socket ?? DEFAULT_CONFIG.timeouts.socket,
        ),
        portWait: this.getEnvNumber(
          "TEST_TIMEOUT_PORT_WAIT",
          fileConfig.timeouts?.portWait ?? DEFAULT_CONFIG.timeouts.portWait,
        ),
      },
      features: {
        enableStreamTesting: this.getEnvBoolean(
          "TEST_ENABLE_STREAM_TESTING",
          fileConfig.features?.enableStreamTesting ??
            DEFAULT_CONFIG.features.enableStreamTesting,
        ),
        enableToolCalling: this.getEnvBoolean(
          "TEST_ENABLE_TOOL_CALLING",
          fileConfig.features?.enableToolCalling ??
            DEFAULT_CONFIG.features.enableToolCalling,
        ),
        enableDualClient: this.getEnvBoolean(
          "TEST_ENABLE_DUAL_CLIENT",
          fileConfig.features?.enableDualClient ??
            DEFAULT_CONFIG.features.enableDualClient,
        ),
        concurrentTestLimit: this.getEnvNumber(
          "TEST_CONCURRENT_LIMIT",
          fileConfig.features?.concurrentTestLimit ??
            DEFAULT_CONFIG.features.concurrentTestLimit,
        ),
      },
    };
  }

  private loadConfigJson(): Partial<TestingConfig> {
    try {
      const workspaceRoot = this.getWorkspaceRoot();
      const configPath = join(workspaceRoot, "config.json");

      const fileContent = readFileSync(configPath, "utf-8");
      const configFile = JSON.parse(fileContent) as ConfigJsonStructure;

      return configFile.testing ?? {};
    } catch {
      return {};
    }
  }

  private getWorkspaceRoot(): string {
    return process.cwd();
  }

  private getEnvString(key: string, defaultValue: string): string {
    const value = process.env[key];
    return typeof value === "string" && value.length > 0 ? value : defaultValue;
  }

  private getEnvNumber(key: string, defaultValue: number): number {
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0) {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isNaN(parsed)) {
        return parsed;
      }
    }
    return defaultValue;
  }

  private getEnvBoolean(key: string, defaultValue: boolean): boolean {
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0) {
      return ["true", "1", "yes", "on"].includes(value.toLowerCase());
    }
    return defaultValue;
  }
}

export const testConfigLoader = TestConfigLoader.getInstance();

export function getTestConfig(): Readonly<TestingConfig> {
  return testConfigLoader.getConfig();
}
