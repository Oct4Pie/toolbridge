import assert from "node:assert/strict";

import { after, before, describe, it } from "mocha";

import {
  startProxy,
  USAGE,
  type BackendMode,
  type Call,
  type Proxy,
  type Reply,
} from "./backend.js";
import { ask, CLIENTS, type Outcome } from "./clients.js";

const string = { type: "string" };
const tools = [
  {
    name: "write_file",
    description: "Write a file",
    parameters: {
      type: "object",
      properties: { path: string, content: string },
      required: ["path", "content"],
    },
  },
  {
    name: "search",
    description: "Search the files",
    parameters: {
      type: "object",
      properties: {
        query: string,
        limit: { type: "integer" },
        exact: { type: "boolean" },
        folders: { type: "array", items: string },
        dates: { type: "object", properties: { from: string, to: string } },
      },
      required: ["query"],
    },
  },
  {
    name: "get_time",
    description: "The time",
    parameters: { type: "object", properties: {} },
  },
];

const wrap = (...calls: string[]): string =>
  `<toolbridge_calls>\n${calls.join("\n")}\n</toolbridge_calls>`;
const search = (query: string): Call => ({
  name: "search",
  arguments: { query },
});
const write = (content: string): Call => ({
  name: "write_file",
  arguments: { path: "a.md", content },
});
const writtenSearch = (query: string): string =>
  `<search>\n<query>${query}</query>\n</search>`;
const writtenFile = (content: string): string =>
  `<write_file>\n<path>a.md</path>\n<content>${content}</content>\n</write_file>`;

const PAGE = '<html>\n<body class="a">1 &lt; 2</body>\n</html>';
const GUIDE = `# Tools\n\`\`\`xml\n${wrap(writtenSearch("x"))}\n\`\`\`\nDone.`;

/** Replies of a model, with its calls as text next to native ones. */
const REPLIES: Record<string, Reply> = {
  "text only": { text: "All done." },
  "text with < and tags": { text: "1 < 2, <b>bold</b> and a <query>." },
  "text in other alphabets": { text: "שלום, 你好 and 👋🏽!" },
  "text that is cut off": { text: "The first ste", cutOff: true },
  "a call": {
    calls: [search("cats")],
    written: wrap(writtenSearch("cats")),
  },
  "a call without arguments": {
    calls: [{ name: "get_time", arguments: {} }],
    written: wrap("<get_time>\n</get_time>"),
  },
  "text and a call": {
    text: "Let me look.\n",
    calls: [search("cats")],
    written: `Let me look.\n${wrap(writtenSearch("cats"))}`,
  },
  "two calls": {
    calls: [search("cats"), search("dogs")],
    written: wrap(writtenSearch("cats"), writtenSearch("dogs")),
  },
  "two calls of different tools, each in a wrapper": {
    calls: [search("cats"), { name: "get_time", arguments: {} }],
    written: `${wrap(writtenSearch("cats"))}\n${wrap("<get_time/>")}`,
  },
  "a call without the wrapper": {
    calls: [search("cats")],
    written: writtenSearch("cats"),
  },
  "a call in a wrapper that isn't closed": {
    calls: [search("cats")],
    written: `<toolbridge_calls>\n${writtenSearch("cats")}`,
  },
  "a call in the format of another model": {
    calls: [search("cats")],
    written:
      '<tool_call>\n{"name": "search", "arguments": {"query": "cats"}}\n</tool_call>',
  },
  "arguments of every type": {
    calls: [
      {
        name: "search",
        arguments: {
          query: "42",
          limit: 5,
          exact: true,
          folders: ["src", "docs"],
          dates: { from: "2026-01-01", to: "now" },
        },
      },
    ],
    written: wrap(
      "<search><query>42</query><limit>5</limit><exact>true</exact><folders><item>src</item><item>docs</item></folders><dates><from>2026-01-01</from><to>now</to></dates></search>",
    ),
  },
  "an argument with markup": {
    calls: [write(PAGE)],
    written: wrap(writtenFile(`<![CDATA[${PAGE}]]>`)),
  },
  "an argument with an example of a call": {
    calls: [write(GUIDE)],
    written: wrap(writtenFile(GUIDE)),
  },
  "an argument with thinking tags": {
    calls: [write("Split at </think>, after <think>.")],
    written: wrap(writtenFile("Split at </think>, after <think>.")),
  },
};

const expected = ({ text = "", calls = [], cutOff }: Reply): Outcome => ({
  text,
  calls,
  end: cutOff ? "cut off" : calls.length > 0 ? "calls" : "done",
  usage: USAGE,
});

for (const backend of ["openai", "ollama"] satisfies BackendMode[]) {
  describe(`Every client with an ${backend} backend gets`, function () {
    this.timeout(20_000);
    let proxy: Proxy;

    before(async () => {
      proxy = await startProxy(backend, new Map(Object.entries(REPLIES)));
    });
    after(() => proxy.stop());

    for (const [name, reply] of Object.entries(REPLIES)) {
      for (const client of CLIENTS) {
        it(`${name}, on ${client.path}`, async () => {
          for (const native of [true, false]) {
            for (const stream of [false, true]) {
              const got = await ask(proxy.base, client, {
                model: name,
                tools,
                stream,
                native,
              });
              const how = `${stream ? "streamed" : "whole"}, passTools ${native}`;
              assert.deepEqual({ how, ...got }, { how, ...expected(reply) });
            }
          }
        });
      }
    }
  });
}
