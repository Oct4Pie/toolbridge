import { configService, translationService } from "../../services/index.js";
import { extractToolNames } from "../../translation/utils/formatUtils.js";
import {
  isRecord,
  type UnknownRecord,
} from "../../translation/utils/typeGuards.js";

import type { IncomingHttpHeaders } from "node:http";

/** What a large image costs. Models go by its dimensions, not its bytes. */
const IMAGE_TOKENS = 1600;

const isImage = (part: unknown): boolean =>
  isRecord(part) && part["type"] === "image_url";

/** Rough tokens of chat messages and tools: four characters a token. */
export function estimateTokens(messages: unknown, tools: unknown): number {
  let images = 0;
  const texts = (Array.isArray(messages) ? messages : []).map(
    (message: unknown) => {
      if (!isRecord(message)) {
        return message;
      }
      // Ollama has the images next to the text, OpenAI among its parts.
      const { images: attached, content, ...rest } = message;
      images += Array.isArray(attached) ? attached.length : 0;
      if (!Array.isArray(content)) {
        return { ...rest, content };
      }
      const others = content.filter((part) => !isImage(part));
      images += content.length - others.length;
      return { ...rest, content: others };
    },
  );
  const characters = JSON.stringify([texts, tools]).length;
  return Math.max(1, Math.ceil(characters / 4) + images * IMAGE_TOKENS);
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
      configService.shouldPassTools(headers, chatBody["model"]),
      configService.getToolFormat(headers, chatBody["model"]),
    );
    if (isRecord(sent)) {
      return estimateTokens(sent["messages"], sent["tools"]);
    }
  } catch {
    // Fall back to the request as the client sent it.
  }
  return estimateTokens(chatBody["messages"], tools);
}
