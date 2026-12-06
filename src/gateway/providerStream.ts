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

  *inspect(bytes?: Uint8Array): Generator<string> {
    this.pending += this.decoder.decode(bytes, { stream: bytes !== undefined });
    let offset = 0;
    while (!this.completed) {
      const newline = this.pending.indexOf("\n", offset);
      if (newline === -1) { break; }
      const frame = this.line(this.pending.slice(offset, newline).replace(/\r$/, ""));
      offset = newline + 1;
      if (frame) { yield frame; }
    }
    this.pending = this.pending.slice(offset);
    if (this.completed) { return; }
    if (this.pending.length > 1024 * 1024) { throw new Error("Invalid provider stream"); }
    // NDJSON may end with a complete JSON value and no trailing newline.
    if (!bytes && this.format === "ollama" && this.pending) {
      const frame = this.line(this.pending);
      if (frame) { yield frame; }
    }
  }

  private line(line: string): string | undefined {
    if (line.length > 1024 * 1024) { throw new Error("Invalid provider stream"); }
    if (this.format === "ollama") {
      if (!line.trim()) { return undefined; }
      this.payload(line);
      return line + "\n";
    }
    if (line.startsWith("data:")) {
      const data = line.slice(5).replace(/^ /, "");
      this.eventSize += data.length + 1;
      if (this.eventSize > 1024 * 1024) { throw new Error("Invalid provider stream"); }
      this.event.push(data);
    } else if (!line && this.event.length) {
      const data = this.event.join("\n").trim();
      const multiline = this.event.length > 1;
      this.event = [];
      this.eventSize = 0;
      if (data === "[DONE]") { this.complete(); }
      else { this.payload(data); }
      // The shared translators consume one JSON value per data line.
      return `data: ${multiline && !this.completed ? JSON.stringify(JSON.parse(data)) : data}\n\n`;
    }
    return undefined;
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
  const encoder = new TextEncoder();
  const maxLifetime = setTimeout(() => controller.abort(), 600_000);
  let totalBytes = 0;
  try {
    while (!frames.completed) {
      const next = await readChunk(reader, controller, provider.streamIdleMs);
      totalBytes += next.value?.byteLength ?? 0;
      if (totalBytes > 64 * 1024 * 1024) { throw new Error("Invalid provider stream"); }
      for (const frame of frames.inspect(next.value)) {
        if (frames.completed) { finish(200); }
        yield encoder.encode(frame);
      }
      if (next.done) { break; }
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

