import { logger } from "../../../logging/index.js";

export interface StreamState {
  isToolCallInProgress: boolean;
  hasEmittedContent: boolean;
  currentToolCall?: string;
  chunkCount: number;
  streamEnded: boolean;
  doneSent: boolean;
}

export class StateTracker {
  private state: StreamState;

  constructor() {
    this.state = {
      isToolCallInProgress: false,
      hasEmittedContent: false,
      chunkCount: 0,
      streamEnded: false,
      doneSent: false,
    };
  }

  startToolCall(toolName: string): void {
    this.state.isToolCallInProgress = true;
    this.state.currentToolCall = toolName;

    logger.debug(`[STATE TRACKER] Tool call started: ${toolName}`);
  }

  endToolCall(): void {
    const previousTool = this.state.currentToolCall;
    this.state.isToolCallInProgress = false;
    this.state.currentToolCall = undefined as any;

    logger.debug(`[STATE TRACKER] Tool call ended: ${previousTool}`);
  }

  recordChunk(): void {
    this.state.chunkCount++;
  }

  recordContent(): void {
    if (!this.state.hasEmittedContent) {
      this.state.hasEmittedContent = true;
      logger.debug("[STATE TRACKER] First content emitted");
    }
  }

  markStreamEnded(): void {
    this.state.streamEnded = true;
    logger.debug("[STATE TRACKER] Stream ended");
  }

  markDoneSent(): void {
    this.state.doneSent = true;
    logger.debug("[STATE TRACKER] Done signal sent");
  }

  getState(): Readonly<StreamState> {
    return { ...this.state };
  }

  isToolCallActive(): boolean {
    return this.state.isToolCallInProgress;
  }

  hasContent(): boolean {
    return this.state.hasEmittedContent;
  }

  hasEnded(): boolean {
    return this.state.streamEnded;
  }

  isDoneSent(): boolean {
    return this.state.doneSent;
  }

  reset(): void {
    logger.debug("[STATE TRACKER] Resetting state");

    this.state = {
      isToolCallInProgress: false,
      hasEmittedContent: false,
      chunkCount: 0,
      streamEnded: false,
      doneSent: false,
    };
  }
}
