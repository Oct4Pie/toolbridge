import { escapeRegExp } from "../utils/escapeRegExp.js";

const OPENERS = ["◁think▷", "<thinking>", "<think>", "[thinking]"];

/** What ends the thinking that starts here, if any does. */
export const thinkingCloserAt = (
  text: string,
  index: number,
): string | undefined => {
  const opener = OPENERS.find(
    (tag) => text.slice(index, index + tag.length).toLowerCase() === tag,
  );
  return opener?.replace(/^./, "$&/");
};

/** Whether the text ends in what may become the start of thinking. */
export const mayStartThinking = (text: string, index: number): boolean => {
  const rest = text.slice(index);
  return OPENERS.some(
    (tag) => rest.length <= tag.length && tag.startsWith(rest.toLowerCase()),
  );
};

/** Where the text after this closing tag starts, or -1. */
export const endOfThinking = (
  text: string,
  closer: string,
  from: number,
): number => {
  const closing = new RegExp(escapeRegExp(closer), "gi");
  closing.lastIndex = from;
  return closing.test(text) ? closing.lastIndex : -1;
};
