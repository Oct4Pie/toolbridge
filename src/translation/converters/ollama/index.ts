import { PROVIDER_CAPABILITIES } from "../../types/providers.js";
import { createConversionContext } from "../../utils/contextFactory.js";
import { BaseConverter, logTransformation } from "../base.js";

import { OllamaRequestConverter } from "./OllamaRequestConverter.js";
import { OllamaResponseConverter } from "./OllamaResponseConverter.js";
import { OllamaStreamConverter } from "./OllamaStreamConverter.js";

import type {
  ConversionContext,
  GenericLLMRequest,
  GenericLLMResponse,
  GenericStreamChunk,
  LLMProvider,
  ProviderCapabilities,
} from "../../types/index.js";

export class OllamaConverter extends BaseConverter {
  readonly provider: LLMProvider = "ollama";
  readonly capabilities: ProviderCapabilities = PROVIDER_CAPABILITIES.ollama;

  private readonly requestConverter = new OllamaRequestConverter();
  private readonly responseConverter = new OllamaResponseConverter();
  private readonly streamConverter = new OllamaStreamConverter();

  async toGeneric(
    request: unknown,
    context?: ConversionContext,
  ): Promise<GenericLLMRequest> {
    const ctx =
      context ?? createConversionContext(this.provider, this.provider);
    return this.requestConverter.toGeneric(request, ctx);
  }

  async fromGeneric(
    request: GenericLLMRequest,
    context?: ConversionContext,
  ): Promise<unknown> {
    const ctx =
      context ?? createConversionContext(this.provider, this.provider);

    const ollamaRequest = await this.requestConverter.fromGeneric(request, ctx);

    if (
      ctx.passTools === true &&
      request.tools &&
      request.tools.length > 0 &&
      request.toolChoice !== "none"
    ) {
      ollamaRequest.tools = request.tools.filter(
        (tool) => tool.type === "function",
      );
      logTransformation(
        ctx,
        "ollama_pass_tools",
        "Passing native tools to Ollama",
      );
    }

    return ollamaRequest;
  }

  async responseToGeneric(
    response: unknown,
    context?: ConversionContext,
  ): Promise<GenericLLMResponse> {
    const ctx =
      context ?? createConversionContext(this.provider, this.provider);
    return this.responseConverter.toGeneric(response, ctx);
  }

  async responseFromGeneric(
    response: GenericLLMResponse,
    context?: ConversionContext,
  ): Promise<unknown> {
    const ctx =
      context ?? createConversionContext(this.provider, this.provider);
    return this.responseConverter.fromGeneric(response, ctx);
  }

  async chunkToGeneric(
    chunk: unknown,
    context?: ConversionContext,
  ): Promise<GenericStreamChunk | null> {
    const ctx =
      context ?? createConversionContext(this.provider, this.provider);
    return this.streamConverter.chunkToGeneric(chunk, ctx);
  }

  async chunkFromGeneric(
    chunk: GenericStreamChunk,
    context?: ConversionContext,
  ): Promise<unknown> {
    const ctx =
      context ?? createConversionContext(this.provider, this.provider);
    return this.streamConverter.chunkFromGeneric(chunk, ctx);
  }
}
