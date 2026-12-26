import {
  isRecord,
  type UnknownRecord,
} from "../../translation/utils/typeGuards.js";

/** The end of a stream from an OpenAI-compatible backend. */
export const DONE = "[DONE]";

const firstChoice = (reply: UnknownRecord): UnknownRecord | undefined => {
  const choices = Array.isArray(reply["choices"]) ? reply["choices"] : [];
  return isRecord(choices[0]) ? choices[0] : undefined;
};

/** The message of a reply or a piece of one, from OpenAI or Ollama backends. */
function messageOf(reply: UnknownRecord): UnknownRecord {
  const choice = firstChoice(reply);
  const message = choice
    ? (choice["delta"] ?? choice["message"])
    : reply["message"];
  return isRecord(message) ? message : {};
}

export function textOf(reply: UnknownRecord): string {
  const { content } = messageOf(reply);
  return typeof content === "string" ? content : "";
}

export function hasNativeCalls(reply: UnknownRecord): boolean {
  const calls = messageOf(reply)["tool_calls"];
  return Array.isArray(calls) && calls.length > 0;
}

/** Why the model stopped, once it has. */
export const finishOf = (reply: UnknownRecord): unknown =>
  firstChoice(reply)?.["finish_reason"] ??
  reply["done_reason"] ??
  (reply["done"] === true ? "stop" : undefined);

/** The same reply, or the same piece of one, with another text. */
export function withText(reply: UnknownRecord, content: string): UnknownRecord {
  const message = { ...messageOf(reply), content };
  const choice = firstChoice(reply);
  if (!choice) {
    return { ...reply, message };
  }
  const key = isRecord(choice["delta"]) ? "delta" : "message";
  return { ...reply, choices: [{ ...choice, [key]: message }] };
}

/** A piece of a stream that has only text, made from another piece. */
export function textPiece(
  piece: UnknownRecord,
  content: string,
): UnknownRecord {
  if (Array.isArray(piece["choices"])) {
    const { usage: _usage, ...rest } = piece;
    const choice = { index: 0, delta: { content }, finish_reason: null };
    return { ...rest, choices: [choice] };
  }
  return {
    model: piece["model"],
    created_at: piece["created_at"],
    message: { role: "assistant", content },
    done: false,
  };
}

/** Reads a line of a stream: a piece of the reply, its end, or neither. */
export function parseLine(
  line: string,
): UnknownRecord | typeof DONE | undefined {
  const data = line.replace(/^data:/, "").trim();
  if (data === DONE) {
    return DONE;
  }
  try {
    const parsed: unknown = JSON.parse(data);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Writes a piece in the format of the stream that `line` is from. */
export const formatLike = (line: string, piece: UnknownRecord): string =>
  line.startsWith("data:")
    ? `data: ${JSON.stringify(piece)}\n\n`
    : `${JSON.stringify(piece)}\n`;
