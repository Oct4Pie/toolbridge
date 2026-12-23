import type { ToolSchemas } from "../../types/toolbridge.js";

export type LLMProvider = "openai" | "ollama";

export type GenericMessageRole =
  "system" | "user" | "assistant" | "tool" | "function";

export interface GenericTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    strict?: boolean;
  };
}

export interface GenericToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string | Record<string, unknown>;
  };
}

export type GenericMessageContent =
  | string
  | Array<{
      type: "text" | "image_url" | "image_file";
      text?: string;
      image_url?: {
        url: string;
        detail?: "low" | "high" | "auto";
      };
      image_file?: {
        file_id: string;
        detail?: "low" | "high" | "auto";
      };
    }>;

export interface GenericMessage {
  role: GenericMessageRole;
  content?: GenericMessageContent;
  name?: string;
  tool_calls?: GenericToolCall[];
  tool_call_id?: string;
  refusal?: string;
  reasoning_content?: string;
}

export type GenericResponseFormat =
  | "text"
  | "json_object"
  | {
      type: "json_schema";
      json_schema: {
        name: string;
        description?: string;
        schema: Record<string, unknown>;
        strict?: boolean;
      };
    };

export type GenericToolChoice =
  | "auto"
  | "none"
  | "required"
  | {
      type: "function";
      function: { name: string };
    };

export interface GenericLLMRequest {
  provider: LLMProvider;
  model: string;

  messages: GenericMessage[];

  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  repetitionPenalty?: number;
  seed?: number;
  stop?: string | string[];

  tools?: GenericTool[];
  toolChoice?: GenericToolChoice;
  parallelToolCalls?: boolean;
  reasoningEffort?: string;

  responseFormat?: GenericResponseFormat;

  stream?: boolean;
  streamOptions?: {
    includeUsage?: boolean;
  };

  logitBias?: Record<string, number>;
  logprobs?: boolean;
  topLogprobs?: number;
  n?: number;
  bestOf?: number;

  extensions?: {
    ollama?: {
      numPredict?: number;
      numCtx?: number;
      mirostat?: number;
      mirostatEta?: number;
      mirostatTau?: number;
      tfsZ?: number;
      keepAlive?: string;
      think?: boolean | string;
      options?: Record<string, unknown>;
    };
    openai?: {
      user?: string;
      functionCall?: unknown;
      useMaxCompletionTokens?: boolean;
      extra?: Record<string, unknown>;
    };
    [key: string]: unknown;
  };

  metadata?: {
    requestId?: string;
    userId?: string;
    sessionId?: string;
    tags?: string[];
  };
}

export interface GenericUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  promptTokensDetails?: {
    cachedTokens?: number;
  };
  completionTokensDetails?: {
    reasoningTokens?: number;
    acceptedPredictionTokens?: number;
    rejectedPredictionTokens?: number;
  };
}

export interface GenericChoice {
  index: number;
  message: GenericMessage;
  finishReason:
    | "stop"
    | "length"
    | "tool_calls"
    | "content_filter"
    | "function_call"
    | null;
  logprobs?: {
    content: Array<{
      token: string;
      logprob: number;
      bytes?: number[];
      topLogprobs?: Array<{
        token: string;
        logprob: number;
        bytes?: number[];
      }>;
    }> | null;
    refusal?: Array<{
      token: string;
      logprob: number;
      bytes?: number[];
      topLogprobs?: Array<{
        token: string;
        logprob: number;
        bytes?: number[];
      }>;
    }> | null;
  };
}

export interface GenericLLMResponse {
  id: string;
  object: "chat.completion" | "completion";
  created: number;
  model: string;
  provider: LLMProvider;

  choices: GenericChoice[];
  usage?: GenericUsage;

  systemFingerprint?: string;

  extensions?: {
    ollama?: unknown;
    openai?: unknown;
    [key: string]: unknown;
  };
}

export interface GenericStreamChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  provider: LLMProvider;

  choices: Array<{
    index: number;
    delta: {
      role?: GenericMessageRole;
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: "function";
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
      refusal?: string;
      reasoning_content?: string;
    };
    finishReason?:
      | "stop"
      | "length"
      | "tool_calls"
      | "content_filter"
      | "function_call"
      | null;
    logprobs?: unknown;
  }>;

  usage?: GenericUsage;

  extensions?: {
    [provider: string]: unknown;
  };
}

export interface ProviderCapabilities {
  streaming: boolean;
  toolCalls: boolean;
  functionCalls: boolean;
  multipleChoices: boolean;
  logprobs: boolean;
  jsonMode: boolean;
  structuredOutputs: boolean;
  imageInputs: boolean;
  audioInputs: boolean;
  seedSupport: boolean;
  parallelToolCalls: boolean;
  customParameters: string[];
}

export interface CompatibilityResult {
  compatible: boolean;
  warnings: string[];
  unsupportedFeatures: string[];
  transformations: Array<{
    from: string;
    to: string;
    description: string;
  }>;
}

export interface ConversionContext {
  sourceProvider: LLMProvider;
  targetProvider: LLMProvider;
  requestId?: string;
  preserveExtensions?: boolean;
  strictMode?: boolean;

  knownToolNames?: string[];
  toolSchemas?: ToolSchemas;
  enableXMLToolParsing?: boolean;

  passTools?: boolean;
  toolReinjection?: {
    enabled: boolean;
    messageCount: number;
    tokenCount: number;
    type: "system" | "user";
  };

  transformationLog?: Array<{
    step: string;
    description: string;
    timestamp: number;
  }>;
}

export class TranslationError extends Error {
  constructor(
    message: string,
    public code:
      | "UNSUPPORTED_FEATURE"
      | "INVALID_REQUEST"
      | "CONVERSION_FAILED"
      | "PROVIDER_ERROR"
      | "CHUNK_CONVERSION_FAILED",
    public context?: ConversionContext,
    public originalError?: Error,
  ) {
    super(message);
    this.name = "TranslationError";
  }
}

export class UnsupportedFeatureError extends TranslationError {
  constructor(
    feature: string,
    provider: LLMProvider,
    context?: ConversionContext,
  ) {
    super(
      `Feature '${feature}' is not supported by provider '${provider}'`,
      "UNSUPPORTED_FEATURE",
      context,
    );
  }
}
