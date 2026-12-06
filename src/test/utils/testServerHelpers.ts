import {
  createServerLifecycle,
  type ServerLifecycle,
} from "./serverLifecycle.js";
import { getTestPort, releaseTestPort } from "./portManager.js";
import { TEST_CONFIG } from "./testConfig.js";

export interface TestServerSetup {
  port: number;
  baseUrl: string;
  openaiBaseUrl: string;
  lifecycle: ServerLifecycle;
  cleanup: () => Promise<void>;
}

export interface TestServerOptions {
  backendMode?: "openai" | "ollama";
  env?: Record<string, string>;
  readinessPath?: string;
  timeoutMs?: number;
  checkExisting?: boolean;
  passTools?: boolean;
  debugMode?: boolean;
}

export async function setupTestServer(
  options: TestServerOptions = {},
): Promise<TestServerSetup> {
  const {
    backendMode,
    env = {},
    readinessPath = "/",
    timeoutMs = 15000,
    checkExisting = true,
    passTools = false,
    debugMode = process.env.DEBUG_MODE === "true",
  } = options;

  const port = await getTestPort();
  const host = TEST_CONFIG.server.proxyHost;
  const baseUrl = `http://${host}:${port}`;
  const openaiBaseUrl = `${baseUrl}/v1`;

  const serverEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PROXY_PORT: port.toString(),
    DEBUG_MODE: debugMode.toString(),
    PASS_TOOLS: passTools.toString(),
    ...env,
  };

  if (backendMode) {
    serverEnv["BACKEND_MODE"] = backendMode;
  }

  const lifecycle = createServerLifecycle({
    baseUrl,
    command: "node",
    args: ["dist/src/index.js"],
    readinessPath,
    env: serverEnv,
    stdio: debugMode ? "inherit" : "pipe",
    timeoutMs,
    checkExisting,
  });

  await lifecycle.start();

  return {
    port,
    baseUrl,
    openaiBaseUrl,
    lifecycle,
    async cleanup() {
      await lifecycle.stop();
      releaseTestPort(port);
    },
  };
}

export interface DualTestServerSetup {
  openai: TestServerSetup;
  ollama: TestServerSetup;
  cleanup: () => Promise<void>;
}

export async function setupDualTestServers(
  openaiOptions?: TestServerOptions,
  ollamaOptions?: TestServerOptions,
): Promise<DualTestServerSetup> {
  const openaiServer = await setupTestServer({
    backendMode: "openai",
    ...openaiOptions,
  });
  const ollamaServer = await setupTestServer({
    backendMode: "ollama",
    ...ollamaOptions,
  });

  return {
    openai: openaiServer,
    ollama: ollamaServer,
    async cleanup() {
      await Promise.all([openaiServer.cleanup(), ollamaServer.cleanup()]);
    },
  };
}
