import type { LLMProvider } from "../translation/types/index.js";
import type { UniversalModel } from "../translation/types/models.js";
import type {
  TagsResponse,
  ShowResponse,
} from "../types/generated/ollama/index.js";
import type {
  ModelsListResponse,
  Datum as OpenAIModel,
} from "../types/generated/openai/models-list.js";
import type { OpenAITool, RequestFormat, ToolSchemas } from "../types/index.js";
import type { Readable } from "stream";

export interface RequestContext {
  clientFormat: RequestFormat;
  backendFormat: RequestFormat;
  tools: OpenAITool[];
  stream: boolean;
  authHeader?: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface TranslationService {
  translateRequest(
    request: unknown,
    from: LLMProvider,
    to: LLMProvider,
    toolNames: string[],
    passTools?: boolean,
  ): Promise<unknown>;

  translateResponse(
    response: unknown,
    from: LLMProvider,
    to: LLMProvider,
    toolNames: string[],
    toolSchemas?: ToolSchemas,
  ): Promise<unknown>;

  translateStream(
    stream: Readable,
    from: LLMProvider,
    to: LLMProvider,
    tools: OpenAITool[],
    streamOptions?: { include_usage?: boolean },
  ): Readable;
}

export interface BackendService {
  sendRequest(
    payload: unknown,
    stream: boolean,
    format: RequestFormat,
    provider: string,
    authHeader?: string,
    headers?: Record<string, string | string[] | undefined>,
    signal?: AbortSignal,
  ): Promise<unknown | Readable>;
}

export interface ConfigService {
  getBackendUrl(): string;
  getBackendApiKey(): string;
  /** The name that the backend knows a model by. */
  getBackendModel(model: string): string;
  getOtherModelNames(): [name: string, model: string][];
  getBackendMode(): "openai" | "ollama";
  getServingMode(): "openai" | "ollama";
  getOpenAIBackendUrl(): string;
  getOpenAIChatUrl(): string;
  getOpenAIModelsPath(): string | undefined;
  getOllamaBackendUrl(): string;
  detectBackendForModel(): "openai" | "ollama";
  getProxyPort(): number;
  getProxyHost(): string;
  isDebugMode(): boolean;
  getMediaPolicy(): "pass" | "strip";
  shouldPassTools(
    headers?: Record<string, string | string[] | undefined>,
    model?: unknown,
  ): boolean;
  /** Whether to ask the model once more for a tool call that can't be read. */
  shouldAskAgain(): boolean;
  getToolReinjectionConfig(): {
    enabled: boolean;
    messageCount: number;
    tokenCount: number;
    type: "system" | "user";
  };
}

export interface FormatDetectionService {
  detectRequestFormat(
    body: unknown,
    headers: Record<string, string | string[] | undefined>,
    url?: string,
  ): RequestFormat;
  detectResponseFormat(response: unknown): RequestFormat;
  determineProvider(format: RequestFormat, url: string): "openai" | "ollama";
  getProviderFromFormat(format: RequestFormat): LLMProvider;
}

export interface ModelService {
  listModels(
    outputFormat: "openai" | "ollama",
    authHeader?: string,
  ): Promise<ModelsListResponse | TagsResponse>;

  getModelInfo(
    modelName: string,
    outputFormat: "openai" | "ollama",
    authHeader?: string,
  ): Promise<ShowResponse | OpenAIModel>;

  preloadModelCache(authHeader?: string): Promise<void>;

  getUniversalModels(authHeader?: string): Promise<UniversalModel[]>;
}
