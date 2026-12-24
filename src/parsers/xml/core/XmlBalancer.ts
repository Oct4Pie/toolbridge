import { escapeRegExp } from "../utils/escapeRegExp.js";
import {
  isNamed,
  parseStartTag,
  parseEndTag,
  readUntil,
  type StartTag,
} from "../utils/xmlParsing.js";

export interface ElementRegion {
  start: number;
  openEnd: number;
  closeStart: number;
  end: number;
}

export const findBalancedElement = (
  text: string,
  targetLocalName: string,
  startIndex = 0,
  /** Where elements without a closing tag start, so each is looked at once. */
  unclosed = new Set<number>(),
): ElementRegion | null => {
  let pointer = startIndex;
  while (pointer < text.length) {
    const nextLt = text.indexOf("<", pointer);
    if (nextLt < 0) {
      return null;
    }

    if (text.startsWith("<!--", nextLt)) {
      pointer = readUntil(text, nextLt + 4, "-->");
      continue;
    }
    if (text.startsWith("<![CDATA[", nextLt)) {
      pointer = readUntil(text, nextLt + 9, "]]>");
      continue;
    }
    if (text.startsWith("<?", nextLt)) {
      pointer = readUntil(text, nextLt + 2, "?>");
      continue;
    }

    const startTag = parseStartTag(text, nextLt);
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
        if (text.startsWith("<!--", innerLt)) {
          scan = readUntil(text, innerLt + 4, "-->");
          continue;
        }
        if (text.startsWith("<![CDATA[", innerLt)) {
          scan = readUntil(text, innerLt + 9, "]]>");
          continue;
        }
        if (text.startsWith("<?", innerLt)) {
          scan = readUntil(text, innerLt + 2, "?>");
          continue;
        }
        if (text[innerLt + 1] === "/") {
          const endTag = parseEndTag(text, innerLt);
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
