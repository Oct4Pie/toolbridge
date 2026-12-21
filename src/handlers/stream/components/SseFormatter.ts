import { logger } from "../../../logging/index.js";
import { formatSSEChunk } from "../../../utils/http/index.js";

export class SseFormatter {
  formatChunk(data: unknown): string {
    return formatSSEChunk(data);
  }

  formatDone(): string {
    return "data: [DONE]\n\n";
  }

  formatError(error: string, code: string = "STREAM_ERROR"): string {
    const errorChunk = {
      error: {
        message: error,
        code,
      },
    };

    logger.debug(`[SSE FORMATTER] Formatting error: ${error} (${code})`);

    return formatSSEChunk(errorChunk);
  }

  formatContentDelta(
    content: string,
    model: string,
    index: number = 0,
  ): string {
    const chunk = {
      id: `chatcmpl-${Date.now()}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index,
          delta: { content },
          finish_reason: null,
        },
      ],
    };

    return formatSSEChunk(chunk);
  }

  formatFinish(
    model: string,
    finishReason: string = "stop",
    index: number = 0,
  ): string {
    const chunk = {
      id: `chatcmpl-${Date.now()}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index,
          delta: {},
          finish_reason: finishReason,
        },
      ],
    };

    return formatSSEChunk(chunk);
  }
}
