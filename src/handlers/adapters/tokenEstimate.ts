import { configService, translationService } from "../../services/index.js";
import { extractToolNames } from "../../translation/utils/formatUtils.js";
import {
  isRecord,
  type UnknownRecord,
} from "../../translation/utils/typeGuards.js";

import type { IncomingHttpHeaders } from "node:http";

function charsToTokens(value: unknown): number {
  return Math.max(1, Math.ceil(JSON.stringify(value).length / 4));
}

/**
 * Rough input tokens for a chat request as the backend gets it. In XML mode
 * that includes the tool instructions ToolBridge adds to the prompt, which
 * dominate short requests.
 */
export async function estimateBackendTokens(
  chatBody: UnknownRecord,
  headers: IncomingHttpHeaders,
): Promise<number> {
  const tools = Array.isArray(chatBody["tools"]) ? chatBody["tools"] : [];
  try {
    const sent = await translationService.translateRequest(
      structuredClone(chatBody),
      "openai",
      configService.getBackendMode(),
      extractToolNames(tools),
      configService.shouldPassTools(headers),
    );
    if (isRecord(sent)) {
      return charsToTokens([sent["messages"], sent["tools"]]);
    }
  } catch {
    // Fall back to the request as the client sent it.
  }
  return charsToTokens([chatBody["messages"], tools]);
}
