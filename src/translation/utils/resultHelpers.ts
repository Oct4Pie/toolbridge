import { TranslationError } from "../types/generic.js";

import type { ConversionContext, CompatibilityResult } from "../types/index.js";
import type { TranslationResult } from "../types/translator.js";

export function createPassthroughResult(
  data: unknown,
  context: ConversionContext,
): TranslationResult {
  return {
    success: true,
    data,
    compatibility: {
      compatible: true,
      warnings: [],
      unsupportedFeatures: [],
      transformations: [],
    },
    context,
    transformations: [],
  };
}

export function createSuccessResult(
  data: unknown,
  compatibility: CompatibilityResult,
  context: ConversionContext,
): TranslationResult {
  return {
    success: true,
    data,
    compatibility,
    context,
    transformations: context.transformationLog ?? [],
  };
}

export function createErrorResult(
  error: unknown,
  context: ConversionContext,
): TranslationResult {
  const translationError =
    error instanceof Error
      ? new TranslationError(error.message, "CONVERSION_FAILED", context, error)
      : new TranslationError(
          "Unknown conversion error",
          "CONVERSION_FAILED",
          context,
        );

  return {
    success: false,
    error: translationError,
    compatibility: {
      compatible: false,
      warnings: [],
      unsupportedFeatures: [],
      transformations: [],
    },
    context,
    transformations: context.transformationLog ?? [],
  };
}
