import assert from "node:assert/strict";

import { describe, it } from "mocha";

import { CallDetector, findToolCalls } from "../../parsers/callDetector.js";
import { toolSchemasOf } from "../../parsers/xml/index.js";
import { REPLIES, TOOLS } from "../unit/table/replies.js";

import type { ExtractedToolCall } from "../../types/index.js";

const names = TOOLS.map(({ name }) => name);
const schemas = toolSchemasOf(TOOLS.map((tool) => ({ function: tool })));

interface Read {
  text: string;
  calls: ExtractedToolCall[];
}

const whole = (reply: string): Read => findToolCalls(reply, names, schemas);

const inPieces = (reply: string, size: number): Read => {
  const detector = new CallDetector(names, schemas);
  const read: Read = { text: "", calls: [] };
  for (let at = 0; at < reply.length; at += size) {
    const { text, calls } = detector.add(reply.slice(at, at + size));
    read.text += text;
    read.calls.push(...calls);
  }
  const { text, calls } = detector.finish();
  return { text: read.text + text, calls: [...read.calls, ...calls] };
};

const replies = Object.entries(REPLIES).map(
  ([name, { text = "", written = text }]) => [name, written] as const,
);

describe("A reply that is cut off anywhere", () => {
  for (const [name, reply] of replies) {
    it(`gives the same whole and in pieces: ${name}`, () => {
      for (let end = 1; end <= reply.length; end++) {
        const start = reply.slice(0, end);
        for (const size of [1, 4]) {
          assert.deepEqual(inPieces(start, size), whole(start), start);
        }
      }
    });

    it(`only gives calls that are complete: ${name}`, () => {
      const all = whole(reply).calls;
      for (let end = 1; end <= reply.length; end++) {
        const start = reply.slice(0, end);
        const { calls } = whole(start);
        assert.deepEqual(calls, all.slice(0, calls.length), start);
      }
    });
  }
});
