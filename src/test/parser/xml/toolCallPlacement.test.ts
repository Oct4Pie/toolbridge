import { expect } from "chai";
import { describe, it } from "mocha";

import { CallDetector, findToolCalls } from "../../../parsers/callDetector.js";

const names = ["search", "lookup", "write_file"];

const feed = (chunks: string[]): { calls: string[]; text: string } => {
  const detector = new CallDetector(names);
  const found = chunks.map((chunk) => detector.add(chunk));
  found.push(detector.finish());
  return {
    calls: found.flatMap(({ calls }) => calls.map(({ name }) => name)),
    text: found.map(({ text }) => text).join(""),
  };
};

describe("Tool calls inside an unclosed think block", () => {
  const wrapper =
    "<toolbridge_calls><search><query>x</query></search></toolbridge_calls>";

  it("does not extract a call from an open think block in one buffer", () => {
    const { calls } = feed([`<think>I could call ${wrapper}`]);
    expect(calls).to.deep.equal([]);
  });

  it("does not extract a call when the think opener arrived in an earlier chunk", () => {
    const { calls, text } = feed([
      "<think>",
      "I could call ",
      wrapper,
      " but no.",
      "</think>",
      "Done.",
    ]);
    expect(calls).to.deep.equal([]);
    expect(text).to.equal(
      `<think>I could call ${wrapper} but no.</think>Done.`,
    );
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
    const calls = findToolCalls(text, names).calls;
    expect(calls.map((c) => c.name)).to.deep.equal(["write_file"]);
    expect(calls[0]?.arguments).to.deep.equal({
      path: "notes.xml",
      file_text: "<lookup><key>abc</key></lookup>",
    });
  });

  it("ignores a tool element nested inside another call", () => {
    const text = `<toolbridge_calls><write_file><path>a</path><content><lookup><key>1</key></lookup></content></write_file></toolbridge_calls>`;
    const calls = findToolCalls(text, names).calls;
    expect(calls.map((c) => c.name)).to.deep.equal(["write_file"]);
  });

  it("still returns every sibling call in order", () => {
    const text = `<toolbridge_calls><lookup><key>1</key></lookup><search><query>q</query></search></toolbridge_calls>`;
    const calls = findToolCalls(text, names).calls;
    expect(calls.map((c) => c.name)).to.deep.equal(["lookup", "search"]);
  });
});
