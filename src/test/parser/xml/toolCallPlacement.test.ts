import { expect } from "chai";
import { describe, it } from "mocha";

import {
  attemptPartialToolCallExtraction,
  extractToolCallsUnified,
} from "../../../parsers/xml/index.js";

import type { PartialToolCallState } from "../../../types/index.js";

const names = ["search", "lookup", "write_file"];

// Feeds chunks the way the stream processors do: the buffer is dropped once it is not a tool call.
const feed = (chunks: string[]): { calls: string[]; text: string } => {
  let buffer = "";
  let state: PartialToolCallState | null = null;
  const calls: string[] = [];
  let text = "";
  for (const chunk of chunks) {
    buffer += chunk;
    const result = attemptPartialToolCallExtraction(buffer, names, state);
    if (result.complete && result.toolCall) {
      calls.push(result.toolCall.name);
      buffer = "";
      state = null;
      continue;
    }
    state = result.partialState ?? null;
    if (!state?.mightBeToolCall) {
      text += buffer;
      buffer = "";
    }
  }
  return { calls, text: text + buffer };
};

describe("Tool calls inside an unclosed think block", () => {
  const wrapper = "<toolbridge_calls><search><query>x</query></search></toolbridge_calls>";

  it("does not extract a call from an open think block in one buffer", () => {
    const result = attemptPartialToolCallExtraction(`<think>I could call ${wrapper}`, names, null);
    expect(result.complete).to.equal(false);
  });

  it("does not extract a call when the think opener arrived in an earlier chunk", () => {
    const { calls, text } = feed(["<think>", "I could call ", wrapper, " but no.", "</think>", "Done."]);
    expect(calls).to.deep.equal([]);
    expect(text).to.equal(`<think>I could call ${wrapper} but no.</think>Done.`);
  });

  it("does not extract a call when the think opener is split across chunks", () => {
    const { calls } = feed(["<thi", "nk>plan ", wrapper]);
    expect(calls).to.deep.equal([]);
  });

  it("extracts a call after the think block closes, even when the close tag is split", () => {
    const { calls } = feed(["<think>plan", "</thi", "nk>", wrapper]);
    expect(calls).to.deep.equal(["search"]);
  });
});

describe("Only direct children of the wrapper are calls", () => {
  it("treats a tool element inside CDATA as argument text", () => {
    const text = `<toolbridge_calls>
  <write_file>
    <path>notes.xml</path>
    <file_text><![CDATA[<lookup><key>abc</key></lookup>]]></file_text>
  </write_file>
</toolbridge_calls>`;
    const calls = extractToolCallsUnified(text, names);
    expect(calls.map((c) => c.name)).to.deep.equal(["write_file"]);
    expect(calls[0]?.arguments).to.deep.equal({
      path: "notes.xml",
      file_text: "<lookup><key>abc</key></lookup>",
    });
  });

  it("ignores a tool element nested inside another call", () => {
    const text = `<toolbridge_calls><write_file><path>a</path><content><lookup><key>1</key></lookup></content></write_file></toolbridge_calls>`;
    const calls = extractToolCallsUnified(text, names);
    expect(calls.map((c) => c.name)).to.deep.equal(["write_file"]);
  });

  it("still returns every sibling call in order", () => {
    const text = `<toolbridge_calls><lookup><key>1</key></lookup><search><query>q</query></search></toolbridge_calls>`;
    const calls = extractToolCallsUnified(text, names);
    expect(calls.map((c) => c.name)).to.deep.equal(["lookup", "search"]);
  });
});
