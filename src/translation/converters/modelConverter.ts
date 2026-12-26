import { createHash } from "node:crypto";

import type {
  ModelConverter,
  OpenAIModel,
  OllamaModel,
  UniversalModel,
} from "../types/models.js";

// Model lists from OpenAI, Anthropic and most gateways carry no modality data,
// so the id decides: open vision families (llama3.2-vision, qwen2.5-vl,
// qwen2.5vl:7b, internvl, llava, pixtral) and hosted families that take images
// (gpt-4, gpt-5, o3, o4, claude-, gemini-).
const VISION_MODEL_ID =
  /vision|(?:^|[^a-z]|intern)vl(?:[^a-z]|$)|llava|pixtral|gpt-[45]|(?:^|[^a-z0-9])o[34](?![a-z0-9])|claude-(?!2|instant)|gemini-/i;
// Variants of those families that do not read images: audio, speech,
// transcription, realtime, embedding and image-generation models, and o3-mini.
const NOT_VISION_MODEL_ID =
  /audio|tts|transcribe|realtime|embed|image|(?:^|[^a-z0-9])o3-mini/i;

function looksLikeVisionModel(modelId: string): boolean {
  return VISION_MODEL_ID.test(modelId) && !NOT_VISION_MODEL_ID.test(modelId);
}

// A backend that lists input modalities (OpenRouter) or an image_input
// capability (Anthropic) knows better.
function declaredVision(
  model: {
    architecture?: { input_modalities?: unknown };
    capabilities?: { image_input?: { supported?: unknown } };
  },
  fallback: boolean,
): boolean {
  const inputModalities = model.architecture?.input_modalities;
  if (Array.isArray(inputModalities)) {
    return inputModalities.includes("image");
  }
  const imageInput = model.capabilities?.image_input?.supported;
  return typeof imageInput === "boolean" ? imageInput : fallback;
}

// What backends call it: OpenRouter, Anthropic, vLLM, Groq and Mistral.
const CONTEXT_LENGTH_FIELDS = [
  "context_length",
  "max_input_tokens",
  "max_model_len",
  "context_window",
  "max_context_length",
];

function declaredContextLength(model: object): { contextLength?: number } {
  const fields = model as Record<string, unknown>;
  const contextLength = CONTEXT_LENGTH_FIELDS.map((name) => fields[name]).find(
    (value): value is number => typeof value === "number" && value > 0,
  );
  return contextLength === undefined ? {} : { contextLength };
}

/** The size in a name such as qwen2.5-1.5b or mixtral:8x7b, if it has one. */
function parameterSizeIn(modelId: string): string {
  const [, size] =
    /(?:^|[^a-z0-9.])((?:\d+x)?\d+(?:\.\d+)?)b(?![a-z0-9])/i.exec(modelId) ??
    [];
  return size ? `${size}B` : "";
}

/** The time `model` was made, in seconds. */
function createdAt({ created, modified_at }: Record<string, unknown>): number {
  if (typeof created === "number") {
    return created;
  }
  const modified = Date.parse(String(modified_at));
  return Math.floor((Number.isNaN(modified) ? Date.now() : modified) / 1000);
}

function modalities(vision: boolean): {
  modality: string;
  input_modalities: string[];
} {
  return vision
    ? { modality: "text+image->text", input_modalities: ["text", "image"] }
    : { modality: "text->text", input_modalities: ["text"] };
}

class ModelConverterImpl implements ModelConverter {
  fromOpenAI(model: OpenAIModel): UniversalModel {
    const capabilities = this.inferCapabilitiesFromModelId(model.id);

    const modelAny = model as any;

    capabilities.vision = declaredVision(modelAny, capabilities.vision);

    if (
      Array.isArray(modelAny.supported_parameters) &&
      modelAny.supported_parameters.length > 0
    ) {
      const supportedParams = new Set<string>(
        modelAny.supported_parameters as string[],
      );
      const supportsNativeTools =
        supportedParams.has("tools") || supportedParams.has("tool_choice");

      capabilities.tools = supportsNativeTools;
      capabilities.functionCalling = supportsNativeTools;
    }

    const result: UniversalModel = {
      id: model.id,
      name: modelAny.name ?? model.id,
      description: modelAny.description ?? `OpenAI model: ${model.id}`,
      ...declaredContextLength(model),
      capabilities,
      metadata: {
        ...model,
      },
    };

    if (modelAny.pricing) {
      result.pricing = {
        promptTokens: parseFloat(modelAny.pricing.prompt) || 0,
        completionTokens: parseFloat(modelAny.pricing.completion) || 0,
      };
    }

    return result;
  }

