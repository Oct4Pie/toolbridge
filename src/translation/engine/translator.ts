import { OllamaConverter } from "../converters/ollama/index.js";
import { OpenAIConverter } from "../converters/openai-simple.js";
import { TranslationError } from "../types/generic.js";
import { createConversionContext } from "../utils/contextFactory.js";
import {
  createSuccessResult,
  createErrorResult,
} from "../utils/resultHelpers.js";
import { applyTransformations } from "../utils/transformationUtils.js";

import type { ProviderConverter } from "../converters/base.js";
import type { LLMProvider, ConversionContext } from "../types/index.js";
import type {
  TranslationOptions,
  TranslationResult,
} from "../types/translator.js";

const converters = new Map<LLMProvider, ProviderConverter>([
  ["openai", new OpenAIConverter()],
  ["ollama", new OllamaConverter()],
]);

function getConverter(provider: LLMProvider): ProviderConverter {
  const converter = converters.get(provider);
  if (!converter) {
    throw new Error(`No converter registered for provider: ${provider}`);
  }
  return converter;
}

function logStep(
  context: ConversionContext,
  step: string,
  description: string,
): void {
  if (context.transformationLog) {
    context.transformationLog.push({
      step,
      description,
      timestamp: Date.now(),
    });
  }
}

export async function translate(
  options: TranslationOptions,
): Promise<TranslationResult> {
  const context = createConversionContext(
    options.from,
    options.to,
    options.context,
  );

  try {
    // Same-provider requests also go through conversion to apply passTools.
    const sourceConverter = getConverter(options.from);
    const targetConverter = getConverter(options.to);

    const genericRequest = await sourceConverter.toGeneric(
      options.request,
      context,
    );
    logStep(
      context,
      "to_generic",
      `Converted ${options.from} request to generic format`,
    );

    const compatibility =
      await targetConverter.checkCompatibility(genericRequest);

    if (!compatibility.compatible && options.strict === true) {
      throw new Error(
        `Incompatible features: ${compatibility.unsupportedFeatures.join(", ")}`,
      );
    }

    const transformedRequest = applyTransformations(
      genericRequest,
      compatibility,
      context,
      logStep,
    );

    const targetRequest = await targetConverter.fromGeneric(
      transformedRequest,
      context,
    );
    logStep(
      context,
      "from_generic",
      `Converted generic request to ${options.to} format`,
    );

    return createSuccessResult(targetRequest, compatibility, context);
  } catch (error) {
    return createErrorResult(error, context);
  }
}

export async function translateResponse(
  response: unknown,
  from: LLMProvider,
  to: LLMProvider,
  context?: Partial<ConversionContext>,
): Promise<TranslationResult> {
  const ctx = createConversionContext(from, to, context);

  try {
    if (from === to) {
      return {
        success: true,
        data: response,
        compatibility: {
          compatible: true,
          warnings: [],
          unsupportedFeatures: [],
          transformations: [],
        },
        context: ctx,
        transformations: [],
      };
    }

    const sourceConverter = getConverter(from);
    const targetConverter = getConverter(to);

    const genericResponse = await sourceConverter.responseToGeneric(
      response,
      ctx,
    );
    const targetResponse = await targetConverter.responseFromGeneric(
      genericResponse,
      ctx,
    );

    return createSuccessResult(
      targetResponse,
      {
        compatible: true,
        warnings: [],
        unsupportedFeatures: [],
        transformations: [],
      },
      ctx,
    );
  } catch (error) {
    return createErrorResult(error, ctx);
  }
}

export async function translateChunk(
  chunk: unknown,
  from: LLMProvider,
  to: LLMProvider,
  context?: ConversionContext,
): Promise<unknown | null> {
  const ctx = context ?? createConversionContext(from, to);

  try {
    if (from === to) {
      return chunk;
    }

    const sourceConverter = getConverter(from);
    const targetConverter = getConverter(to);

    const genericChunk = await sourceConverter.chunkToGeneric(chunk, ctx);
    if (!genericChunk) {
      return null;
    }

    const targetChunk = await targetConverter.chunkFromGeneric(
      genericChunk,
      ctx,
    );
    return targetChunk;
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Unknown chunk conversion error";
    throw new TranslationError(
      `Chunk conversion failed: ${errorMessage}`,
      "CHUNK_CONVERSION_FAILED",
      ctx,
      error instanceof Error ? error : undefined,
    );
  }
}
