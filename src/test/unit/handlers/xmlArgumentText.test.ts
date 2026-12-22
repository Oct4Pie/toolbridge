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

const TOOLS = ["write", "run"];

/** The reply in small pieces, as a stream processor feeds the parser. */
function streamed(reply: string): ExtractedToolCall[] {
  let buffer = "";
  let state: PartialToolCallState | null = null;
  const pieces = reply.match(/[\s\S]{1,7}/g) ?? [];
  for (const [index, piece] of pieces.entries()) {
    buffer += piece;
    const result = attemptPartialToolCallExtraction(buffer, TOOLS, state, {
      final: index === pieces.length - 1,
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
}

const READERS: Array<[string, (reply: string) => ExtractedToolCall[]]> = [
  ["whole", (reply) => extractToolCallsUnified(reply, TOOLS)],
  [
    "single",
    (reply) => {
      const call = extractToolCallUnified(reply, TOOLS);
      return call ? [call] : [];
    },
  ],
  ["streamed", streamed],
];

const FILES: Array<[string, string]> = [
  ["a code block", "# Setup\n```bash\nnpm ci\n```\nDone."],
  ["two code blocks", "```js\na()\n```\nthen\n```\nb()\n```"],
  ["an XML code block", "Use:\n```xml\n<a>1</a>\n```\n"],
  ["a code block in an element", "<details>\n```js\na()\n```\n</details>\nEnd"],
  ["a commented-out tag", "<div>\n<!-- <nav>x</nav> -->\n<p>hi</p>\n</div>"],
  ["an XML declaration", '<?xml version="1.0"?>\n<note>hi</note>'],
  ["JSON with markup", '{"html": "<b>x</b>"}\n'],
];

const write = (content: string): string =>
  `<write><path>a.md</path><content>${content}</content></write>`;
const wrap = (xml: string): string =>
  `<toolbridge_calls>\n${xml}\n</toolbridge_calls>`;

const REPLIES: Array<[string, (xml: string) => string]> = [
  ["in the wrapper", wrap],
  ["without the wrapper", (xml) => xml],
  ["after text", (xml) => `Here it is.\n${wrap(xml)}`],
  ["in a code block", (xml) => `\`\`\`xml\n${wrap(xml)}\n\`\`\``],
  [
    "with a code block in the wrapper",
    (xml) => wrap(`\`\`\`xml\n${xml}\n\`\`\``),
  ],
];

describe("Text inside XML tool arguments is kept", () => {
  for (const [reader, read] of READERS) {
    for (const [place, reply] of REPLIES) {
      for (const [name, content] of FILES) {
        it(`${name}, ${place}, ${reader}`, () => {
          assert.deepEqual(read(reply(write(content))), [
            { name: "write", arguments: { path: "a.md", content } },
          ]);
        });
      }
    }

    it(`an argument that is only a code block loses the fence, ${reader}`, () => {
      assert.deepEqual(
        read(wrap(write("\n```python\nprint(1)\n```\n"))).map(
          (call) => call.arguments,
        ),
        [{ path: "a.md", content: "print(1)" }],
      );
    });

    it(`JSON arguments in a code block, ${reader}`, () => {
      assert.deepEqual(
        read(wrap('<run>\n```json\n{"command": "ls"}\n```\n</run>')),
        [{ name: "run", arguments: { command: "ls" } }],
      );
    });
  }
});