  fromOllama(model: OllamaModel): UniversalModel {
    const capabilities = {
      chat: true,
      completion: true,
      embedding: model.details.family?.toLowerCase().includes("embed") ?? false,
      vision:
        (model.details.families?.some((f) => {
          const family = f.toLowerCase();
          // llava-style models list their image encoder as the "clip" family.
          return family.includes("vision") || family === "clip";
        }) ??
          false) ||
        looksLikeVisionModel(model.name),
      tools: true,
      functionCalling: true,
    };

    const { family, parameter_size, quantization_level } = model.details;

    return {
      id: model.name,
      name: model.name,
      description:
        [family, parameter_size].filter(Boolean).join(" - ") ||
        `Ollama model: ${model.name}`,
      size: model.size,
      quantization: quantization_level,
      family,
      capabilities,
      listed: model,
      metadata: {
        model: model.model,
        modified_at: model.modified_at,
        digest: model.digest,
        details: model.details,
      },
    };
  }

  toOpenAI(model: UniversalModel): OpenAIModel {
    const metadata = model.metadata as any;
    if (metadata.canonical_slug || metadata.architecture) {
      return {
        ...metadata,
        id: model.id,
        name: model.name,
        description: model.description ?? metadata.description ?? "",
        ...(model.contextLength && { context_length: model.contextLength }),
      };
    }

    return {
      object: "model",
      canonical_slug: model.id.replace(/[^a-z0-9-]/gi, "-").toLowerCase(),
      hugging_face_id: null,
      created: createdAt(metadata),
      description: model.description ?? `Model: ${model.name}`,
      architecture: {
        ...(modalities(model.capabilities.vision) as any),
        output_modalities: ["text"] as any,
        tokenizer: "Other" as any,
        instruct_type: null,
      },
      pricing: {
        prompt: model.pricing?.promptTokens?.toString() ?? "0",
        completion: model.pricing?.completionTokens?.toString() ?? "0",
      },
      top_provider: {
        context_length: model.contextLength ?? null,
        max_completion_tokens: null,
        is_moderated: false,
      },
      per_request_limits: null,
      supported_parameters: [],
      default_parameters: null,
      // Ollama's own fields mean nothing to an OpenAI client.
      ...(model.listed ? {} : metadata),
      id: model.id,
      name: model.name,
      ...(model.contextLength && { context_length: model.contextLength }),
    } as OpenAIModel;
  }

  toOllama(model: UniversalModel): OllamaModel {
    const capabilityList: string[] = [];
    capabilityList.push("tools");
    if (model.capabilities.chat) {
      capabilityList.push("chat");
    }
    if (model.capabilities.completion) {
      capabilityList.push("completion");
    }

    if (model.capabilities.functionCalling) {
      capabilityList.push("function_calling");
    }
    if (model.capabilities.embedding) {
      capabilityList.push("embedding");
    }
    if (model.capabilities.vision) {
      capabilityList.push("vision");
    }

    if (model.listed) {
      return {
        ...model.listed,
        capabilities: [
          ...new Set([...(model.listed.capabilities ?? []), ...capabilityList]),
        ],
      };
    }

    // Ollama clients expect these fields, so what isn't known is empty.
    const family = model.family ?? this.inferFamily(model.id);
    return {
      // Clients send this name back as the model. OpenRouter also has a display
      // name, which it doesn't accept in requests.
      name: model.id,
      model: model.id,
      modified_at: new Date(createdAt(model.metadata) * 1000).toISOString(),
      size: model.size ?? 0,
      digest: createHash("sha256").update(model.id).digest("hex"),
      details: {
        format: "",
        family,
        families: [family],
        parameter_size: parameterSizeIn(model.id),
        quantization_level: model.quantization ?? "",
      },
      capabilities: capabilityList,
    };
  }

  private inferCapabilitiesFromModelId(
    modelId: string,
  ): UniversalModel["capabilities"] {
    const lowerModelId = modelId.toLowerCase();
    const isEmbeddingModel = lowerModelId.includes("embed");

    return {
      chat: !isEmbeddingModel,
      completion: !isEmbeddingModel,
      embedding: isEmbeddingModel,
      vision: looksLikeVisionModel(lowerModelId),
      tools: !isEmbeddingModel,
      functionCalling: !isEmbeddingModel,
    };
  }

  private inferFamily(modelId: string): string {
    const lowerModelId = modelId.toLowerCase();

    if (lowerModelId.includes("gpt")) {
      return "gpt";
    }
    if (lowerModelId.includes("claude")) {
      return "claude";
    }
    if (lowerModelId.includes("llama")) {
      return "llama";
    }
    if (lowerModelId.includes("mistral")) {
      return "mistral";
    }
    if (lowerModelId.includes("gemma")) {
      return "gemma";
    }
    if (lowerModelId.includes("qwen")) {
      return "qwen";
    }
    if (lowerModelId.includes("deepseek")) {
      return "deepseek";
    }

    return "unknown";
  }
}

export const modelConverter = new ModelConverterImpl();
