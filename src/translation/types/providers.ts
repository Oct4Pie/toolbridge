import type { ProviderCapabilities, LLMProvider } from "./generic.js";

export interface OpenAIProviderConfig {
  baseUrl: string;
  apiKey: string;
  organization?: string;
  defaultModel?: string;
  timeout?: number;
}

export interface OllamaProviderConfig {
  baseUrl: string;
  defaultModel?: string;
  timeout?: number;
  pullModels?: boolean;
}

export type ProviderConfig = {
  openai: OpenAIProviderConfig;
  ollama: OllamaProviderConfig;
};

export interface ParameterMapping {
  [genericName: string]: {
    openai?: string;
    ollama?: string;
    defaultValue?: unknown;
    validator?: (value: unknown) => boolean;
    transformer?: (value: unknown, targetProvider: LLMProvider) => unknown;
  };
}

export const PARAMETER_MAPPINGS: ParameterMapping = {
  maxTokens: {
    openai: "max_tokens",
    ollama: "num_predict",
  },
  temperature: {
    openai: "temperature",
    ollama: "temperature",
    validator: (value: unknown): boolean =>
      typeof value === "number" && value >= 0 && value <= 2,
  },
  topP: {
    openai: "top_p",
    ollama: "top_p",
    validator: (value: unknown): boolean =>
      typeof value === "number" && value >= 0 && value <= 1,
  },
  topK: {
    ollama: "top_k",
    validator: (value: unknown): boolean =>
      typeof value === "number" && value >= 1,
  },
  presencePenalty: {
    openai: "presence_penalty",
    validator: (value: unknown): boolean =>
      typeof value === "number" && value >= -2 && value <= 2,
  },
  frequencyPenalty: {
    openai: "frequency_penalty",
    validator: (value: unknown): boolean =>
      typeof value === "number" && value >= -2 && value <= 2,
  },
  repetitionPenalty: {
    ollama: "repeat_penalty",
    transformer: (value: unknown, targetProvider: LLMProvider): unknown => {
      if (
        typeof value === "number" &&
        targetProvider === "ollama" &&
        value !== undefined
      ) {
        return Math.max(0.1, Math.min(2.0, 1 + value / 2));
      }
      return value;
    },
  },
  seed: {
    openai: "seed",
    ollama: "seed",
    validator: (value: unknown): boolean =>
      typeof value === "number" && Number.isInteger(value),
  },
  stop: {
    openai: "stop",
    ollama: "stop",
  },
  stream: {
    openai: "stream",
    ollama: "stream",
  },
};

export const PROVIDER_CAPABILITIES: Record<LLMProvider, ProviderCapabilities> =
  {
    openai: {
      streaming: true,
      toolCalls: true,
      functionCalls: true,
      multipleChoices: true,
      logprobs: true,
      jsonMode: true,
      structuredOutputs: true,
      imageInputs: true,
      audioInputs: true,
      seedSupport: true,
      parallelToolCalls: true,
      customParameters: [
        "user",
        "logit_bias",
        "logprobs",
        "top_logprobs",
        "n",
        "best_of",
        "presence_penalty",
        "frequency_penalty",
        "response_format",
      ],
    },
    ollama: {
      streaming: true,
      toolCalls: true,
      functionCalls: true,
      multipleChoices: false,
      logprobs: false,
      jsonMode: true,
      structuredOutputs: true,
      imageInputs: true,
      audioInputs: false,
      seedSupport: true,
      parallelToolCalls: false,
      customParameters: [
        "num_predict",
        "num_ctx",
        "repeat_penalty",
        "top_k",
        "mirostat",
        "mirostat_eta",
        "mirostat_tau",
        "tfs_z",
        "keep_alive",
      ],
    },
  };

export interface FeatureCompatibility {
  from: LLMProvider;
  to: LLMProvider;
  features: {
    [feature: string]: {
      supported: boolean;
      transformation?: string;
      fallback?: unknown;
      warning?: string;
    };
  };
}

export const COMPATIBILITY_MATRIX: FeatureCompatibility[] = [
  {
    from: "openai",
    to: "ollama",
    features: {
      toolCalls: {
        supported: false,
        fallback: null,
        warning: "Tool calls will be converted to text instructions",
      },
      streaming: { supported: true },
      jsonMode: { supported: true },
      multipleChoices: {
        supported: false,
        fallback: 1,
        warning: "Multiple choices not supported, using n=1",
      },
      logprobs: {
        supported: false,
        warning: "Log probabilities not available in Ollama",
      },
      structuredOutputs: {
        supported: true,
        transformation: "Pass JSON schema as format",
      },
    },
  },
  {
    from: "ollama",
    to: "openai",
    features: {
      streaming: { supported: true },
      jsonMode: { supported: true },
      customParameters: {
        supported: false,
        warning: "Ollama-specific parameters will be ignored",
      },
    },
  },
];

export interface EndpointPattern {
  pattern: RegExp;
  provider: LLMProvider;
  extractModel?: (path: string) => string | null;
}

export const ENDPOINT_PATTERNS: EndpointPattern[] = [
  {
    pattern: /^\/v1\/chat\/completions$/,
    provider: "openai",
  },
  {
    pattern: /^\/v1\/completions$/,
    provider: "openai",
  },
  {
    pattern: /^\/api\/chat$/,
    provider: "ollama",
  },
  {
    pattern: /^\/api\/generate$/,
    provider: "ollama",
  },
  {
    pattern: /^\/v1\/chat\/completions$/,
    provider: "ollama",
  },
];

export * from "./generic.js";
