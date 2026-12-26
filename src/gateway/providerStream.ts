import type { ProviderFormat, ProviderSettings } from "./settings.js";

export interface TokenUsage {
  promptTokens: number | null;
  completionTokens: number | null;
}

export function noUsage(): TokenUsage {
  return { promptTokens: null, completionTokens: null };
}

function tokens(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 2_147_483_647
    ? value
    : null;
}

export function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function readUsage(body: unknown, format: ProviderFormat): TokenUsage {
  const payload = asObject(body);
  const usage = asObject(payload["usage"]);
  return format === "openai"
    ? {
        promptTokens: tokens(usage["prompt_tokens"]),
        completionTokens: tokens(usage["completion_tokens"]),
      }
    : {
        promptTokens: tokens(payload["prompt_eval_count"]),
        completionTokens: tokens(payload["eval_count"]),
      };
}

export async function readBody(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    throw new Error("Invalid provider reply");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      length += value.byteLength;
      if (length > maxBytes) {
        throw new Error("Invalid provider reply");
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  // Avoid a fatal decoder error including any upstream response content.
  return Buffer.concat(chunks).toString("utf8");
}

class StreamFrames {
  private readonly decoder = new TextDecoder();
  private readonly encoder = new TextEncoder();
  private pending = "";
  private event: string[] = [];
  private eventSize = 0;
  private usage = noUsage();
  private answered = false;
  completed = false;
  /** A limit ended the stream after the answer had started. */
  tooLong = false;

  constructor(
    private readonly format: ProviderFormat,
    private readonly acceptUsage: (usage: TokenUsage) => void,
    private readonly answering: () => void,
  ) {}

  limitReached(): void {
    this.tooLong = this.answered;
  }

  *inspect(
    bytes: Uint8Array | undefined,
    finish: (status: number) => void,
  ): Generator<Uint8Array> {
    this.pending += this.decoder.decode(bytes, { stream: bytes !== undefined });
    let offset = 0;
    while (!this.completed) {
      const newline = this.pending.indexOf("\n", offset);
      if (newline === -1) {
        break;
      }
      const frame = this.line(
        this.pending.slice(offset, newline).replace(/\r$/, ""),
      );
      offset = newline + 1;
      if (frame) {
        yield this.encode(frame, finish);
      }
    }
    this.pending = this.pending.slice(offset);
    if (this.completed) {
      return;
    }
    if (this.pending.length > 1024 * 1024) {
      throw new Error("Invalid provider stream");
    }
    // NDJSON may end with a complete JSON value and no trailing newline.
    if (!bytes && this.format === "ollama" && this.pending) {
      const frame = this.line(this.pending);
      if (frame) {
        yield this.encode(frame, finish);
      }
    }
  }

  private encode(frame: string, finish: (status: number) => void): Uint8Array {
    if (this.completed) {
      finish(200);
    }
    return this.encoder.encode(frame);
  }

  private line(line: string): string | undefined {
    if (line.length > 1024 * 1024) {
      throw new Error("Invalid provider stream");
    }
    if (this.format === "ollama") {
      if (!line.trim()) {
        return undefined;
      }
      this.payload(line);
      return line + "\n";
    }
    return this.sseLine(line);
  }

  private sseLine(line: string): string | undefined {
    if (line.startsWith("data:")) {
      const data = line.slice(5).replace(/^ /, "");
      this.eventSize += data.length + 1;
      if (this.eventSize > 1024 * 1024) {
        throw new Error("Invalid provider stream");
      }
      this.event.push(data);
    } else if (!line && this.event.length) {
      const data = this.event.join("\n").trim();
      const multiline = this.event.length > 1;
      this.event = [];
      this.eventSize = 0;
      if (data === "[DONE]") {
        this.complete();
      } else {
        this.payload(data);
      }
      // The shared translators consume one JSON value per data line.
      return `data: ${multiline && !this.completed ? JSON.stringify(JSON.parse(data)) : data}\n\n`;
    }
    return undefined;
  }

  private payload(data: string): void {
    const payload = asObject(JSON.parse(data));
    if (payload["error"] || payload["object"] === "error") {
      throw new Error("Invalid provider stream");
    }
    this.answered = true;
    this.answering();
    const observed = readUsage(payload, this.format);
    this.usage = {
      promptTokens: observed.promptTokens ?? this.usage.promptTokens,
      completionTokens:
        observed.completionTokens ?? this.usage.completionTokens,
    };
    if (observed.promptTokens !== null || observed.completionTokens !== null) {
      this.acceptUsage(this.usage);
    }
    if (this.format === "ollama" && payload["done"] === true) {
      this.complete();
    }
  }

  private complete(): void {
    this.completed = true;
    this.acceptUsage(this.usage);
  }
}

async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  controller: AbortController,
  idleMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const idle = setTimeout(() => controller.abort(), idleMs);
  try {
    return await reader.read();
  } finally {
    clearTimeout(idle);
  }
}

interface StreamControl {
  call: StreamCall;
  controller: AbortController;
  /** `providerFailed` says whether the breaker should count it. */
  finish(status: number, providerFailed?: boolean): void;
  /** Called for every valid part of the answer. */
  answering(): void;
}

interface StreamCall {
  signal: AbortSignal;
  receivedUsage: (usage: TokenUsage) => void;
  streamFailed: () => void;
}

async function* providerFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  frames: StreamFrames,
  idleMs: number,
  { controller, finish }: StreamControl,
): AsyncGenerator<Uint8Array> {
  let totalBytes = 0;
  while (!frames.completed) {
    const next = await readChunk(reader, controller, idleMs);
    if (next.done) {
      yield* frames.inspect(undefined, finish);
      break;
    }
    totalBytes += next.value.byteLength;
    if (totalBytes > 64 * 1024 * 1024) {
      frames.limitReached();
      throw new Error("Invalid provider stream");
    }
    yield* frames.inspect(next.value, finish);
  }
  if (!frames.completed) {
    throw new Error("Incomplete provider stream");
  }
}

export async function* trackedStream(
  body: ReadableStream<Uint8Array>,
  provider: ProviderSettings,
  control: StreamControl,
): AsyncGenerator<Uint8Array> {
  const { call, controller, finish, answering } = control;
  const reader = body.getReader();
  const frames = new StreamFrames(
    provider.format,
    call.receivedUsage,
    answering,
  );
  const maxLifetime = setTimeout(() => {
    frames.limitReached();
    controller.abort();
  }, 600_000);
  const source = providerFrames(reader, frames, provider.streamIdleMs, control);
  // Only errors from reading count. A client that stops reading ends this at
  // the yield, with an error if it was in the middle of the answer.
  let failed = false;
  try {
    for (;;) {
      const next = await source.next().catch(() => {
        failed = !call.signal.aborted;
      });
      if (!next || next.done) {
        break;
      }
      yield next.value;
    }
    if (failed) {
      call.streamFailed();
      throw new Error("Provider stream ended before completion");
    }
  } finally {
    clearTimeout(maxLifetime);
    if (!frames.completed) {
      finish(failed ? 502 : 499, failed && !frames.tooLong);
    }
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}
