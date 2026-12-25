import {
  findKnownCalls,
  openingAtEnd,
  REPLY_START,
  textAfter,
} from "../../formats/knownCalls.js";
import { locateCall } from "../core/CallLocator.js";
import { maskThinkingTags } from "../core/WrapperDetector.js";

import {
  attemptPartialToolCallExtraction,
  resetState,
  stillOpen,
  tailFor,
} from "./PartialToolExtractor.js";

import type {
  PartialExtractionResult,
  PartialToolCallState,
} from "../../../types/index.js";
import type { CallExtractors } from "../core/CallReader.js";

const AFTER_CALL: PartialToolCallState = {
  ...resetState(""),
  before: { ...REPLY_START, hasText: true },
};

/** The next calls in a reply, in XML or in a format that models know. */
export const findNextCalls = (
  content: string,
  knownToolNames: string[],
  previousState: PartialToolCallState | null,
  extractors: CallExtractors,
  final = false,
  added?: string,
): PartialExtractionResult => {
  const open =
    !final && previousState && added !== undefined
      ? stillOpen(content, added, previousState)
      : null;
  if (open) {
    return {
      complete: false,
      partialState: open,
      ...(open.mightBeToolCall ? {} : { heldFrom: 0 }),
    };
  }

  const before = previousState?.before ?? REPLY_START;
  const carried = previousState?.thinkCarry?.length ?? 0;
  const text = (previousState?.thinkCarry ?? "") + content;
  const visible = maskThinkingTags(text, knownToolNames);
  const textUpTo = (end: number) =>
    textAfter(before, visible.slice(carried, carried + end));

  const known = findKnownCalls(
    { text, visible, from: carried, before, final },
    { names: knownToolNames, schemas: extractors.schemas },
  );
  const xmlStart = known && locateCall(visible, knownToolNames)?.start;
  if (known && (xmlStart ?? text.length) > known.start) {
    const { calls, waitFor } = known;
    const start = known.start - carried;
    return calls[0]
      ? {
          complete: true,
          isKnownFormat: true,
          toolCall: calls[0],
          toolCalls: calls,
          content: text.slice(known.start, known.end),
          startIndex: start,
          partialState: AFTER_CALL,
        }
      : {
          complete: false,
          heldFrom: start,
          partialState: {
            ...resetState(""),
            mightBeToolCall: start === 0,
            before: textUpTo(start),
            ...(waitFor
              ? { closingTags: waitFor, tail: tailFor(content, waitFor) }
              : {}),
          },
        };
  }

  const result = attemptPartialToolCallExtraction(
    content,
    knownToolNames,
    previousState,
    extractors,
    final,
  );
  if (result.complete) {
    return { ...result, partialState: AFTER_CALL };
  }
  const { partialState = resetState("") } = result;
  if (partialState.mightBeToolCall) {
    return { ...result, partialState: { ...partialState, before } };
  }
  const opening = final ? -1 : openingAtEnd(visible) - carried;
  const heldFrom =
    opening >= 0
      ? Math.min(opening, result.heldFrom ?? opening)
      : result.heldFrom;
  return {
    ...result,
    ...(heldFrom === undefined ? {} : { heldFrom }),
    partialState: {
      ...partialState,
      mightBeToolCall: heldFrom === 0,
      before: textUpTo(heldFrom ?? content.length),
    },
  };
};
