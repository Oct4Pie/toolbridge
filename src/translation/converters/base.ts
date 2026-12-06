import { hasTools } from "../utils/formatUtils.js";

import type {
  CompatibilityResult,
  ConversionContext,
  GenericLLMRequest,
  GenericLLMResponse,
  GenericStreamChunk,
  LLMProvider,
  ProviderCapabilities,
} from "../types/index.js";

export interface ProviderConverter {
  readonly provider: LLMProvider;
  readonly capabilities: ProviderCapabilities;

  toGeneric(
    request: unknown,
    context?: ConversionContext,
  ): Promise<GenericLLMRequest>;
  fromGeneric(
    request: GenericLLMRequest,
    context?: ConversionContext,
  ): Promise<unknown>;

  responseToGeneric(
    response: unknown,
    context?: ConversionContext,
  ): Promise<GenericLLMResponse>;
  responseFromGeneric(
    response: GenericLLMResponse,
    context?: ConversionContext,
  ): Promise<unknown>;

  chunkToGeneric(
    chunk: unknown,
    context?: ConversionContext,
  ): Promise<GenericStreamChunk | null>;
  chunkFromGeneric(
    chunk: GenericStreamChunk,
    context?: ConversionContext,
  ): Promise<unknown>;

  checkCompatibility(request: GenericLLMRequest): Promise<CompatibilityResult>;
}

export abstract class BaseConverter implements ProviderConverter {
  abstract readonly provider: LLMProvider;
  abstract readonly capabilities: ProviderCapabilities;

  abstract toGeneric(
    request: unknown,
    context?: ConversionContext,
  ): Promise<GenericLLMRequest>;
  abstract fromGeneric(
    request: GenericLLMRequest,
    context?: ConversionContext,
  ): Promise<unknown>;
  abstract responseToGeneric(
    response: unknown,
    context?: ConversionContext,
  ): Promise<GenericLLMResponse>;
  abstract responseFromGeneric(
    response: GenericLLMResponse,
    context?: ConversionContext,
  ): Promise<unknown>;
  abstract chunkToGeneric(
    chunk: unknown,
    context?: ConversionContext,
  ): Promise<GenericStreamChunk | null>;
  abstract chunkFromGeneric(
    chunk: GenericStreamChunk,
    context?: ConversionContext,
  ): Promise<unknown>;

  async checkCompatibility(
    request: GenericLLMRequest,
  ): Promise<CompatibilityResult> {
    await Promise.resolve();
    const warnings: string[] = [];
    const unsupportedFeatures: string[] = [];
    const transformations: Array<{
      from: string;
      to: string;
      description: string;
    }> = [];

    if (hasTools(request) && !this.capabilities.toolCalls) {
      unsupportedFeatures.push("toolCalls");
      transformations.push({
        from: "tool_calls",
        to: "text_instructions",
        description: "Tool calls will be converted to text instructions",
      });
    }

    if (request.stream === true && !this.capabilities.streaming) {
      unsupportedFeatures.push("streaming");
      warnings.push("Streaming not supported, will return complete response");
    }

    if (
      typeof request.n === "number" &&
      request.n > 1 &&
      !this.capabilities.multipleChoices
    ) {
      unsupportedFeatures.push("multipleChoices");
      transformations.push({
        from: "n > 1",
        to: "n = 1",
        description: "Multiple choices not supported, using single response",
      });
    }

    if (request.logprobs === true && !this.capabilities.logprobs) {
      unsupportedFeatures.push("logprobs");
      warnings.push("Log probabilities not available for this provider");
    }

    if (
      request.responseFormat !== undefined &&
      request.responseFormat !== "text" &&
      !this.capabilities.jsonMode
    ) {
      unsupportedFeatures.push("jsonMode");
      warnings.push("JSON response format not supported, using text mode");
    }

    if (
      request.responseFormat !== undefined &&
      typeof request.responseFormat === "object" &&
      !this.capabilities.structuredOutputs
    ) {
      unsupportedFeatures.push("structuredOutputs");
      transformations.push({
        from: "structured_outputs",
        to: "json_mode",
        description:
          "Structured outputs converted to JSON mode with instructions",
      });
    }

    return {
      compatible: unsupportedFeatures.length === 0,
      warnings,
      unsupportedFeatures,
      transformations,
    };
  }

  protected createContext(
    sourceProvider: LLMProvider,
    targetProvider?: LLMProvider,
  ): ConversionContext {
    return {
      sourceProvider,
      targetProvider: targetProvider ?? this.provider,
      requestId: Math.random().toString(36).slice(2, 11),
      transformationLog: [],
    };
  }

  protected logTransformation(
    context: ConversionContext,
    step: string,
    description: string,
  ): void {
    if (Array.isArray(context.transformationLog)) {
      context.transformationLog.push({
        step,
        description,
        timestamp: Date.now(),
      });
    }
  }

  protected generateId(prefix = "chatcmpl"): string {
    const timestamp = Math.floor(Date.now() / 1000);
    const random = Math.random().toString(36).slice(2, 14);
    return `${prefix}-${timestamp}-${random}`;
  }

  protected getCurrentTimestamp(): number {
    return Math.floor(Date.now() / 1000);
  }
}
