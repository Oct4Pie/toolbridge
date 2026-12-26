import { readMarkedCalls } from "../../formats/knownCalls.js";
import { parseJSONCalls, parseJSONReply } from "../utils/jsonFallback.js";

import {
  locateAll,
  locateToolCalls,
  type CallLocation,
} from "./CallLocator.js";

import type { ExtractedToolCall, ToolSchemas } from "../../../types/index.js";

const WRAPPER_CLOSE = "</toolbridge_calls>";
const TOOL_RESULT = "<tool_result";

export interface CallExtractors {
  schemas?: ToolSchemas | undefined;
  extractOne: (
    text: string,
    knownToolNames: string[],
  ) => ExtractedToolCall | null;
  extractWrapped: (
    text: string,
    knownToolNames: string[],
  ) => ExtractedToolCall[];
}

/**
 * Whether the text after a call has a result in it. Results come from the
 * client, so the model made this one up, and what follows is based on it.
 */
export const hasMadeUpResult = (textAfterCall: string): boolean =>
  textAfterCall.toLowerCase().includes(TOOL_RESULT);

/** The end of a text, where the start of a made-up result may be. */
export const possibleResultStart = (text: string): string =>
  text.slice(1 - TOOL_RESULT.length);

/** The tool calls at a location: one, or all that are in the wrapper. */
export const readCallsAt = (
  text: string,
  call: CallLocation,
  knownToolNames: string[],
  extractors: CallExtractors,
): ExtractedToolCall[] => {
  const span = text.slice(call.start, call.end);
  const inner = text.slice(call.innerStart, call.innerEnd);
  if (call.kind === "wrapper") {
    const { schemas } = extractors;
    const calls = readMarkedCalls(inner, { names: knownToolNames, schemas });
    if (calls.length > 0) {
      return calls;
    }
  }
  if (!call.complete) {
    const elements = locateToolCalls(span, knownToolNames);
    return call.kind === "wrapper" && elements.length === 0
      ? parseJSONReply(inner, knownToolNames)
      : elements.flatMap(
          ({ name, start, end }) =>
            extractors.extractOne(span.slice(start, end), [name]) ?? [],
        );
  }
  if (call.kind === "wrapper") {
    const calls = extractors.extractWrapped(
      span.endsWith(WRAPPER_CLOSE) ? span : span + WRAPPER_CLOSE,
      knownToolNames,
    );
    if (calls.length > 0) {
      return calls;
    }
  }
  const single = extractors.extractOne(span, knownToolNames);
  if (single) {
    return [single];
  }
  return locateToolCalls(span, knownToolNames).length === 0
    ? parseJSONCalls(inner, knownToolNames)
    : [];
};

/** Every tool call in a reply, in a wrapper or not, in the order written. */
export const readAllCalls = (
  text: string,
  knownToolNames: string[],
  extractors: CallExtractors,
): ExtractedToolCall[] => {
  const calls: ExtractedToolCall[] = [];
  let end = 0;
  for (const call of locateAll(text, knownToolNames)) {
    if (calls.length > 0 && hasMadeUpResult(text.slice(end, call.start))) {
      break;
    }
    // The reply is all there, so a closed wrapper is too, whatever is in it.
    const complete = call.complete || call.end > call.innerEnd;
    const location = { ...call, complete };
    calls.push(...readCallsAt(text, location, knownToolNames, extractors));
    end = call.end;
  }
  return calls;
};
