import { isRecord } from "./typeGuards.js";

interface Message {
  role: string;
  content?: unknown;
}

const FROM_TOOL = "from a tool result]";

const isText = (part: unknown): boolean =>
  isRecord(part) && part["type"] === "text";

const isToolResult = ({ role }: Message): boolean =>
  role === "tool" || role === "function";

function partsOf(content: unknown): unknown[] {
  if (Array.isArray(content)) {
    return content;
  }
  return content ? [{ type: "text", text: content }] : [];
}

/**
 * Most chat APIs take only text in a tool result. This moves its images and
 * files to the user message after it, with a mark where each of them was.
 */
export function moveToolAttachments<T extends Message>(messages: T[]): T[] {
  const result: T[] = [];
  let moved: unknown[] = [];
  let count = 0;

  const withoutAttachments = (message: T): T => {
    const parts = partsOf(message.content);
    if (parts.every(isText)) {
      return message;
    }
    const texts = parts.map((part) => {
      if (isRecord(part) && isText(part)) {
        return part["text"];
      }
      const name = `attachment ${++count}`;
      moved.push({ type: "text", text: `[${name}, ${FROM_TOOL}` }, part);
      return `[${name}]`;
    });
    return { ...message, content: texts.join("\n") };
  };

  for (const message of messages) {
    if (isToolResult(message)) {
      result.push(withoutAttachments(message));
      continue;
    }
    if (moved.length === 0) {
      result.push(message);
      continue;
    }
    if (message.role === "user") {
      const content = [...moved, ...partsOf(message.content)];
      result.push({ ...message, content });
    } else {
      result.push({ role: "user", content: moved } as T, message);
    }
    moved = [];
  }
  return moved.length > 0
    ? [...result, { role: "user", content: moved } as T]
    : result;
}

/** Whether this many attachments of a message can all come from tools. */
export function areFromTools(message: Message, attachments: number): boolean {
  const marks = partsOf(message.content).flatMap((part) =>
    isRecord(part) && typeof part["text"] === "string"
      ? part["text"].split(FROM_TOOL).slice(1)
      : [],
  );
  return isToolResult(message) || marks.length >= attachments;
}

/** The data of an image_url part, or undefined if it is a link. */
export function imageData(part: object): string | undefined {
  const { image_url: image } = part as { image_url?: unknown };
  const url = isRecord(image) ? image["url"] : image;
  return typeof url === "string"
    ? /^data:[^,]*;base64,(.+)$/s.exec(url)?.[1]
    : undefined;
}
