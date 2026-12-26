import { createHash } from "crypto";

import { logger } from "../../logging/index.js";
import { modelConverter } from "../../translation/converters/modelConverter.js";
import { HTTPError } from "../../utils/http/errorResponseHandler.js";
import { configService } from "../configService.js";

import {
  modelFetcher,
  modelListAuth,
  type ModelFetcher,
} from "./ModelFetcher.js";
import { modelFormatter } from "./ModelFormatter.js";
import { renamed, withOtherNames } from "./otherNames.js";

import type { UniversalModel } from "../../translation/types/models.js";
import type { ShowResponse } from "../../types/generated/ollama/show.js";
import type { TagsResponse } from "../../types/generated/ollama/tags.js";
import type {
  ModelsListResponse,
  Datum as OpenAIModel,
} from "../../types/generated/openai/models-list.js";
import type { ModelService } from "../contracts.js";

/** How long a model list is served before the backend is asked again. */
const MODEL_LIST_TTL_MS = 5 * 60_000;
/** Without a key of its own, ToolBridge has a list for each client's key. */
const MAX_MODEL_LISTS = 100;

class ModelServiceImpl implements ModelService {
  private readonly cache = new Map<
    string,
    { models: UniversalModel[]; expiresAt: number }
  >();
  private readonly inFlightFetches = new Map<
    string,
    Promise<UniversalModel[]>
  >();

  constructor(private readonly fetcher: ModelFetcher = modelFetcher) {}

  private buildCacheKey(
    backendMode: "openai" | "ollama",
    authHeader?: string,
  ): string {
    const normalized = authHeader?.trim();
    if (!normalized) {
      return `${backendMode}:default`;
    }

    const hash = createHash("sha256").update(normalized).digest("hex");
    return `${backendMode}:${hash}`;
  }

  private describeCacheKey(cacheKey: string): string {
    const [, suffix] = cacheKey.split(":");
    if (!suffix) {
      return cacheKey;
    }
    return suffix.length > 8 ? suffix.slice(0, 8) : suffix;
  }

  private store(cacheKey: string, models: UniversalModel[]): void {
    this.cache.delete(cacheKey);
    const [oldest] = this.cache.keys();
    if (oldest !== undefined && this.cache.size >= MAX_MODEL_LISTS) {
      this.cache.delete(oldest);
    }
    this.cache.set(cacheKey, {
      models,
      expiresAt: Date.now() + MODEL_LIST_TTL_MS,
    });
  }

  private async fetchAndCacheModels(
    backendMode: "openai" | "ollama",
    authHeader?: string,
  ): Promise<UniversalModel[]> {
    const cacheKey = this.buildCacheKey(
      backendMode,
      modelListAuth(backendMode, authHeader),
    );

    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      logger.debug(
        `[ModelService] Cache hit for ${backendMode} models (key=${this.describeCacheKey(cacheKey)})`,
      );
      return cached.models;
    }

    const pendingFetch = this.inFlightFetches.get(cacheKey);
    if (pendingFetch) {
      logger.debug(
        `[ModelService] Awaiting in-flight fetch for ${backendMode} models (key=${this.describeCacheKey(cacheKey)})`,
      );
      return pendingFetch;
    }

    logger.debug(
      `[ModelService] Cache miss for ${backendMode} models (key=${this.describeCacheKey(cacheKey)})`,
    );

    const fetchPromise = (async () => {
      try {
        const models =
          backendMode === "ollama"
            ? await this.fetcher.fetchOllamaModels(authHeader)
            : await this.fetcher.fetchOpenAIModels(authHeader);

        this.store(cacheKey, models);
        logger.info(
          `[ModelService] Cached ${models.length} ${backendMode} models (key=${this.describeCacheKey(cacheKey)})`,
        );
        return models;
      } catch (error: unknown) {
        if (!cached) {
          throw error;
        }
        // An older list is more use to clients than none while the backend is down.
        this.store(cacheKey, cached.models);
        logger.warn(
          `[ModelService] Could not refresh ${backendMode} models, keeping the previous list: ${error instanceof Error ? error.message : String(error)}`,
        );
        return cached.models;
      } finally {
        this.inFlightFetches.delete(cacheKey);
      }
    })();

    this.inFlightFetches.set(cacheKey, fetchPromise);
    return fetchPromise;
  }

  async listModels(
    outputFormat: "openai" | "ollama",
    authHeader?: string,
  ): Promise<ModelsListResponse | TagsResponse> {
    const backendMode = configService.getBackendMode();

    logger.debug(
      `[ModelService] Listing models: backend=${backendMode}, outputFormat=${outputFormat}`,
    );

    const universalModels = await this.getUniversalModels(authHeader);
    const otherNames = configService.getOtherModelNames();

    if (outputFormat === "ollama") {
      const { models } = modelFormatter.formatAsOllamaResponse(universalModels);
      return { models: withOtherNames(models, otherNames) };
    } else {
      const list = modelFormatter.formatAsOpenAIResponse(universalModels);
      return { ...list, data: withOtherNames(list.data, otherNames) };
    }
  }

  async getModelInfo(
    modelName: string,
    outputFormat: "openai" | "ollama",
    authHeader?: string,
  ): Promise<ShowResponse | OpenAIModel> {
    const backendMode = configService.getBackendMode();

    logger.debug(
      `[ModelService] Getting model info: model=${modelName}, backend=${backendMode}, outputFormat=${outputFormat}`,
    );

    const backendName = configService.getBackendModel(modelName);
    if (backendMode === "ollama" && outputFormat === "ollama") {
      return this.fetcher.fetchOllamaModelInfo(backendName, authHeader);
    }

    const universalModels = await this.getUniversalModels(authHeader);
    const model = universalModels.find((m) => m.id === backendName);

    if (!model) {
      throw new HTTPError(`Model not found: ${modelName}`, 404);
    }

    if (outputFormat === "ollama") {
      return modelFormatter.createOllamaModelInfo(model);
    }

    const info = modelConverter.toOpenAI(model);
    return backendName === modelName ? info : renamed(info, modelName);
  }

  async preloadModelCache(authHeader?: string): Promise<void> {
    const backendMode = configService.getBackendMode();
    await this.fetchAndCacheModels(backendMode, authHeader);
  }

  async getUniversalModels(authHeader?: string): Promise<UniversalModel[]> {
    const backendMode = configService.getBackendMode();
    return this.fetchAndCacheModels(backendMode, authHeader);
  }
}

export const modelService = new ModelServiceImpl();

export { ModelServiceImpl };
export type { ModelService };
