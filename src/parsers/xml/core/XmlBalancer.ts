import { escapeRegExp } from "../utils/escapeRegExp.js";
import {
  isNamed,
  parseStartTag,
  parseEndTag,
  type StartTag,
} from "../utils/xmlParsing.js";

export interface ElementRegion {
  start: number;
  openEnd: number;
  closeStart: number;
  end: number;
}

/** A search that keeps what it found, for positions that only go up. */
const searchOnce = (
  find: (from: number) => number,
): ((from: number) => number) => {
  let found: number | undefined;
  return (from) => {
    if (found === undefined || (found >= 0 && found < from)) {
      found = find(from);
    }
    return found;
  };
};

/**
 * Tells where to go on after a comment or CDATA section. One that only ends
 * after the element does is text in its arguments, such as a "<!--" in code,
 * and so is a "<?" that starts a PHP file.
 */
const sectionSkipper = (
  text: string,
  elementName: string,
  final: boolean,
): ((index: number) => number) => {
  const elementEnd = new RegExp(
    `</(?:[\\w.-]+:)?${escapeRegExp(elementName)}\\s*>\\s*${final ? "(?:<|$)" : "<"}`,
    "gi",
  );
  const findElementEnd = searchOnce((from) => {
    elementEnd.lastIndex = from;
    return elementEnd.exec(text)?.index ?? -1;
  });
  const findCommentEnd = searchOnce((from) => text.indexOf("-->", from));
  const findCdataEnd = searchOnce((from) => text.indexOf("]]>", from));

  return (index) => {
    const isComment = text.startsWith("<!--", index);
    if (!isComment && !text.startsWith("<![CDATA[", index)) {
      return index + 1;
    }
    const inner = index + (isComment ? 4 : 9);
    const end = isComment ? findCommentEnd(inner) : findCdataEnd(inner);
    // A CDATA section around a whole argument is markup, whatever is in it.
    let before = index - 1;
    while (/\s/.test(text.charAt(before))) {
      before--;
    }
    const isArgument = !isComment && text.charAt(before) === ">";
    const close = isArgument ? -1 : findElementEnd(inner);
    if (close >= 0 && (end < 0 || close < end)) {
      return inner;
    }
    return end < 0 ? text.length : end + 3;
  };
};

interface SearchOptions {
  /** Where elements without a closing tag start, so each is looked at once. */
  unclosed?: Set<number>;
  /** Whether this is all the text there will be. */
  final?: boolean;
}

export const findBalancedElement = (
  text: string,
  targetLocalName: string,
  startIndex = 0,
  { unclosed = new Set(), final = true }: SearchOptions = {},
): ElementRegion | null => {
  const skipSection = sectionSkipper(text, targetLocalName, final);
  let pointer = startIndex;
  while (pointer < text.length) {
    const nextLt = text.indexOf("<", pointer);
    if (nextLt < 0) {
      return null;
    }

    if (text[nextLt + 1] === "!") {
      pointer = skipSection(nextLt);
      continue;
    }

    const startTag = parseStartTag(text, nextLt);
    if (startTag?.isOpen && !final) {
      return null;
    }
    if (startTag) {
      if (!isNamed(startTag.name, targetLocalName)) {
        pointer = startTag.end;
        continue;
      }
      if (startTag.selfClosing) {
        return {
          start: startTag.start,
          openEnd: startTag.end,
          closeStart: startTag.end,
          end: startTag.end,
        };
      }

      if (unclosed.has(startTag.start)) {
        return null;
      }

      const open = [startTag.start];
      let scan = startTag.end;
      while (scan < text.length) {
        const innerLt = text.indexOf("<", scan);
        if (innerLt < 0) {
          break;
        }
        if (text[innerLt + 1] === "!") {
          scan = skipSection(innerLt);
          continue;
        }
        if (text[innerLt + 1] === "/") {
          const endTag = parseEndTag(text, innerLt);
          if (endTag?.isOpen && !final) {
            return null;
          }
          if (endTag && isNamed(endTag.name, targetLocalName)) {
            open.pop();
            if (open.length === 0) {
              return {
                start: startTag.start,
                openEnd: startTag.end,
                closeStart: innerLt,
                end: endTag.end,
              };
            }
          }
          scan = endTag ? endTag.end : innerLt + 2;
          continue;
        }
        const nestedStart = parseStartTag(text, innerLt);
        if (nestedStart) {
          if (
            !nestedStart.selfClosing &&
            isNamed(nestedStart.name, targetLocalName)
          ) {
            open.push(nestedStart.start);
          }
          scan = nestedStart.end;
          continue;
        }
        scan = innerLt + 1;
      }

      open.forEach((start) => unclosed.add(start));
      return null;
    }

    pointer = nextLt + 1;
  }
  return null;
};

export const synthesizeRegionForUnbalancedElement = (
  text: string,
  startTag: StartTag,
): ElementRegion => {
  const closeRegex = new RegExp(
    `<\\s*/\\s*${escapeRegExp(startTag.name)}\\s*>`,
    "i",
  );
  const remainder = text.slice(startTag.end);
  const match = closeRegex.exec(remainder);
  if (match) {
    const closeStart = startTag.end + match.index;
    const closeEnd = closeStart + match[0].length;
    return {
      start: startTag.start,
      openEnd: startTag.end,
      closeStart,
      end: closeEnd,
    };
  }

  const incompleteCloseRegex = new RegExp(
    `<\\s*/\\s*${escapeRegExp(startTag.name)}\\s*$`,
    "i",
  );
  const incompleteMatch = incompleteCloseRegex.exec(remainder);
  if (incompleteMatch) {
    const closeStart = startTag.end + incompleteMatch.index;
    const closeEnd = closeStart + incompleteMatch[0].length;
    return {
      start: startTag.start,
      openEnd: startTag.end,
      closeStart,
      end: closeEnd,
    };
  }

  return {
    start: startTag.start,
    openEnd: startTag.end,
    closeStart: text.length,
    end: text.length,
  };
};
