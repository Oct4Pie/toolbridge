import { logger } from "../../../logging/index.js";
import { noteReply } from "../../../utils/http/requestLog.js";
import { BaseStreamProcessor, CUT_OFF } from "../base/BaseStreamProcessor.js";
import {
  ollamaDoneChunk,
  ollamaTextChunk,
  ollamaToolCallChunk,
  toOllamaShape,
} from "../components/ollamaChunks.js";

import type {
  OllamaEndpoint,
  OllamaStreamChunkFields,
} from "../../../types/ollama.js";
import type { OpenAITool } from "../../../types/openai.js";
import type { CallDetector, Detected } from "../components/callDetector.js";
import type { Response } from "express";

export class OllamaLineJSONStreamProcessor extends BaseStreamProcessor {
  protected readonly processorName = "Ollama Line-JSON Processor";
  private readonly endpoint: OllamaEndpoint;
  private detector: CallDetector;

  constructor(res: Response, options: { endpoint?: OllamaEndpoint } = {}) {
    super(res);
    this.endpoint = options.endpoint ?? "chat";
    this.detector = this.createDetector();
    this.res.setHeader("Content-Type", "application/x-ndjson");
    this.res.setHeader("Cache-Control", "no-cache");
    this.res.setHeader("Connection", "keep-alive");
  }

  override setTools(tools?: OpenAITool[]): void {
    super.setTools(tools);
    this.detector = this.createDetector();
  }

  /** NDJSON has no comments, so this is an empty piece of text. */
  override keepAlive(): void {
    if (!this.isClosed()) {
      const model = this.state.model || "unknown-model";
      this.writeLine(ollamaTextChunk(this.endpoint, model, ""));
    }
  }

  processChunk(chunk: Buffer | string): void {
    if (this.isClosed()) {
      return;
    }

    this.state.buffer += chunk.toString("utf-8");
    const lines = this.state.buffer.split("\n");
    this.state.buffer = lines.pop() ?? "";

    for (const line of lines) {
      this.processLine(line);
    }
  }

  private processLine(line: string): void {
    if (!line.trim()) {
      return;
    }

    try {
      const ollamaResponse: OllamaStreamChunkFields = JSON.parse(line);
      this.handleOllamaChunk(ollamaResponse);
    } catch (e) {
      logger.warn(
        `[${this.processorName}] Failed to parse JSON line:`,
        (e as Error).message,
      );
    }
  }

  private writeLine(chunk: Record<string, unknown>): void {
    noteReply(this.res, chunk);
    try {
      this.res.write(`${JSON.stringify(chunk)}\n`);
    } catch (e) {
      logger.debug(
        `[${this.processorName}] Response already closed:`,
        (e as Error).message,
      );
    }
  }

  private writeDetected({ text, calls, firstIndex }: Detected): void {
    const model = this.state.model || "unknown-model";
    if (text) {
      this.writeLine(ollamaTextChunk(this.endpoint, model, text));
    }
    if (calls.length > 0) {
      this.writeLine(
        ollamaToolCallChunk(this.endpoint, model, calls, firstIndex),
      );
    }
  }

  private handleOllamaChunk(response: OllamaStreamChunkFields): void {
    if (this.isClosed()) {
      return;
    }
    if (response.model) {
      this.state.model = response.model;
    }
    const error = (response as { error?: unknown }).error;
    if (error) {
      this.fail(typeof error === "string" ? error : JSON.stringify(error));
      return;
    }

    const content =
      typeof response.message?.content === "string"
        ? response.message.content
        : typeof response.response === "string"
          ? response.response
          : "";
    const nativeToolCalls = (
      response.message as { tool_calls?: unknown } | undefined
    )?.tool_calls;
    const hasNativeToolCalls =
      Array.isArray(nativeToolCalls) && nativeToolCalls.length > 0;

    if (this.detector.hasCalls) {
      this.writeDetected(this.detector.add(content));
    } else {
      if (this.state.knownToolNames.length === 0 || hasNativeToolCalls) {
        const text = this.detector.release();
        this.writeDetected({ text, calls: [], firstIndex: 0 });
        if (!response.done) {
          this.writeLine(
            toOllamaShape(
              this.endpoint,
              response as unknown as Record<string, unknown>,
            ),
          );
        } else if (
          content ||
          hasNativeToolCalls ||
          response.message?.thinking
        ) {
          // The last line can have the end of the message too. finish() only
          // writes its statistics.
          const model = this.state.model || "unknown-model";
          this.writeLine(
            toOllamaShape(this.endpoint, {
              ...ollamaTextChunk("chat", model, content),
              message: { ...response.message, content },
            }),
          );
        }
      } else {
        const thinking =
          response.message?.thinking ??
          (response as { thinking?: unknown }).thinking;
        if (typeof thinking === "string" && thinking) {
          const base = ollamaTextChunk(
            this.endpoint,
            this.state.model || "unknown-model",
            "",
          );
          this.writeLine(
            this.endpoint === "chat"
              ? {
                  ...base,
                  message: { role: "assistant", content: "", thinking },
                }
              : { ...base, thinking },
          );
        }
        if (content) {
          this.writeDetected(this.detector.add(content));
        }
      }
    }

    if (response.done === true) {
      this.finish(response);
    }
  }

  private finish(last: OllamaStreamChunkFields | null): void {
    if (this.isClosed()) {
      return;
    }

    this.writeDetected(this.detector.finish());
    this.markClosed();

    const model = this.state.model || "unknown-model";
    this.writeLine(
      ollamaDoneChunk(this.endpoint, model, last ? this.stats(last) : {}),
    );
    try {
      this.res.end();
    } catch (e) {
      logger.debug(
        `[${this.processorName}] Response already closed:`,
        (e as Error).message,
      );
    }
  }

  stopEarly(): boolean {
    if (this.isClosed() || !this.detector.stopped) {
      return false;
    }
    this.finish(null);
    return true;
  }

  private stats(last: OllamaStreamChunkFields): Record<string, unknown> {
    const keys = [
      "done_reason",
      "total_duration",
      "load_duration",
      "prompt_eval_count",
      "prompt_eval_duration",
      "eval_count",
      "eval_duration",
      "context",
    ] as const;
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      if (last[key] !== undefined) {
        out[key] = last[key];
      }
    }
    return out;
  }

  // An Ollama stream that stops without done:true was cut off upstream.
  protected fail(message: string): void {
    if (this.isClosed()) {
      return;
    }
    logger.error(`[${this.processorName}] Upstream stream error: ${message}`);
    // A call that is cut off isn't run: its arguments aren't all there.
    const text = this.detector.release();
    this.writeDetected({ text, calls: [], firstIndex: 0 });
    this.markClosed();
    this.writeLine({ error: message });
    try {
      this.res.end();
    } catch (e) {
      logger.debug(
        `[${this.processorName}] Response already closed:`,
        (e as Error).message,
      );
    }
  }

  end(): void {
    if (this.state.buffer.trim() !== "") {
      const tail = this.state.buffer;
      this.state.buffer = "";
      this.processLine(tail);
    }
    this.fail(CUT_OFF);
  }

  close(): void {
    this.end();
  }
}
