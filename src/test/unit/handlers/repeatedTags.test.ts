import assert from "node:assert/strict";

import {
  attemptPartialToolCallExtraction,
  extractToolCallsUnified,
} from "../../../parsers/xml/index.js";

const TOOLS = ["get_weather", "run"];
const CALL = "<get_weather><city>Oslo</city></get_weather>";

const repeat = (text: string, size = 200_000): string =>
  text.repeat(Math.ceil(size / text.length));

/** How long it takes to look for calls in a reply, whole and at a stream's end. */
function readingTime(reply: string): number {
  const start = performance.now();
  extractToolCallsUnified(reply, TOOLS);
  attemptPartialToolCallExtraction(reply, TOOLS, null, { final: true });
  return performance.now() - start;
}

describe("A reply that repeats a tag", function () {
  this.timeout(60_000);

  for (const [label, reply] of [
    ["a tool's opening tag", repeat("<get_weather> ")],
    ["a tool's name in text", repeat("Use `<get_weather>`, ")],
    ["two tools", repeat("<get_weather> or <run>\n")],
    ["mentions before a call", repeat("Use <get_weather>. ") + CALL],
    ["mentions with one closing tag", `${repeat("<run> ")}</run>`],
    ["mentions in a wrapper", repeat("<toolbridge_calls> <run> ")],
    ["mentions in code blocks", repeat("```\n<get_weather> ")],
    ["tags in an argument", `<run><cmd>${repeat("<br> ")}</cmd></run>`],
  ] as const) {
    it(`doesn't hold up the server: ${label}`, () => {
      const time = readingTime(reply);
      assert.ok(time < 1500, `took ${Math.round(time)} ms`);
    });
  }

  it("still finds the call after thousands of mentions", () => {
    const reply = repeat("Use <get_weather>. ") + CALL;
    assert.deepEqual(extractToolCallsUnified(reply, TOOLS), [
      { name: "get_weather", arguments: { city: "Oslo" } },
    ]);
  });

  it("reads a reply that repeats the wrapper's opening tag", () => {
    const reply = repeat("<toolbridge_calls> ");
    assert.deepEqual(extractToolCallsUnified(reply, TOOLS), []);
  });

  it("isn't held up by a long name with underscores", () => {
    const time = readingTime(`<${"a_".repeat(30)}b, <b>name</b>`);
    assert.ok(time < 1500, `took ${Math.round(time)} ms`);
  });
});
