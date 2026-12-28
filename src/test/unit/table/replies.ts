import type { Call, Reply } from "./backend.js";

const string = { type: "string" };
/** The tools that the clients offer. */
export const TOOLS = [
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
/** A call with arguments of every type. */
const MANY: Call = {
  name: "search",
  arguments: {
    query: "42",
    limit: 5,
    exact: true,
    folders: ["src", "docs"],
    dates: { from: "2026-01-01", to: "now" },
  },
};
const WRITTEN_MANY =
  "<search><query>42</query><limit>5</limit><exact>true</exact><folders><item>src</item><item>docs</item></folders><dates><from>2026-01-01</from><to>now</to></dates></search>";
/** The start of a call, up to somewhere in the page that it writes. */
const inPage = (call: string): string => call.slice(0, call.indexOf("</body>"));

/** Replies of a model, with its calls as text next to native ones. */
export const REPLIES: Record<string, Reply> = {
  "text only": { text: "All done." },
  "text with < and tags": { text: "1 < 2, <b>bold</b> and a <query>." },
  "text in other alphabets": { text: "שלום, 你好 and 👋🏽!" },
  "text that mentions a tool": { text: "Use <search> to find a file." },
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
  "three calls, with text": {
    text: "Three things.\n",
    calls: [search("cats"), MANY, { name: "get_time", arguments: {} }],
    written: `Three things.\n${wrap(writtenSearch("cats"), WRITTEN_MANY, "<get_time>\n</get_time>")}`,
  },
  "calls in a JSON list, in the wrapper": {
    calls: [search("cats"), MANY],
    written: wrap(JSON.stringify([search("cats"), MANY])),
  },
  "calls in a JSON list": {
    calls: [search("cats"), MANY],
    written: JSON.stringify([search("cats"), MANY], null, 2),
  },
  "calls in a JSON object": {
    calls: [search("cats"), MANY],
    written: JSON.stringify({ tool_calls: [search("cats"), MANY] }),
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
  "a call that is written as a function": {
    calls: [search("cats")],
    written: 'search({"query": "cats"})',
  },
  "a call with a namespace": {
    calls: [search("cats")],
    written: wrap('<t:search xmlns:t="tools"><query>cats</query></t:search>'),
  },
  "a call in a code block": {
    text: "Let me look.\n",
    calls: [search("cats")],
    written: `Let me look.\n\`\`\`xml\n${wrap(writtenSearch("cats"))}\n\`\`\``,
  },
  "a call after a mention of the tool": {
    text: "I'll use <search> now.\n",
    calls: [search("cats")],
    written: `I'll use <search> now.\n${wrap(writtenSearch("cats"))}`,
  },
  "a call that is cut off": {
    text: inPage(wrap(writtenFile(PAGE))),
    cutOff: true,
  },
  "a call that is cut off, without the wrapper": {
    text: inPage(writtenFile(PAGE)),
    cutOff: true,
  },
  "a call before one that is cut off": {
    calls: [search("cats")],
    written: `${wrap(writtenSearch("cats"))}\n<search><query>do`,
  },
  "arguments of every type": { calls: [MANY], written: wrap(WRITTEN_MANY) },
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
