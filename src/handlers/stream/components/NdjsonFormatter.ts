import { logger } from "../../../logging/index.js";

export class NdjsonFormatter {
  formatChunk(data: unknown): string {
    return JSON.stringify(data) + "\n";
  }

  formatDone(data?: Record<string, unknown>): string {
    const doneChunk = {
      ...data,
      done: true,
    };

    return this.formatChunk(doneChunk);
  }

  formatError(error: string, code: string = "STREAM_ERROR"): string {
    const errorChunk = {
      error,
      code,
      done: true,
    };

    logger.debug(`[NDJSON FORMATTER] Formatting error: ${error} (${code})`);

    return this.formatChunk(errorChunk);
  }

  formatResponse(
    response: string,
    model: string,
    done: boolean = false,
  ): string {
    const chunk = {
      model,
      created_at: new Date().toISOString(),
      response,
      done,
    };

    return this.formatChunk(chunk);
  }
}
