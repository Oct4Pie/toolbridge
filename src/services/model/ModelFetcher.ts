import axios from "axios";

import { OLLAMA_ENDPOINTS } from "../../constants/endpoints.js";
import { logger } from "../../logging/index.js";
import { modelConverter } from "../../translation/converters/modelConverter.js";
import { describeError } from "../../utils/http/errorResponseHandler.js";
import { resolveOllamaAuthHeader } from "../../utils/http/index.js";
import { resolveOpenAIModelsUrl } from "../../utils/url/index.js";
import { configService } from "../configService.js";

import type {
  OpenAIModelsResponse,
  OllamaModelsResponse,
  OllamaModelInfo,
  UniversalModel,
} from "../../translation/types/models.js";

/** The key a backend gets when it is asked for its models. */
export function modelListAuth(
  backend: "openai" | "ollama",
  clientHeader?: string,
): string | undefined {
  if (backend === "ollama") {
    return resolveOllamaAuthHeader(clientHeader);
  }
  // Same order as chat: many clients must send some key, often a dummy.
  const serverKey = configService.getBackendApiKey();
  return serverKey ? `Bearer ${serverKey}` : clientHeader;
}

function ollamaAuthHeaders(clientHeader?: string): Record<string, string> {
  const auth = modelListAuth("ollama", clientHeader);
  return auth ? { Authorization: auth } : {};
}

// Anthropic's OpenAI-compatible chat endpoint takes a Bearer key, but its
// model list also needs anthropic-version and pages at 20 models by default.
function isAnthropic(url: string): boolean {
  return new URL(url).hostname === "api.anthropic.com";
}

function anthropicHeaders(url: string): Record<string, string> {
  return isAnthropic(url) ? { "anthropic-version": "2023-06-01" } : {};
}

export class ModelFetcher {
  async fetchOpenAIModels(authHeader?: string): Promise<UniversalModel[]> {
    const backendUrl = configService.getBackendUrl();
    const apiKey = modelListAuth("openai", authHeader);

    const modelsUrl = resolveOpenAIModelsUrl(
      backendUrl,
      configService.getOpenAIModelsPath(),
    );
    logger.debug(`[ModelFetcher] Fetching OpenAI models from ${modelsUrl}`);

    try {
      const response = await axios.get<OpenAIModelsResponse>(modelsUrl, {
        headers: {
          ...(apiKey && { Authorization: apiKey }),
          "Content-Type": "application/json",
          ...anthropicHeaders(modelsUrl),
        },
        params: isAnthropic(modelsUrl) ? { limit: 1000 } : undefined,
        timeout: 30000,
      });

      const responseData = response.data;
      if (!responseData || !Array.isArray(responseData.data)) {
        logger.error(
          "[ModelFetcher] Invalid response structure: missing or non-array data field",
        );
        throw new Error(
          "Invalid response from OpenAI backend: expected data array",
        );
      }

      logger.debug(
        `[ModelFetcher] Fetched ${responseData.data.length} models from OpenAI backend`,
      );

      return responseData.data.map((model) => modelConverter.fromOpenAI(model));
    } catch (error) {
      const axiosError = error as {
        response?: { status?: number; data?: unknown; headers?: unknown };
        message?: string;
      };
      logger.error(
        `[ModelFetcher] Failed to fetch OpenAI models from ${modelsUrl}`,
      );
      logger.error(
        `[ModelFetcher] Status: ${axiosError.response?.status ?? "N/A"}`,
      );
      logger.error(`[ModelFetcher] Error: ${axiosError.message ?? "Unknown"}`);
      logger.debug(
        `[ModelFetcher] Response data: ${JSON.stringify(axiosError.response?.data ?? {})}`,
      );
      throw new Error(
        `Failed to fetch models from OpenAI backend: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  }

  async fetchOllamaModels(authHeader?: string): Promise<UniversalModel[]> {
    const backendUrl = configService.getOllamaBackendUrl();

    logger.debug(
      `[ModelFetcher] Fetching Ollama models from ${backendUrl}${OLLAMA_ENDPOINTS.TAGS}`,
    );

    try {
      const response = await axios.get<OllamaModelsResponse>(
        `${backendUrl}${OLLAMA_ENDPOINTS.TAGS}`,
        {
          headers: ollamaAuthHeaders(authHeader),
          timeout: 30000,
        },
      );

      const responseData = response.data;
      if (!responseData || !Array.isArray(responseData.models)) {
        logger.error(
          "[ModelFetcher] Invalid response structure: missing or non-array models field",
        );
        throw new Error(
          "Invalid response from Ollama backend: expected models array",
        );
      }

      logger.debug(
        `[ModelFetcher] Fetched ${responseData.models.length} models from Ollama backend`,
      );

      return responseData.models.map((model) =>
        modelConverter.fromOllama(model),
      );
    } catch (error) {
      logger.error(
        `[ModelFetcher] Failed to fetch Ollama models: ${describeError(error)}`,
      );
      throw new Error(
        `Failed to fetch models from Ollama backend: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  }

  async fetchOllamaModelInfo(
    modelName: string,
    authHeader?: string,
  ): Promise<OllamaModelInfo> {
    const backendUrl = configService.getOllamaBackendUrl();

    logger.debug(
      `[ModelFetcher] Fetching Ollama model info from ${backendUrl}${OLLAMA_ENDPOINTS.SHOW}`,
    );

    try {
      const response = await axios.post<OllamaModelInfo>(
        `${backendUrl}${OLLAMA_ENDPOINTS.SHOW}`,
        { name: modelName },
        {
          headers: ollamaAuthHeaders(authHeader),
          timeout: 30000,
        },
      );

      logger.debug(`[ModelFetcher] Fetched info for model: ${modelName}`);
      return response.data;
    } catch (error) {
      logger.error(
        `[ModelFetcher] Failed to fetch Ollama model info: ${describeError(error)}`,
      );
      throw new Error(
        `Failed to fetch model info from Ollama backend: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  }
}

export const modelFetcher = new ModelFetcher();
