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
  TOOL_FORMAT,
  TOOL_FORMAT_HEADER,
  config,
  parseBooleanFlag,
} from "../config.js";
import { SettingsPerModel, isToolFormat } from "../modelSettings.js";
import { currentBackendApiKey } from "../utils/backendKeys.js";

import type { ConfigService } from "./contracts.js";
import type { ToolFormat } from "../translation/types/index.js";

const settingsPerModel = new SettingsPerModel(config.models);

class ConfigServiceImpl implements ConfigService {
  getBackendUrl(): string {
    return BACKEND_LLM_BASE_URL;
  }

  getBackendApiKey(): string {
    return currentBackendApiKey();
  }

  getBackendModel(model: string): string {
    return settingsPerModel.get(model).model ?? model;
  }

  getOtherModelNames(): [name: string, model: string][] {
    return settingsPerModel.otherNames;
  }

  getBackendMode(): "openai" | "ollama" {
    return BACKEND_MODE;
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
    model?: unknown,
  ): boolean {
    const header = headers?.[PASS_TOOLS_HEADER];
    return (
      parseBooleanFlag(typeof header === "string" ? header : undefined) ??
      settingsPerModel.get(model).passTools ??
      PASS_TOOLS
    );
  }

  getToolFormat(
    headers?: Record<string, string | string[] | undefined>,
    model?: unknown,
  ): ToolFormat {
    const header = headers?.[TOOL_FORMAT_HEADER];
    return isToolFormat(header)
      ? header
      : (settingsPerModel.get(model).toolFormat ?? TOOL_FORMAT);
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
