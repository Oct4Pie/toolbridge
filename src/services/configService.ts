import {
  BACKEND_LLM_BASE_URL,
  BACKEND_MODE,
  OPENAI_BACKEND_URL,
  OPENAI_CHAT_URL,
  OLLAMA_BACKEND_URL,
  PROXY_PORT,
  PROXY_HOST,
  DEBUG_MODE,
  MEDIA_POLICY,
  ENABLE_TOOL_REINJECTION,
  TOOL_REINJECTION_MESSAGE_COUNT,
  TOOL_REINJECTION_TOKEN_COUNT,
  TOOL_REINJECTION_TYPE,
  PASS_TOOLS,
  ASK_AGAIN,
  PASS_TOOLS_HEADER,
  config,
  SERVING_MODE,
  parseBooleanFlag,
} from "../config.js";
import { currentBackendApiKey } from "../utils/backendKeys.js";

import type { ConfigService } from "./contracts.js";

class ConfigServiceImpl implements ConfigService {
  getBackendUrl(): string {
    return BACKEND_LLM_BASE_URL;
  }

  getBackendApiKey(): string {
    return currentBackendApiKey();
  }

  getBackendMode(): "openai" | "ollama" {
    return BACKEND_MODE;
  }

  getServingMode(): "openai" | "ollama" {
    return SERVING_MODE;
  }

  getOpenAIBackendUrl(): string {
    return OPENAI_BACKEND_URL;
  }

  getOpenAIChatUrl(): string {
    return OPENAI_CHAT_URL;
  }

  getOpenAIModelsPath(): string | undefined {
    return config.backends.modelsPath;
  }

  getOllamaBackendUrl(): string {
    return OLLAMA_BACKEND_URL;
  }

  detectBackendForModel(): "openai" | "ollama" {
    return this.getBackendMode();
  }

  getProxyPort(): number {
    return PROXY_PORT;
  }

  getProxyHost(): string {
    return PROXY_HOST;
  }

  isDebugMode(): boolean {
    return DEBUG_MODE;
  }

  getMediaPolicy(): "pass" | "strip" {
    return MEDIA_POLICY;
  }

  shouldPassTools(
    headers?: Record<string, string | string[] | undefined>,
  ): boolean {
    const header = headers?.[PASS_TOOLS_HEADER];
    return (
      parseBooleanFlag(typeof header === "string" ? header : undefined) ??
      PASS_TOOLS
    );
  }

  shouldAskAgain(): boolean {
    return ASK_AGAIN;
  }

  getToolReinjectionConfig(): {
    enabled: boolean;
    messageCount: number;
    tokenCount: number;
    type: "system" | "user";
  } {
    return {
      enabled: ENABLE_TOOL_REINJECTION,
      messageCount: TOOL_REINJECTION_MESSAGE_COUNT,
      tokenCount: TOOL_REINJECTION_TOKEN_COUNT,
      type: TOOL_REINJECTION_TYPE,
    };
  }
}

export const configService = new ConfigServiceImpl();
