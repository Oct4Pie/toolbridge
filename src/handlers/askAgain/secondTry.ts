import axios from "axios";

import { logger } from "../../logging/index.js";
import {
  extractToolCallsUnified,
  textBeforeCalls,
} from "../../parsers/xml/index.js";
import { firstCallIndex } from "../../parsers/xml/utils/markdownFences.js";
import {
  isRecord,
  type UnknownRecord,
} from "../../translation/utils/typeGuards.js";
import { describeError } from "../../utils/http/errorResponseHandler.js";

import { textOf } from "./replyParts.js";

import type { ToolSchemas } from "../../types/index.js";
import type { CallFinder } from "../../utils/http/callFinder.js";

export interface SecondTryOptions {
  /** The chat request, in the client's format. */
  request: UnknownRecord;
  toolNames: string[];
  schemas: ToolSchemas;
  /** Sends a request to the backend, and gives its whole reply. */
  send(request: UnknownRecord): Promise<unknown>;
}

/** A reply of the model that has no call that can be read. */
interface FirstReply {
  text: string;
  finish: unknown;
  /** Has read the text. */
  finder: CallFinder;
  /** Whether the text ends in a call that isn't complete. */
  isUnclosed?: boolean;
  /** How many characters of the text the client already has. */
  sent?: number;
}

/** The tool that has to be called: its name, or true for any of them. */
function requiredTool(choice: unknown): string | boolean {
  if (!isRecord(choice)) {
    return choice === "required";
  }
  const fn = choice["function"];
  return isRecord(fn) && typeof fn["name"] === "string" && fn["name"];
}

/** Asks the model for its tool call once more, when it's needed. */
export class SecondTry {
  private readonly required: string | boolean;

  constructor(readonly options: SecondTryOptions) {
    this.required = requiredTool(options.request["tool_choice"]);
  }

  hasCall(text: string): boolean {
    const { toolNames, schemas } = this.options;
    return extractToolCallsUnified(text, toolNames, schemas).length > 0;
  }

  /**
   * Gives the text with a new call in the place of the broken one, without what
   * the client already has. Nothing, if that isn't needed or doesn't help.
   */
  async newText(reply: FirstReply): Promise<string | undefined> {
    const { text, finish, finder, sent = 0 } = reply;
    const start = this.brokenCall(reply);
    if (
      // A reply that was cut off would be cut off again.
      finish === "length" ||
      !finish ||
      finder.isThinking ||
      (start === undefined && this.required === false)
    ) {
      return undefined;
    }
    const call = await this.ask(text);
    // A call in JSON starts before its name.
    const kept = text.slice(sent, start && Math.max(start, sent));
    return call && `${kept.replace(/\{\s*$/, "").trimEnd()}\n${call}`;
  }

  /** Where the broken call starts. */
  private brokenCall(reply: FirstReply): number | undefined {
    const { text, finder, isUnclosed } = reply;
    if (finder.found || !isUnclosed) {
      return finder.found?.index;
    }
    const answer = text.slice(finder.answerIndex);
    const index = firstCallIndex(answer, this.options.toolNames);
    // In backticks, the model only mentions a tool.
    const isCall = index >= 0 && answer[index - 1] !== "`";
    return isCall ? finder.answerIndex + index : undefined;
  }

  /** Gives the call from the model's second reply, if it has one. */
  private async ask(firstReply: string): Promise<string | undefined> {
    const { request, toolNames } = this.options;
    const model = JSON.stringify(String(request["model"]).slice(0, 100));
    try {
      const reply = await this.options.send(this.nextRequest(firstReply));
      const text = isRecord(reply) ? textOf(reply) : "";
      const found = this.hasCall(text);
      logger.info(
        `[TOOL CALLS] Asked ${model} once more for its tool call, and got ${found ? "one" : "none"} that can be read.`,
      );
      return found
        ? text
            .slice(textBeforeCalls(text, toolNames).length)
            .replace(/^\s*```\w*\s*/, "")
        : undefined;
    } catch (error) {
      // When the client has left, nobody waits for the call.
      if (!axios.isCancel(error)) {
        logger.warn(
          `[TOOL CALLS] Couldn't ask ${model} once more for its tool call: ${describeError(error)}`,
        );
      }
      return undefined;
    }
  }

  private nextRequest(firstReply: string): UnknownRecord {
    const { request } = this.options;
    const { messages } = request;
    return {
      ...request,
      messages: [
        ...(Array.isArray(messages) ? messages : []),
        ...(firstReply.trim()
          ? [{ role: "assistant", content: firstReply }]
          : []),
        { role: "user", content: this.question() },
      ],
    };
  }

  private question(): string {
    const { required } = this;
    const how = `Write only the call, inside <toolbridge_calls>, in the format from your instructions. The only tools are: ${this.options.toolNames.join(", ")}.`;
    if (required !== false) {
      const tool = typeof required === "string" ? `"${required}"` : "a tool";
      return `You have to call ${tool} now, but your last reply has no call that can be read. ${how}`;
    }
    return `Your last reply looks like a tool call, but it can't be read, so no tool was run. If you meant to call a tool, write the call again. ${how} If you didn't mean to call one, answer NO_CALL and nothing else.`;
  }
}
