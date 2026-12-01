/**
 * Ollama Converter - Main Orchestrator
 *
 * Coordinates all Ollama conversion operations by delegating to specialized converters.
 */

import { PROVIDER_CAPABILITIES } from '../../types/providers.js';
import { createConversionContext } from '../../utils/contextFactory.js';
import { isToolsEmpty } from '../../utils/formatUtils.js';
import { BaseConverter } from '../base.js';

import {
  generateId,
  parseOllamaTimestamp,
  extractOllamaExtensions,
  normalizeOllamaToolCalls,
  resolveModel,
  normalizeModel,
} from './OllamaHelpers.js';
import { OllamaRequestConverter } from './OllamaRequestConverter.js';
import { OllamaResponseConverter } from './OllamaResponseConverter.js';
import { OllamaStreamConverter } from './OllamaStreamConverter.js';

import type {
  ConversionContext,
  GenericLLMRequest,
  GenericLLMResponse,
  GenericStreamChunk,
  LLMProvider,
  ProviderCapabilities,
} from '../../types/index.js';

/**
 * Ollama Provider Converter - Strict TypeScript Version
 *
 * Handles conversion between Ollama API format and the generic schema.
 * Follows ultra-strict typing patterns with no `any`, no `||`, no non-null assertions.
 */
export class OllamaConverter extends BaseConverter {
  readonly provider: LLMProvider = 'ollama';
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

  // Request conversion: Ollama → Generic
  async toGeneric(request: unknown, context?: ConversionContext): Promise<GenericLLMRequest> {
    const ctx = context ?? createConversionContext(this.provider, this.provider);
    return this.requestConverter.toGeneric(
      request,
      extractOllamaExtensions,
      this.logTransformation.bind(this),
      ctx
    );
  }

  // Request conversion: Generic → Ollama
  async fromGeneric(request: GenericLLMRequest, context?: ConversionContext): Promise<unknown> {
    const ctx = context ?? createConversionContext(this.provider, this.provider);

    const ollamaRequest = await this.requestConverter.fromGeneric(
      request,
      resolveModel,
      this.logTransformation.bind(this),
      ctx
    );

    // Ollama has no tool_choice, so "none" sends no tools
    if (ctx.passTools === true && request.tools && !isToolsEmpty(request.tools) && request.toolChoice !== 'none') {
      ollamaRequest.tools = request.tools;
      this.logTransformation(ctx, 'ollama_pass_tools', 'Passing native tools to Ollama');
    }

    return ollamaRequest;
  }

  // Response conversion: Ollama → Generic
  async responseToGeneric(response: unknown, context?: ConversionContext): Promise<GenericLLMResponse> {
    const ctx = context ?? createConversionContext(this.provider, this.provider);
    return this.responseConverter.toGeneric(
      response,
      normalizeOllamaToolCalls,
      generateId,
      parseOllamaTimestamp,
      this.logTransformation.bind(this),
      ctx
    );
  }

  // Response conversion: Generic → Ollama
  async responseFromGeneric(response: GenericLLMResponse, context?: ConversionContext): Promise<unknown> {
    const ctx = context ?? createConversionContext(this.provider, this.provider);
    return this.responseConverter.fromGeneric(
      response,
      this.logTransformation.bind(this),
      ctx
    );
  }

  // Stream chunk conversion: Ollama → Generic
  async chunkToGeneric(chunk: unknown, context?: ConversionContext): Promise<GenericStreamChunk | null> {
    const ctx = context ?? createConversionContext(this.provider, this.provider);
    return this.streamConverter.chunkToGeneric(
      chunk,
      normalizeOllamaToolCalls,
      generateId,
      parseOllamaTimestamp,
      this.logTransformation.bind(this),
      ctx
    );
  }

  // Stream chunk conversion: Generic → Ollama
  async chunkFromGeneric(chunk: GenericStreamChunk, context?: ConversionContext): Promise<unknown> {
    const ctx = context ?? createConversionContext(this.provider, this.provider);
    return this.streamConverter.chunkFromGeneric(
      chunk,
      this.logTransformation.bind(this),
      ctx
    );
  }

  // Model resolution methods
  async resolveModel(model: string): Promise<string> {
    return resolveModel(model);
  }

  async normalizeModel(model: string): Promise<string> {
    return normalizeModel(model);
  }
}

// Export singleton instance
export const ollamaConverter = new OllamaConverter();
