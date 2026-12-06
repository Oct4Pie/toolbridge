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

  /**
   * Append a chunk to the buffer
   * @param chunk - String chunk to append
   * @returns true if truncation occurred to fit within max size, false otherwise
   */
  append(chunk: string): boolean {
    const newSize = this.buffer.length + chunk.length;
    let truncated = false;

    if (newSize > this.maxSize) {
      // Graceful degradation: truncate buffer to keep most recent data
      logger.warn(
        `[BUFFER MANAGER] ${this.name} would overflow: ${newSize} > ${this.maxSize} bytes. Truncating to fit.`,
      );

      this.buffer += chunk;

      // Then truncate from the beginning to keep the most recent data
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

  getSize(): number {
    return this.buffer.length;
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

  isEmpty(): boolean {
    return this.buffer.length === 0;
  }

  getRemainingCapacity(): number {
    return this.maxSize - this.buffer.length;
  }

  canAppend(chunk: string): boolean {
    return this.buffer.length + chunk.length <= this.maxSize;
  }

  getUtilization(): number {
    return (this.buffer.length / this.maxSize) * 100;
  }

  extractAndClear(): string {
    const content = this.buffer;
    this.clear();
    return content;
  }

  /**
   * Replace buffer content (use sparingly)
   * @param content - New content to set
   * @returns true if truncation occurred to fit within max size, false otherwise
   */
  setContent(content: string): boolean {
    let truncated = false;

    if (content.length > this.maxSize) {
      logger.warn(
        `[BUFFER MANAGER] ${this.name} setContent exceeds max size: ${content.length} > ${this.maxSize}. Truncating to fit.`,
      );

      // Keep the most recent data (from the end)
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
