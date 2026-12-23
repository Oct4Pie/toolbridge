import { logger } from "../../../logging/index.js";

/** Text held until it can be sent. Dropping any of it would break the reply. */
export class BufferManager {
  private buffer: string = "";
  private readonly name: string;

  constructor(name: string = "StreamBuffer") {
    this.name = name;
  }

  append(chunk: string): void {
    this.buffer += chunk;
    logger.debug(
      `[BUFFER MANAGER] ${this.name} appended ${chunk.length} characters, total: ${this.buffer.length}`,
    );
  }

  getContent(): string {
    return this.buffer;
  }

  clear(): void {
    this.setContent("");
  }

  hasContent(): boolean {
    return this.buffer.length > 0;
  }

  setContent(content: string): void {
    this.buffer = content;
    logger.debug(
      `[BUFFER MANAGER] ${this.name} content set to ${content.length} characters`,
    );
  }
}
