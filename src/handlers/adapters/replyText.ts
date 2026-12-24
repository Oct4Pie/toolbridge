import {
  isRecord,
  type UnknownRecord,
} from "../../translation/utils/typeGuards.js";

function partsText(content: unknown, type: "text" | "refusal"): string {
  return (Array.isArray(content) ? content : [])
    .filter(isRecord)
    .filter((part) => part["type"] === type && typeof part[type] === "string")
    .map((part) => part[type])
    .join("");
}

/**
 * The text and the refusal in a chat message, or in a streamed piece of one.
 * Some backends send the content as a list of parts.
 */
export function replyText({ content, refusal }: UnknownRecord): {
  text: string;
  refusal: string;
} {
  return {
    text: typeof content === "string" ? content : partsText(content, "text"),
    refusal:
      typeof refusal === "string" ? refusal : partsText(content, "refusal"),
  };
}
