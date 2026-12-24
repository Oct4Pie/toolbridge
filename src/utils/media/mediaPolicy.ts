import { logger } from "../../logging/index.js";
import { configService } from "../../services/configService.js";
import { imageData } from "../../translation/converters/ollama/OllamaHelpers.js";
import { areFromTools } from "../../translation/utils/toolAttachments.js";

import { refusedKinds, type MediaKind } from "./mediaRefusal.js";

import type { BackendError } from "../../types/index.js";

type JsonObject = Record<string, unknown>;

const PART_KINDS = new Map<unknown, MediaKind>([
  ["image_url", "image"],
  ["image_file", "image"],
  ["input_audio", "audio"],
  ["audio_url", "audio"],
  ["video_url", "video"],
  ["file", "file"],
]);

const PLURALS: Record<MediaKind, string> = {
  image: "images",
  audio: "audio",
  video: "video",
  file: "files",
};

// Refusals already seen, as backend|model|kind. In memory only, so a restart
// gives every model a clean attempt.
const refused = new Set<string>();
const warned = new Set<string>();

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const partKind = (part: unknown): MediaKind | undefined =>
  isObject(part) ? PART_KINDS.get(part["type"]) : undefined;

/** The kinds of attachment one message carries, one entry per attachment. */
function messageMedia(message: unknown): MediaKind[] {
  if (!isObject(message)) {
    return [];
  }
  const { content, images } = message;
  return [
    ...(Array.isArray(content) ? content : []).flatMap(
      (part) => partKind(part) ?? [],
    ),
    // Ollama keeps images next to the text.
    ...(Array.isArray(images) ? images : []).map((): MediaKind => "image"),
  ];
}

/** Whether the user attached something, and not only the tools. */
const hasUserMedia = (message: unknown): boolean =>
  isObject(message) &&
  !areFromTools(
    { role: String(message["role"]), content: message["content"] },
    messageMedia(message).length,
  );

function messagesOf(payload: object): unknown[] {
  const { messages } = payload as { messages?: unknown };
  return Array.isArray(messages) ? messages : [];
}

function modelOf(payload: object): string {
  const { model } = payload as { model?: unknown };
  return typeof model === "string" ? model : "";
}

function omissionNote(omitted: MediaKind[], model: string): string {
  const kinds = [...new Set(omitted)];
  const counts = kinds.map((kind) => {
    const count = omitted.filter((other) => other === kind).length;
    return `${count} ${kind === "audio" ? "audio clip" : kind}${count === 1 ? "" : "s"}`;
  });
  const refusedNames = kinds.map((kind) => PLURALS[kind]).join(" or ");
  return `[${counts.join(" and ")} omitted: ${model || "this model"} does not accept ${refusedNames}]`;
}

function omitFromMessage(
  message: unknown,
  kinds: ReadonlySet<MediaKind>,
  model: string,
): unknown {
  const omitted = messageMedia(message).filter((kind) => kinds.has(kind));
  if (!isObject(message) || omitted.length === 0) {
    return message;
  }
  const note = omissionNote(omitted, model);
  const { images, ...rest } = message;
  const kept = {
    ...rest,
    ...(images !== undefined && !kinds.has("image") && { images }),
  };
  const content = message["content"];
  if (!Array.isArray(content)) {
    return {
      ...kept,
      content:
        typeof content === "string" && content ? `${content}\n\n${note}` : note,
    };
  }
  // The note takes the place of the first omitted part.
  const isOmitted = (part: unknown): boolean => {
    const kind = partKind(part);
    return kind !== undefined && kinds.has(kind);
  };
  const first = content.findIndex(isOmitted);
  return {
    ...kept,
    content: content.flatMap((part: unknown, index) =>
      index === first
        ? [{ type: "text", text: note }]
        : isOmitted(part)
          ? []
          : [part],
    ),
  };
}

/** A copy of the payload with those kinds of attachment replaced by a note. */
function omitMedia<P extends object>(
  payload: P,
  kinds: ReadonlySet<MediaKind>,
): P {
  const model = modelOf(payload);
  return {
    ...payload,
    messages: messagesOf(payload).map((message) =>
      omitFromMessage(message, kinds, model),
    ),
  };
}

/** Warns once per model and kind: clients send the same attachment every turn. */
function warnOnce(model: string, kinds: Iterable<MediaKind>): void {
  for (const kind of kinds) {
    const key = `${model}|${kind}`;
    if (!warned.has(key)) {
      warned.add(key);
      logger.warn(
        `[MEDIA] ${model || "The model"} does not accept ${PLURALS[kind]}. Sending a text note instead.`,
      );
    }
  }
}

/**
 * Sends a chat payload. With media.policy "strip", an attachment the backend
 * refuses is replaced by a text note and the request sent again, once per kind.
 * The refusal is remembered only if that works: if it fails as well, the
 * attachment was not the reason. What a tool returned is replaced with any
 * policy: the user can't take it back, so the error would come every turn.
 */
export async function sendWithMediaPolicy<P extends object, T>(
  payload: P,
  backend: string,
  send: (payload: P) => Promise<T>,
): Promise<T> {
  const messages = messagesOf(payload);
  const carried = new Set(messages.flatMap(messageMedia));
  const fixed =
    configService.getMediaPolicy() !== "strip" && messages.some(hasUserMedia);
  if (fixed || carried.size === 0) {
    return send(payload);
  }

  const model = modelOf(payload);
  const keyOf = (kind: MediaKind): string => `${backend}|${model}|${kind}`;
  const omit = new Set([...carried].filter((kind) => refused.has(keyOf(kind))));

  for (;;) {
    try {
      const response = await send(
        omit.size > 0 ? omitMedia(payload, omit) : payload,
      );
      omit.forEach((kind) => refused.add(keyOf(kind)));
      warnOnce(model, omit);
      return response;
    } catch (error: unknown) {
      const { status, upstreamMessage } = error as Partial<BackendError>;
      const sent = [...carried].filter((kind) => !omit.has(kind));
      const newlyRefused = refusedKinds(status, upstreamMessage, model, sent);
      if (newlyRefused.length === 0) {
        throw error;
      }
      newlyRefused.forEach((kind) => omit.add(kind));
    }
  }
}

function hasImageLink(message: unknown): boolean {
  const content = isObject(message) ? message["content"] : undefined;
  return (
    Array.isArray(content) &&
    content.some(
      (part) =>
        isObject(part) &&
        part["type"] === "image_url" &&
        imageData(part) === undefined,
    )
  );
}

/**
 * Ollama messages have no field for audio, video or files, so the conversion
 * drops them. With media.policy "strip", leave a note for the model instead.
 * The conversion does that itself for a link to an image, and without "strip"
 * the client is told.
 */
export function prepareMediaForOllama<T extends object>(body: T): T {
  if (
    configService.getMediaPolicy() !== "strip" &&
    messagesOf(body).some(
      (message) => hasImageLink(message) && hasUserMedia(message),
    )
  ) {
    const error: BackendError = new Error(
      'Ollama takes image data, not links. Send the image as a data: URL, or set media.policy to "strip" to leave it out.',
    );
    error.status = 400;
    throw error;
  }
  const dropped = new Set(
    messagesOf(body)
      .flatMap(messageMedia)
      .filter((kind) => kind !== "image"),
  );
  if (configService.getMediaPolicy() !== "strip" || dropped.size === 0) {
    return body;
  }
  warnOnce(modelOf(body), dropped);
  return omitMedia(body, dropped);
}

/** Test hook. */
export function forgetRefusedMedia(): void {
  refused.clear();
  warned.clear();
}
