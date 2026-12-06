import type { ProviderFormat, ProviderSettings } from "./settings.js";

export interface TokenUsage {
  promptTokens: number | null;
  completionTokens: number | null;
}

export function noUsage(): TokenUsage {
  return { promptTokens: null, completionTokens: null };
}

function tokens(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647
    ? value : null;
}

export function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function readUsage(body: unknown, format: ProviderFormat): TokenUsage {
  const payload = asObject(body);
  const usage = asObject(payload["usage"]);
  return format === "openai"
    ? { promptTokens: tokens(usage["prompt_tokens"]), completionTokens: tokens(usage["completion_tokens"]) }
    : { promptTokens: tokens(payload["prompt_eval_count"]), completionTokens: tokens(payload["eval_count"]) };
}

class StreamFrames {
  private readonly decoder = new TextDecoder();
  private pending = "";
  private event: string[] = [];
  private eventSize = 0;
  private usage = noUsage();
  completed = false;

  constructor(private readonly format: ProviderFormat, private readonly acceptUsage: (usage: TokenUsage) => void) {}

  inspect(bytes?: Uint8Array): void {
    this.pending += this.decoder.decode(bytes, { stream: bytes !== undefined });
    let newline = this.pending.indexOf("\n");
    let offset = 0;
    while (newline !== -1 && !this.completed) {
      this.line(this.pending.slice(offset, newline).replace(/\r$/, ""));
      offset = newline + 1;
      newline = this.pending.indexOf("\n", offset);
    }
    this.pending = this.pending.slice(offset);
    if (this.pending.length > 1024 * 1024) { throw new Error("Invalid provider stream"); }
    if (!bytes && !this.completed) {
      if (this.pending) { this.line(this.pending); }
      if (!this.completed && this.format === "openai") { this.line(""); }
    }
  }

  private line(line: string): void {
    if (this.format === "ollama") {
      if (line.trim()) { this.payload(line); }
      return;
    }
    if (line.startsWith("data:")) {
      const data = line.slice(5).replace(/^ /, "");
      this.eventSize += data.length;
      if (this.eventSize > 1024 * 1024) { throw new Error("Invalid provider stream"); }
      this.event.push(data);
    } else if (!line && this.event.length) {
      const data = this.event.join("\n");
      this.event = [];
      this.eventSize = 0;
      if (data.trim() === "[DONE]") { this.complete(); }
      else { this.payload(data); }
    }
  }

  private payload(data: string): void {
    const payload = asObject(JSON.parse(data));
    if (payload["error"] || payload["object"] === "error") { throw new Error("Invalid provider stream"); }
    const observed = readUsage(payload, this.format);
    this.usage = {
      promptTokens: observed.promptTokens ?? this.usage.promptTokens,
      completionTokens: observed.completionTokens ?? this.usage.completionTokens,
    };
    if (observed.promptTokens !== null || observed.completionTokens !== null) { this.acceptUsage(this.usage); }
    if (this.format === "ollama" && payload["done"] === true) { this.complete(); }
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
  try { return await reader.read(); } finally { clearTimeout(idle); }
}

interface StreamControl {
  call: StreamCall;
  controller: AbortController;
  finish(status: number): void;
}

interface StreamCall {
  signal: AbortSignal;
  receivedUsage: (usage: TokenUsage) => void;
  streamFailed: () => void;
}

export async function* trackedStream(
  body: ReadableStream<Uint8Array>,
  provider: ProviderSettings,
  { call, controller, finish }: StreamControl,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  const frames = new StreamFrames(provider.format, call.receivedUsage);
  const maxLifetime = setTimeout(() => controller.abort(), 600_000);
  let totalBytes = 0;
  try {
    while (!frames.completed) {
      const next = await readChunk(reader, controller, provider.streamIdleMs);
      if (next.done) {
        frames.inspect();
        break;
      }
      totalBytes += next.value.byteLength;
      if (totalBytes > 64 * 1024 * 1024) { throw new Error("Invalid provider stream"); }
      frames.inspect(next.value);
      if (frames.completed) { finish(200); }
      // Readable.from() with objectMode disabled preserves chunk boundaries for the existing translator.
      yield next.value;
    }
    if (!frames.completed) { throw new Error("Incomplete provider stream"); }
    finish(200);
  } catch {
    if (!call.signal.aborted) {
      call.streamFailed();
      finish(502);
      throw new Error("Provider stream ended before completion");
    }
  } finally {
    clearTimeout(maxLifetime);
    finish(frames.completed ? 200 : call.signal.aborted ? 499 : 502);
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

