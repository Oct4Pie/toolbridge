import type { ProviderCapabilities, LLMProvider } from "./generic.js";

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

export * from "./generic.js";
