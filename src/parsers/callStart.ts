import { OPENINGS, readTagged, type Tools } from "./formats/callFormats.js";
import { readOnlyCalls } from "./formats/knownCalls.js";
import { TextReader } from "./formats/TextReader.js";
import {
  closingTagAfter,
  hasArguments,
  locateWrapper,
  WRAPPER,
  WRAPPER_CLOSE,
} from "./xml/core/CallLocator.js";
import { readElement, readWrapper } from "./xml/core/CallReader.js";
import { takesRawText } from "./xml/core/rawText.js";
import { mayStartThinking } from "./xml/core/thinking.js";
import {
  findBalancedElement,
  type ElementRegion,
} from "./xml/core/XmlBalancer.js";
import {
  parseStartTag,
  toolNameIn,
  type StartTag,
} from "./xml/utils/xmlParsing.js";

import type { ExtractedToolCall } from "../types/index.js";

/** A place in a reply, which goes on after the text unless this is all of it. */
export interface Place {
  text: string;
  start: number;
  tools: Tools;
  final: boolean;
}

export interface Calls {
  start: number;
  end: number;
  calls: ExtractedToolCall[];
}

/** A tool's tag with text after it. It is a call if a closing tag follows. */
export interface Mention {
  tool: string;
  start: number;
  /** Where its tag ends. */
  openEnd: number;
}

/** That isn't clear before more text arrives, or one of these. */
export interface Unclear {
  start: number;
  waitFor: string[] | undefined;
}

/** What starts at a place: one of the above, or text up to an index. */
export type Start = Calls | Mention | Unclear | number;

/** The start of a tag whose name goes on after the text. */
const OPEN_NAME = /^<\/?[\w.:-]*$/;

/** What a reader found, if it found calls or may still do so. */
const startOf = (
  reader: TextReader,
  start: number,
  calls: ExtractedToolCall[] | null,
): Calls | Unclear | undefined => {
  if (calls) {
    return { start, end: reader.pos, calls };
  }
  return reader.ranOut && !reader.final
    ? { start, waitFor: reader.waitFor }
    : undefined;
};

/** The calls of a reply that is nothing but calls, such as `name({...})`. */
export const replyOfCalls = (place: Place): Calls | Unclear | undefined => {
  const { text, tools, final } = place;
  const start = text.slice(place.start).search(/\S/) + place.start;
  if (start < place.start || text[start] === "<") {
    return undefined;
  }
  const reader = new TextReader(text, start, final);
  return startOf(reader, start, readOnlyCalls(reader, tools));
};

/** Whether the text ends in what may become the start of a call. */
export const isUnclear = ({ text, start }: Place): boolean => {
  const rest = text.slice(start);
  return (
    mayStartThinking(text, start) ||
    OPENINGS.some((opening) => opening.startsWith(rest)) ||
    OPEN_NAME.test(rest)
  );
};

/** Calls in a format that models know. */
export const knownCalls = (place: Place): Start => {
  const { text, start, tools, final } = place;
  const reader = new TextReader(text, start, final);
  return startOf(reader, start, readTagged(reader, tools)) ?? start + 1;
};

/** The calls in the wrapper that starts with this tag. */
const wrapperAt = ({ text, tools, final }: Place, tag: StartTag): Start => {
  const wrapper = locateWrapper(text, tag, tools, final);
  const { start, end, innerStart, isComplete, isInCall } = wrapper;
  if (!isComplete && !final) {
    return { start, waitFor: [WRAPPER_CLOSE] };
  }
  const calls = readWrapper(text, wrapper, tools);
  if (calls.length > 0) {
    return { start, end, calls };
  }
  return isComplete || isInCall ? end : innerStart;
};

/** A call without its closing tag, when that of a wrapper follows. */
const endedByWrapper = (
  { text, tools }: Place,
  tag: StartTag,
  tool: string,
): ElementRegion | null => {
  const close = closingTagAfter(text, tag.end, tool, tools);
  return close < 0
    ? null
    : {
        start: tag.start,
        openEnd: tag.end,
        closeStart: close,
        end: close + WRAPPER_CLOSE.length,
      };
};

/** A call whose opening tag is there more than once. */
const openedTwice = (
  { text, tools }: Place,
  tag: StartTag,
  tool: string,
): ElementRegion | null => {
  let last = tag;
  for (;;) {
    const next = text.slice(last.end).search(/\S/) + last.end;
    const again = parseStartTag(text, next);
    if (!again || toolNameIn(again.name, tools.byLowerName) !== tool) {
      break;
    }
    last = again;
  }
  return last === tag ? null : findBalancedElement(text, tool, last.start);
};

/** A call without its own closing tag, if something else shows its end. */
const unclosedElement = (
  place: Place,
  tag: StartTag,
  tool: string,
): ElementRegion | null =>
  place.final
    ? (endedByWrapper(place, tag, tool) ?? openedTwice(place, tag, tool))
    : null;

/** Nothing, if that isn't clear yet. */
const argumentsFollow = (
  { text, final }: Place,
  tag: StartTag,
): boolean | undefined =>
  hasArguments(text, tag.end) ?? (final ? false : undefined);

const elementAt = (place: Place, tag: StartTag, tool: string): Start => {
  const { text, start, tools, final } = place;
  const follows = tag.selfClosing || argumentsFollow(place, tag);
  if (follows === undefined) {
    return { start, waitFor: undefined };
  }
  if (!follows && !takesRawText(tools.schemas?.get(tool))) {
    return { tool, start, openEnd: tag.end };
  }
  const element =
    findBalancedElement(text, tool, start, { final }) ??
    unclosedElement(place, tag, tool);
  if (element) {
    const calls = [readElement(text, { ...element, tool }, tools)];
    return { start, end: element.end, calls };
  }
  if (!final) {
    return { start, waitFor: [`</${tag.name}>`] };
  }
  // What follows a call that was cut off is part of its arguments.
  return follows ? text.length : tag.end;
};

/** A call in XML, or a wrapper with calls. */
export const xmlCalls = (place: Place): Start | undefined => {
  const { text, start, tools, final } = place;
  const tag = parseStartTag(text, start);
  const tool = tag ? toolNameIn(tag.name, tools.byLowerName) : undefined;
  if (!tag || (!tool && tag.local.toLowerCase() !== WRAPPER)) {
    return undefined;
  }
  if (tag.isOpen) {
    return final ? undefined : { start, waitFor: undefined };
  }
  return tool ? elementAt(place, tag, tool) : wrapperAt(place, tag);
};
