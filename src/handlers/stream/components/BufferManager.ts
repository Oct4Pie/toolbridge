import { config } from "../../../config.js";
import { logger } from "../../../logging/index.js";

export class BufferManager {
  private buffer: string = "";
  private readonly maxSize: number;
  private readonly name: string;

  constructor(maxSize?: number, name: string = "StreamBuffer") {
    this.maxSize = maxSize ?? config.performance.maxStreamBufferSize;
    this.name = name;

    logger.debug(
      `[BUFFER MANAGER] Initialized ${this.name} with max size ${this.maxSize} bytes`,
    );
  }

  append(chunk: string): boolean {
    const newSize = this.buffer.length + chunk.length;
    let truncated = false;

    if (newSize > this.maxSize) {
      logger.warn(
        `[BUFFER MANAGER] ${this.name} would overflow: ${newSize} > ${this.maxSize} bytes. Truncating to fit.`,
      );

      this.buffer += chunk;

      const overflow = this.buffer.length - this.maxSize;
      this.buffer = this.buffer.slice(overflow);
      truncated = true;

      logger.warn(
        `[BUFFER MANAGER] ${this.name} truncated ${overflow} bytes from start, new size: ${this.buffer.length}/${this.maxSize}`,
      );
    } else {
      this.buffer += chunk;

      logger.debug(
        `[BUFFER MANAGER] ${this.name} appended ${chunk.length} bytes, total: ${this.buffer.length}/${this.maxSize}`,
      );
    }

    return truncated;
  }

  getContent(): string {
    return this.buffer;
  }

  clear(): void {
    const previousSize = this.buffer.length;
    this.buffer = "";

    if (previousSize > 0) {
      logger.debug(
        `[BUFFER MANAGER] ${this.name} cleared (was ${previousSize} bytes)`,
      );
    }
  }

  hasContent(): boolean {
    return this.buffer.length > 0;
  }

  setContent(content: string): boolean {
    let truncated = false;

    if (content.length > this.maxSize) {
      logger.warn(
        `[BUFFER MANAGER] ${this.name} setContent exceeds max size: ${content.length} > ${this.maxSize}. Truncating to fit.`,
      );

      const overflow = content.length - this.maxSize;
      this.buffer = content.slice(overflow);
      truncated = true;

      logger.warn(
        `[BUFFER MANAGER] ${this.name} truncated ${overflow} bytes from start, new size: ${this.buffer.length}/${this.maxSize}`,
      );
    } else {
      this.buffer = content;

      logger.debug(
        `[BUFFER MANAGER] ${this.name} content set to ${content.length} bytes`,
      );
    }

    return truncated;
  }
}
