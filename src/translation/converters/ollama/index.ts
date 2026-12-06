import { PROVIDER_CAPABILITIES } from "../../types/providers.js";
import { createConversionContext } from "../../utils/contextFactory.js";
import { BaseConverter } from "../base.js";

import {
  generateId,
  parseOllamaTimestamp,
  extractOllamaExtensions,
  normalizeOllamaToolCalls,
  resolveModel,
} from "./OllamaHelpers.js";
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

  private requestConverter: OllamaRequestConverter;
  private responseConverter: OllamaResponseConverter;
  private streamConverter: OllamaStreamConverter;

  constructor() {
    super();
    this.requestConverter = new OllamaRequestConverter();
    this.responseConverter = new OllamaResponseConverter();
    this.streamConverter = new OllamaStreamConverter();
  }

  async toGeneric(
    request: unknown,
    context?: ConversionContext,
  ): Promise<GenericLLMRequest> {
    const ctx =
      context ?? createConversionContext(this.provider, this.provider);
    return this.requestConverter.toGeneric(
      request,
      extractOllamaExtensions,
      this.logTransformation.bind(this),
      ctx,
    );
  }

  async fromGeneric(
    request: GenericLLMRequest,
    context?: ConversionContext,
  ): Promise<unknown> {
    const ctx =
      context ?? createConversionContext(this.provider, this.provider);

    const ollamaRequest = await this.requestConverter.fromGeneric(
      request,
      resolveModel,
      this.logTransformation.bind(this),
      ctx,
    );

    if (
      ctx.passTools === true &&
      request.tools &&
      request.tools.length > 0 &&
      request.toolChoice !== "none"
    ) {
      ollamaRequest.tools = request.tools;
      this.logTransformation(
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
    return this.responseConverter.toGeneric(
      response,
      normalizeOllamaToolCalls,
      generateId,
      parseOllamaTimestamp,
      this.logTransformation.bind(this),
      ctx,
    );
  }

  async responseFromGeneric(
    response: GenericLLMResponse,
    context?: ConversionContext,
  ): Promise<unknown> {
    const ctx =
      context ?? createConversionContext(this.provider, this.provider);
    return this.responseConverter.fromGeneric(
      response,
      this.logTransformation.bind(this),
      ctx,
    );
  }

  async chunkToGeneric(
    chunk: unknown,
    context?: ConversionContext,
  ): Promise<GenericStreamChunk | null> {
    const ctx =
      context ?? createConversionContext(this.provider, this.provider);
    return this.streamConverter.chunkToGeneric(
      chunk,
      normalizeOllamaToolCalls,
      generateId,
      parseOllamaTimestamp,
      this.logTransformation.bind(this),
      ctx,
    );
  }

  async chunkFromGeneric(
    chunk: GenericStreamChunk,
    context?: ConversionContext,
  ): Promise<unknown> {
    const ctx =
      context ?? createConversionContext(this.provider, this.provider);
    return this.streamConverter.chunkFromGeneric(
      chunk,
      this.logTransformation.bind(this),
      ctx,
    );
  }
}
