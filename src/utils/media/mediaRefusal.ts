export type MediaKind = "image" | "audio" | "video" | "file";

// Auth, quota and rate limit errors are never about an attachment.
const REFUSAL_STATUSES = new Set([400, 404, 415, 422, 500, 501]);

const MEDIA =
  "(?:images?|vision|audio|videos?|multi-?modal|files?|documents?|attachments?)";

// How backends say a model or endpoint cannot take a kind of input. An unknown
// wording leaves the error as it is, so add one here with a test.
const REFUSALS: readonly RegExp[] = [
  // vLLM: "x is not a multimodal model"
  /\bnot an? (?:multi-?modal|vision|audio|video)\b/i,
  // vLLM: "At most 0 image(s) may be provided in one prompt."
  /\bat most 0 (?:image|audio|video|file)/i,
  // vLLM: "Unknown part type: file", "Unsupported chat content part type: 'file'"
  // OpenAI: "Invalid content type. image_url is only supported by certain models."
  /\b(?:unknown|unsupported|invalid) (?:\w+ ){0,3}(?:part|content|input) ?type\b/i,
  // Rust servers: "unknown variant `image_url`, expected `text`"
  /\bunknown variant [`'"]?(?:image|input_audio|audio|video|file)/i,
  /\bdid not match any variant of untagged enum \w*content\b/i,
  // OpenRouter: "No endpoints found that support image input"
  new RegExp(`\\bno endpoints found that support (?:input )?${MEDIA}`, "i"),
  // llama.cpp: "image input is not supported"
  // Anthropic's OpenAI-compatible endpoint: "Audio content is not supported"
  new RegExp(
    `\\b${MEDIA}(?: inputs?| content)? (?:is|are) not (?:supported|enabled|accepted|allowed)\\b`,
    "i",
  ),
  new RegExp(
    `\\b(?:not|cannot|n't) (?:support|accept|process|handle) (?:\\w+ )?${MEDIA}\\b`,
    "i",
  ),
  // Ollama: "this model is missing data required for image input"
  /\bmissing data required for image input\b/i,
  /\bonly (?:supports?|accepts?) text\b/i,
];

// OpenAI names what the model takes instead of what it refused: "Content blocks
// are expected to be either text or image_url type."
const ACCEPTED_TYPES = /\bcontent blocks are expected to be (.+?) type\b/i;

// Complaints about one attachment. The model may accept the next one.
const ABOUT_ONE_ATTACHMENT =
  /\b(?:formats?|corrupt\w*|decod\w+|download\w*|urls?|too (?:large|big|long|many)|larger|size|resolution|dimensions?)\b|\b(?:image|audio|video|application)\//i;

const KIND_WORDS: ReadonlyArray<[MediaKind, RegExp]> = [
  ["image", /image|vision/i],
  ["audio", /audio/i],
  ["video", /video/i],
  ["file", /\bfiles?\b|document|\bpdf/i],
];

const namedKinds = (text: string): MediaKind[] =>
  KIND_WORDS.filter(([, word]) => word.test(text)).map(([kind]) => kind);

/** A name such as meta/llama-3.2-vision says nothing about the error. */
function withoutModelName(message: string, model: string): string {
  const names = [model, model.slice(model.lastIndexOf("/") + 1)]
    .filter(Boolean)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return names.length > 0
    ? message.replace(
        new RegExp(`(?<![\\w.-])(?:${names.join("|")})(?![\\w-])`, "gi"),
        "model",
      )
    : message;
}

/**
 * Which of the attachments sent the backend refused because the model cannot
 * take that kind, or none if the error is about anything else.
 */
export function refusedKinds(
  status: number | undefined,
  message: string | undefined,
  model: string,
  sent: readonly MediaKind[],
): MediaKind[] {
  if (!status || !REFUSAL_STATUSES.has(status) || !message) {
    return [];
  }
  const fullText = withoutModelName(message, model);
  const accepted = ACCEPTED_TYPES.exec(fullText)?.[1];
  if (accepted !== undefined) {
    const taken = namedKinds(accepted);
    return sent.filter((kind) => !taken.includes(kind));
  }
  // Elsewhere, the types a backend does take say nothing about what it refused.
  const text = fullText.replace(/\b(?:supported types|expected)\b.*$/is, "");
  if (
    ABOUT_ONE_ATTACHMENT.test(text) ||
    !REFUSALS.some((refusal) => refusal.test(text))
  ) {
    return [];
  }
  const named = namedKinds(text);
  // "not a multimodal model" names no kind, so it covers all of them.
  return named.length > 0
    ? sent.filter((kind) => named.includes(kind))
    : [...sent];
}
