import assert from "node:assert/strict";

import {
  attemptPartialToolCallExtraction,
  extractToolCallUnified,
  extractToolCallsUnified,
} from "../../../parsers/xml/index.js";

import type {
  ExtractedToolCall,
  PartialToolCallState,
} from "../../../types/index.js";

const TOOLS = ["run", "write"];

/** The first calls a stream processor would pass on. */
const streamed =
  (pieceSize: number) =>
  (reply: string): ExtractedToolCall[] => {
    let buffer = "";
    let state: PartialToolCallState | null = null;
    for (let at = 0; at < reply.length; at += pieceSize) {
      buffer += reply.slice(at, at + pieceSize);
      const result = attemptPartialToolCallExtraction(buffer, TOOLS, state, {
        final: at + pieceSize >= reply.length,
      });
      if (result.complete) {
        return result.toolCalls ?? [];
      }
      state = result.partialState ?? null;
      if (!state?.mightBeToolCall) {
        buffer = "";
      }
    }
    return [];
  };

const READERS: Array<[string, (reply: string) => ExtractedToolCall[]]> = [
  ["whole", (reply) => extractToolCallsUnified(reply, TOOLS)],
  [
    "single",
    (reply) => {
      const call = extractToolCallUnified(reply, TOOLS);
      return call ? [call] : [];
    },
  ],
  ["streamed in small pieces", streamed(5)],
  ["streamed in large pieces", streamed(60)],
];

const wrap = (xml: string): string =>
  `<toolbridge_calls>\n${xml}\n</toolbridge_calls>`;
const write = (content: string): string =>
  `<write><path>a.md</path><content>${content}</content></write>`;
const RUN = "<run><command>x</command></run>";

const FILES: Array<[string, string]> = [
  ["an example call", `Doc:\n${wrap(RUN)}\nend`],
  ["an example in a code block", `Doc:\n\`\`\`xml\n${wrap(RUN)}\n\`\`\`\nend`],
  ["only an example call", wrap(RUN)],
  ["two examples", `${wrap(RUN)}\nand\n${wrap(RUN)}`],
  ["an example without the wrapper", `Doc:\n${RUN}\nend`],
  [
    "an example of the same tool",
    `Doc:\n${wrap("<write><path>b</path></write>")}`,
  ],
  [
    "the wrapper's opening tag",
    "Start with <toolbridge_calls>, then the tool.",
  ],
  ["the wrapper's closing tag", "End with </toolbridge_calls>, always."],
  ["a tool's opening tag", "Write <run> first."],
  ["a PHP file", "<?php\necho 1;\n"],
  ["a comparison and an apostrophe", "if (i<n) stop(); // don't\n"],
  ["the start of a comment", 'const parts = html.split("<!--");'],
  ["the start of a CDATA section", 'xml.startsWith("<![CDATA[")'],
  ["half of a closing tag", 'const end = "</b" + tail;'],
];

describe("A call inside another call's arguments is text", () => {
  for (const [reader, read] of READERS) {
    describe(reader, () => {
      for (const [name, content] of FILES) {
        const expected = [
          { name: "write", arguments: { path: "a.md", content } },
        ];
        it(`keeps ${name}`, () => {
          assert.deepEqual(read(wrap(write(content))), expected);
          assert.deepEqual(read(`Sure.\n${wrap(write(content))}`), expected);
          assert.deepEqual(
            read(`<p>Sure.</p>\n${wrap(write(content))}`),
            expected,
          );
        });
        it(`keeps ${name}, without the outer wrapper`, () => {
          assert.deepEqual(read(write(content)), expected);
        });
      }

      it("never runs the example when the reply is cut off", () => {
        for (const reply of [
          wrap(write(`Doc:\n${wrap(RUN)}\nend`)),
          write(`Doc:\n${wrap(RUN)}\nend`),
          write(`Doc:\n${RUN}\nend`),
        ]) {
          for (let length = 1; length < reply.length; length++) {
            const names = read(reply.slice(0, length)).map((call) => call.name);
            assert.ok(!names.includes("run"), reply.slice(0, length));
          }
        }
      });

      it("finds a call after a mention of the tags", () => {
        for (const mention of [
          "I'll use <toolbridge_calls> for this.",
          "I'll use the <write> tool, then <run>.",
        ]) {
          assert.deepEqual(read(`${mention}\n${wrap(RUN)}`), [
            { name: "run", arguments: { command: "x" } },
          ]);
        }
      });
    });
  }

  for (const [name, content] of FILES) {
    it(`keeps the call after one with ${name}`, () => {
      const reply = wrap(`${write(content)}\n${RUN}`);
      for (const read of [READERS[0]?.[1], streamed(5), streamed(60)]) {
        assert.deepEqual(read?.(reply), [
          { name: "write", arguments: { path: "a.md", content } },
          { name: "run", arguments: { command: "x" } },
        ]);
      }
    });
  }

  for (const [name, open, close] of [
    ["CDATA section", "<![CDATA[", "]]>"],
    ["comment", "<!-- ", " -->"],
  ] as const) {
    it(`ends a call after a ${name} with an example in it`, () => {
      const example = wrap("<write><path>b</path></write>");
      const reply = wrap(`${write(open + example + close)}\n${RUN}`);
      const content = name === "comment" ? open + example + close : example;
      for (const [reader, read] of READERS) {
        const [first, second] = read(reply);
        assert.deepEqual(first?.arguments, { path: "a.md", content }, reader);
        assert.equal(second?.name, reader === "single" ? undefined : "run");
      }
    });
  }
});
