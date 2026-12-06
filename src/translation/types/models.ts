import type { Model as GeneratedOllamaModel } from "../../types/generated/ollama/tags.js";
import type { Datum } from "../../types/generated/openai/models-list.js";

export type { Datum as OpenAIModel } from "../../types/generated/openai/models-list.js";

/**
 * OpenAI models list response
 * Extended from generated ModelsListResponse to include 'object' field for OpenAI API compatibility
 */
export interface OpenAIModelsResponse {
  object: string;
  data: Datum[];
}

export interface OllamaModel extends GeneratedOllamaModel {
  capabilities?: string[];
}

export type { TagsResponse as OllamaModelsResponse } from "../../types/generated/ollama/tags.js";

export type { ShowResponse as OllamaModelInfo } from "../../types/generated/ollama/show.js";

export interface UniversalModel {
  id: string;
  name: string;
  description?: string;
  contextLength?: number;
  size?: number;
  quantization?: string;
  family?: string;
  capabilities: {
    chat: boolean;
    completion: boolean;
    embedding: boolean;
    vision: boolean;
    tools: boolean;
    functionCalling: boolean;
  };
  pricing?: {
    promptTokens?: number;
    completionTokens?: number;
  };
  metadata: Record<string, unknown>;
}

export interface ModelConverter {
  fromOpenAI(model: Datum): UniversalModel;

  fromOllama(model: OllamaModel): UniversalModel;

  toOpenAI(model: UniversalModel): Datum;

  toOllama(model: UniversalModel): OllamaModel;
}
