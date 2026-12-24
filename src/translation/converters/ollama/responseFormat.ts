import { logger } from "../../../logging/index.js";
import { isRecord } from "../../utils/typeGuards.js";

import type { BackendError, OllamaRequest } from "../../../types/index.js";
import type { GenericResponseFormat } from "../../types/index.js";

const OLLAMA_TYPES = new Set<unknown>(["text", "json_object", "json_schema"]);

/** Without the grammar that a client asks for, the reply would be free text. */
export function refuseFormatsOllamaLacks(body: object): void {
  const { response_format: format } = body as { response_format?: unknown };
  if (isRecord(format) && !OLLAMA_TYPES.has(format["type"])) {
    const error: BackendError = new Error(
      `Ollama doesn't support response_format "${String(format["type"])}". Use "json_schema" or "json_object".`,
    );
    error.status = 400;
    throw error;
  }
}

/** Ollama's `format`: "json" or a JSON schema. */
export function toOllamaFormat(
  responseFormat: GenericResponseFormat | undefined,
): Pick<OllamaRequest, "format"> {
  if (responseFormat === undefined || responseFormat === "text") {
    return {};
  }
  if (responseFormat === "json_object") {
    return { format: "json" };
  }
  const { type, json_schema: named } = responseFormat;
  const { schema } = isRecord(named) ? named : responseFormat;
  if (isRecord(schema)) {
    return { format: schema };
  }
  if (type === "json_object" || type === "json_schema") {
    return { format: "json" };
  }
  // Only from the gateway, where other providers of the route may support it.
  if (type !== "text") {
    logger.warn(`[OLLAMA] response_format "${type}" is left out for Ollama.`);
  }
  return {};
}
