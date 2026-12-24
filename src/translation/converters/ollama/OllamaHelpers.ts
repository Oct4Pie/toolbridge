import { MODEL_MAPPINGS } from "../../types/providers.js";
import { isRecord, type UnknownRecord } from "../../utils/typeGuards.js";

import type { OllamaRequest } from "../../../types/ollama.js";

export function generateId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).substring(2, 15)}`;
}

export function parseOllamaTimestamp(timestamp: unknown): number {
  if (typeof timestamp === "string") {
    return Math.floor(new Date(timestamp).getTime() / 1000);
  }
  return Math.floor(Date.now() / 1000);
}

export function extractOllamaExtensions(
  request: Partial<OllamaRequest>,
): UnknownRecord {
  const extensions: UnknownRecord = {};

  if (typeof request.options?.num_predict === "number") {
    extensions["numPredict"] = request.options.num_predict;
  }
  if (typeof request.options?.num_ctx === "number") {
    extensions["numCtx"] = request.options.num_ctx;
  }
  if (request.keep_alive !== undefined) {
    extensions["keepAlive"] = request.keep_alive;
  }
  if (typeof request.think === "boolean" || typeof request.think === "string") {
    extensions["think"] = request.think;
  }
  if (isRecord(request.options)) {
    extensions["options"] = { ...request.options };
  }

  return extensions;
}

// Same mapping Ollama's own /v1 layer uses.
export function thinkFromEffort(effort: unknown): boolean | string | undefined {
  if (effort === "none") {
    return false;
  }
  if (effort === "minimal") {
    return "low";
  }
  if (effort === "xhigh" || effort === "max") {
    return "max";
  }
  return typeof effort === "string" ? effort : undefined;
}

export function effortFromThink(think: unknown): string | undefined {
  if (think === false) {
    return "none";
  }
  return typeof think === "string" ? think : undefined;
}

export function normalizeOllamaToolCalls(rawToolCalls: unknown): Array<{
  id?: string;
  name: string;
  arguments: string | Record<string, unknown>;
}> {
  if (!Array.isArray(rawToolCalls)) {
    return [];
  }

  const normalized: Array<{
    id?: string;
    name: string;
    arguments: string | Record<string, unknown>;
  }> = [];

  for (const entry of rawToolCalls) {
    if (!isRecord(entry)) {
      continue;
    }

    const functionCandidate = isRecord(entry["function"])
      ? (entry["function"] as UnknownRecord)
      : isRecord(entry["function_call"])
        ? (entry["function_call"] as UnknownRecord)
        : undefined;

    const nameCandidate =
      typeof functionCandidate?.["name"] === "string"
        ? (functionCandidate["name"] as string)
        : typeof entry["name"] === "string"
          ? (entry["name"] as string)
          : undefined;

    if (!nameCandidate) {
      continue;
    }

    const idCandidate =
      typeof entry["id"] === "string"
        ? (entry["id"] as string)
        : typeof functionCandidate?.["id"] === "string"
          ? (functionCandidate["id"] as string)
          : undefined;

    let argumentSource: unknown = functionCandidate?.["arguments"];
    if (argumentSource === undefined) {
      argumentSource = entry["arguments"];
    }

    let normalizedArguments: string | Record<string, unknown>;
    if (typeof argumentSource === "string") {
      normalizedArguments = argumentSource;
    } else if (isRecord(argumentSource)) {
      normalizedArguments = argumentSource as Record<string, unknown>;
    } else if (argumentSource !== undefined) {
      try {
        normalizedArguments = JSON.stringify(argumentSource);
      } catch {
        normalizedArguments = "{}";
      }
    } else {
      normalizedArguments = "{}";
    }

    const normalizedEntry: {
      id?: string;
      name: string;
      arguments: string | Record<string, unknown>;
    } = {
      name: nameCandidate,
      arguments: normalizedArguments,
    };

    if (typeof idCandidate === "string") {
      normalizedEntry.id = idCandidate;
    }

    normalized.push(normalizedEntry);
  }

  return normalized;
}

export async function resolveModel(model: string): Promise<string> {
  await Promise.resolve();
  const mapping = MODEL_MAPPINGS.find((m) => m.generic === model);
  if (
    mapping?.ollama !== undefined &&
    Array.isArray(mapping.ollama) &&
    mapping.ollama.length > 0
  ) {
    const firstModel = mapping.ollama[0];
    if (firstModel) {
      return firstModel;
    }
  }
  return model;
}

/** The data of an image_url part, or undefined if it is a link. */
export function imageData(part: object): string | undefined {
  const { image_url: image } = part as { image_url?: unknown };
  const url = isRecord(image) ? image["url"] : image;
  return typeof url === "string"
    ? /^data:[^,]*;base64,(.+)$/s.exec(url)?.[1]
    : undefined;
}
