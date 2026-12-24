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
      contextLength:
        modelAny.context_length ??
        modelAny.max_input_tokens ??
        this.inferContextLength(model.id),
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

    const parameterSize = model.details.parameter_size ?? "Unknown";
    const quantizationLevel = model.details.quantization_level ?? "Q4_0";

    return {
      id: model.name,
      name: model.name,
      description: `${model.details.family} - ${parameterSize}`,
      contextLength: this.parseContextLength(parameterSize),
      size: model.size,
      quantization: quantizationLevel,
      family: model.details.family,
      capabilities,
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
        context_length: model.contextLength ?? metadata.context_length ?? 8192,
      };
    }

    return {
      id: model.id,
      canonical_slug: model.id.replace(/[^a-z0-9-]/gi, "-").toLowerCase(),
      hugging_face_id: null,
      name: model.name,
      created: (metadata.created as number) ?? Date.now(),
      description: model.description ?? `Model: ${model.name}`,
      context_length: model.contextLength ?? 8192,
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
    } as OpenAIModel;
  }

  toOllama(model: UniversalModel): OllamaModel {
    const now = new Date().toISOString();

    const metadata = model.metadata;
    const modifiedAt = metadata["modified_at"] as string | undefined;
    const digest = metadata["digest"] as string | undefined;
    const parentModel = metadata["parent_model"] as string | undefined;

    const family = model.family ?? this.inferFamily(model.id);
    const parameterSize = this.inferParameterSize(
      model.id,
      model.contextLength,
    );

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

    return {
      // Clients send this name back as the model. OpenRouter also has a display
      // name, which it doesn't accept in requests.
      name: model.id,
      model: model.id,
      modified_at: modifiedAt ?? now,
      size: model.size ?? this.estimateSize(parameterSize),
      digest: digest ?? this.generateDigest(model.id),
      details: {
        parent_model: parentModel,
        format: "gguf",
        family,
        families: [family],
        parameter_size: parameterSize,
        quantization_level: model.quantization ?? "Q4_0",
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

  private inferContextLength(modelId: string): number {
    const lowerModelId = modelId.toLowerCase();

    if (lowerModelId.includes("128k")) {
      return 128000;
    }
    if (lowerModelId.includes("32k")) {
      return 32000;
    }
    if (lowerModelId.includes("16k")) {
      return 16000;
    }
    if (lowerModelId.includes("8k")) {
      return 8000;
    }

    if (lowerModelId.includes("gpt-4")) {
      return 8192;
    }
    if (lowerModelId.includes("gpt-3.5")) {
      return 4096;
    }
    if (lowerModelId.includes("claude")) {
      if (lowerModelId.includes("claude-3")) {
        return 200000;
      }
      return 100000;
    }

    return 8192;
  }

  private parseContextLength(parameterSize: string): number {
    const match = parameterSize.match(/(\d+)B/i);
    if (match?.[1]) {
      const billions = parseInt(match[1], 10);
      if (billions >= 70) {
        return 32768;
      }
      if (billions >= 30) {
        return 16384;
      }
      if (billions >= 13) {
        return 8192;
      }
      return 4096;
    }
    return 8192;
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

  private inferParameterSize(modelId: string, contextLength?: number): string {
    const lowerModelId = modelId.toLowerCase();

    const match = lowerModelId.match(/(\d+)b/i);
    if (match) {
      return `${match[1]}B`;
    }

    if (lowerModelId.includes("gpt-4")) {
      return "175B";
    }
    if (lowerModelId.includes("gpt-3.5")) {
      return "20B";
    }
    if (lowerModelId.includes("claude-3")) {
      return "200B";
    }

    if (contextLength !== undefined) {
      if (contextLength >= 100000) {
        return "70B";
      }
      if (contextLength >= 32000) {
        return "34B";
      }
      if (contextLength >= 16000) {
        return "13B";
      }
    }

    return "7B";
  }

  private estimateSize(parameterSize: string): number {
    const match = parameterSize.match(/(\d+)B/i);
    if (match?.[1]) {
      const billions = parseInt(match[1], 10);
      return billions * 1_000_000_000 * 2;
    }
    return 7_000_000_000;
  }

  private generateDigest(modelId: string): string {
    const hash = Buffer.from(modelId).toString("base64").substring(0, 12);
    return `sha256:${hash}${"0".repeat(52)}`;
  }
}

export const modelConverter = new ModelConverterImpl();
