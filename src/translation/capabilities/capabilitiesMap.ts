import { logger } from "../../logging/index.js";

import type { OpenAIRequest } from "../../types/openai.js";

export interface ProviderCapabilities {
  supportsJsonSchema: boolean;
  supportsStreamUsageChunk: boolean;
  supportsLogprobs: boolean;
  supportsSeed: boolean;
  supportsN: boolean;
  supportsFrequencyPenalty: boolean;
  supportsPresencePenalty: boolean;
  supportsTopLogprobs: boolean;
  supportsUser: boolean;
}

export const CAPABILITIES: Record<string, ProviderCapabilities> = {
  openai: {
    supportsJsonSchema: true,
    supportsStreamUsageChunk: true,
    supportsLogprobs: true,
    supportsSeed: true,
    supportsN: true,
    supportsFrequencyPenalty: true,
    supportsPresencePenalty: true,
    supportsTopLogprobs: true,
    supportsUser: true,
  },
  "ollama-native": {
    supportsJsonSchema: false, // Ollama native uses `format` field, not response_format
    supportsStreamUsageChunk: false,
    supportsLogprobs: false,
    supportsSeed: false,
    supportsN: false,
    supportsFrequencyPenalty: false,
    supportsPresencePenalty: false,
    supportsTopLogprobs: false,
    supportsUser: false,
  },
  "ollama-compat": {
    supportsJsonSchema: false,
    supportsStreamUsageChunk: false,
    supportsLogprobs: false,
    supportsSeed: false,
    supportsN: false,
    supportsFrequencyPenalty: false,
    supportsPresencePenalty: false,
    supportsTopLogprobs: false,
    supportsUser: false,
  },
};

export function filterRequestByCapabilities(
  request: OpenAIRequest,
  provider: string,
): OpenAIRequest {
  const caps = CAPABILITIES[provider];
  if (!caps) {
    logger.warn(
      `[CAPABILITIES] Unknown provider: ${provider}. Passing request as-is.`,
    );
    return request;
  }

  const filtered: OpenAIRequest = { ...request };

  if (!caps.supportsJsonSchema && filtered.response_format !== undefined) {
    logger.debug(
      `[CAPABILITIES] Provider ${provider} does not support response_format. Removing.`,
    );
    delete filtered.response_format;
  }

  if (
    !caps.supportsStreamUsageChunk &&
    filtered.stream_options?.include_usage
  ) {
    logger.debug(
      `[CAPABILITIES] Provider ${provider} does not support stream_options.include_usage. Removing.`,
    );
    if (filtered.stream_options) {
      delete filtered.stream_options.include_usage;
      if (Object.keys(filtered.stream_options).length === 0) {
        delete filtered.stream_options;
      }
    }
  }

  if (!caps.supportsLogprobs && filtered.logprobs !== undefined) {
    logger.debug(
      `[CAPABILITIES] Provider ${provider} does not support logprobs. Removing.`,
    );
    delete filtered.logprobs;
  }

  if (!caps.supportsTopLogprobs && filtered.top_logprobs !== undefined) {
    logger.debug(
      `[CAPABILITIES] Provider ${provider} does not support top_logprobs. Removing.`,
    );
    delete filtered.top_logprobs;
  }

  if (!caps.supportsSeed && filtered.seed !== undefined) {
    logger.debug(
      `[CAPABILITIES] Provider ${provider} does not support seed. Removing.`,
    );
    delete filtered.seed;
  }

  if (!caps.supportsN && filtered.n !== undefined) {
    logger.debug(
      `[CAPABILITIES] Provider ${provider} does not support n. Removing.`,
    );
    delete filtered.n;
  }

  if (
    !caps.supportsFrequencyPenalty &&
    filtered.frequency_penalty !== undefined
  ) {
    logger.debug(
      `[CAPABILITIES] Provider ${provider} does not support frequency_penalty. Removing.`,
    );
    delete filtered.frequency_penalty;
  }

  if (
    !caps.supportsPresencePenalty &&
    filtered.presence_penalty !== undefined
  ) {
    logger.debug(
      `[CAPABILITIES] Provider ${provider} does not support presence_penalty. Removing.`,
    );
    delete filtered.presence_penalty;
  }

  if (!caps.supportsUser && filtered.user !== undefined) {
    logger.debug(
      `[CAPABILITIES] Provider ${provider} does not support user field. Removing.`,
    );
    delete filtered.user;
  }

  return filtered;
}
