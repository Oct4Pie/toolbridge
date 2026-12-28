import { BETWEEN_CALLS, type Tools } from "../../formats/callFormats.js";
import { jsonAt, TextReader } from "../../formats/TextReader.js";
import {
  parseStartTag,
  readUntil,
  toolNameIn,
  type StartTag,
} from "../utils/xmlParsing.js";

import { takesRawText } from "./rawText.js";
import { endOfThinking, thinkingCloserAt } from "./thinking.js";
import {
  findBalancedElement,
  synthesizeRegionForUnbalancedElement,
  type ElementRegion,
} from "./XmlBalancer.js";

export const WRAPPER = "toolbridge_calls";
export const WRAPPER_CLOSE = `</${WRAPPER}>`;

/** A call in XML. Its arguments may contain other calls as text. */
export interface ToolElement extends ElementRegion {
  tool: string;
}

export interface Wrapper {
  start: number;
  /** Where the text between its tags starts. */
  innerStart: number;
  innerEnd: number;
  end: number;
  elements: ToolElement[];
  /** Whether it has ended, whatever text follows. */
  isComplete: boolean;
  /** Whether the text ends in a call. What follows is part of it. */
  isInCall: boolean;
}

const ARGUMENTS = new RegExp(`^(?:\\{|\`\`\`|<(?!/|${WRAPPER}))`);

/**
 * Whether arguments follow a tool's tag. After a mention of the tool, there is
 * text. Nothing, if that isn't clear yet.
 */
export const hasArguments = (
  text: string,
  tagEnd: number,
): boolean | undefined => {
  const rest = text
    .slice(tagEnd)
    .trimStart()
    .slice(0, WRAPPER.length + 1)
    .toLowerCase();
  const mayBecome = (token: string): boolean =>
    rest.length < token.length && token.startsWith(rest);
  return mayBecome("```") || mayBecome(`<${WRAPPER}`)
    ? undefined
    : ARGUMENTS.test(rest);
};

/** The end of arguments, or of the text that some tools take. */
const isAfterArguments = (inner: string, tool: string, tools: Tools): boolean =>
  /(?:^|[>}`])\s*$/.test(inner) || takesRawText(tools.schemas?.get(tool));

/**
 * The wrapper's closing tag after a tool's tag without its own, or -1. The model
 * forgot to close the call, unless the tag is text in one of its arguments.
 */
export const closingTagAfter = (
  text: string,
  tagEnd: number,
  tool: string | undefined,
  tools: Tools,
): number => {
  const rest = text.slice(tagEnd);
  const opened = rest.split(`<${WRAPPER}>`).length;
  const closed = rest.split(WRAPPER_CLOSE).length;
  const close = rest.lastIndexOf(WRAPPER_CLOSE);
  const isClosed =
    closed > opened &&
    (!tool || isAfterArguments(rest.slice(0, close), tool, tools));
  return isClosed ? tagEnd + close : -1;
};

/** Where a comment ends, unless the wrapper ends first. */
const endOfComment = (text: string, start: number): number => {
  const end = readUntil(text, start, "-->");
  const isInWrapper = !text.slice(start, end).includes(WRAPPER_CLOSE);
  return text.startsWith("<!--", start) && isInWrapper ? end : -1;
};

/** Where the calls in JSON end, since tags inside them are text. Or -1. */
const endOfJson = (text: string, start: number): number => {
  const reader = new TextReader(text, start, false);
  reader.skip(BETWEEN_CALLS);
  while (/[[{]/.test(text.charAt(reader.pos))) {
    const json = jsonAt(text, reader.pos, WRAPPER_CLOSE);
    if (!json) {
      return -1;
    }
    reader.pos = json.end;
    reader.skip(BETWEEN_CALLS);
  }
  return reader.pos;
};

/** Reads the calls in the wrapper that starts with this tag. */
export const locateWrapper = (
  text: string,
  { start, end: innerStart }: StartTag,
  tools: Tools,
  final: boolean,
): Wrapper => {
  const wrapper: Wrapper = {
    start,
    innerStart,
    innerEnd: text.length,
    end: text.length,
    elements: [],
    isComplete: false,
    isInCall: false,
  };
  const endAt = (innerEnd: number, end: number): Wrapper =>
    Object.assign(wrapper, { innerEnd, end, isComplete: true });
  const unclosed = new Set<number>();
  const starts = /[<[◁]/g;
  const jsonEnd = endOfJson(text, innerStart);
  if (jsonEnd < 0 && !final) {
    return wrapper;
  }
  starts.lastIndex = Math.max(jsonEnd, innerStart);
  for (let match = starts.exec(text); match; match = starts.exec(text)) {
    const at = match.index;
    if (text.startsWith(WRAPPER_CLOSE, at)) {
      return endAt(at, at + WRAPPER_CLOSE.length);
    }
    const closer = thinkingCloserAt(text, at);
    const skipTo = closer
      ? endOfThinking(text, closer, at)
      : text.startsWith("<![CDATA[", at)
        ? readUntil(text, at, "]]>")
        : endOfComment(text, at);
    if (closer && skipTo < 0) {
      return wrapper;
    }
    const tag = skipTo < 0 ? parseStartTag(text, at) : null;
    if (!tag || tag.isOpen) {
      starts.lastIndex = Math.max(skipTo, at + 1);
      continue;
    }
    if (tag.local.toLowerCase() === WRAPPER) {
      // Either the first tag was only mentioned, or its closing tag is missing.
      if (wrapper.elements.length > 0) {
        return endAt(at, at);
      }
      Object.assign(wrapper, { start: at, innerStart: tag.end });
      starts.lastIndex = tag.end;
      continue;
    }
    const tool = toolNameIn(tag.name, tools.byLowerName);
    const element = findBalancedElement(text, tool ?? tag.local, at, {
      unclosed,
      final,
    });
    if (tool !== undefined && element) {
      wrapper.elements.push({ ...element, tool });
      starts.lastIndex = element.end;
    } else if (
      element &&
      !text.slice(at, element.end).includes(`${WRAPPER}>`)
    ) {
      starts.lastIndex = element.end;
    } else if (tool !== undefined || hasArguments(text, tag.end)) {
      const close = final ? closingTagAfter(text, tag.end, tool, tools) : -1;
      if (close < 0) {
        wrapper.isInCall = true;
        return wrapper;
      }
      // The wrapper's closing tag shows that the call is all there.
      if (tool !== undefined) {
        const inner = text.slice(0, close);
        const region = synthesizeRegionForUnbalancedElement(inner, tag);
        wrapper.elements.push({ ...region, tool });
      }
      return endAt(close, close + WRAPPER_CLOSE.length);
    }
  }
  return wrapper;
};
