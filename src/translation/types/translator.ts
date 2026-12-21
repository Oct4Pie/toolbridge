import type { TranslationError } from "./generic.js";
import type {
  LLMProvider,
  ConversionContext,
  CompatibilityResult,
} from "./index.js";

export interface TranslationOptions {
  from: LLMProvider;
  to: LLMProvider;
  request: unknown;
  context?: Partial<ConversionContext>;
  strict?: boolean;
}

export interface TranslationResult {
  success: boolean;
  data?: unknown;
  error?: TranslationError;
  compatibility: CompatibilityResult;
  context: ConversionContext;
  transformations: Array<{
    step: string;
    description: string;
    timestamp: number;
  }>;
}
