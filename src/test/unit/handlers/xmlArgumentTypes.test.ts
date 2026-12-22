import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

import { handleNonStreamingResponse } from "../../../handlers/nonStreamingHandler.js";
import { setupStreamHandler } from "../../../handlers/streamingHandler.js";
import { toolSchemasOf } from "../../../parsers/xml/index.js";

import type { OpenAITool, RequestFormat } from "../../../types/index.js";
import type { Response } from "express";

const string = { type: "string" };
const TOOLS: OpenAITool[] = [
  {
    type: "function",
    function: {
      name: "run",
      parameters: {
        type: "object",
        properties: {
          text: string,
          newString: string,
          content: string,
          count: { type: "integer" },
          on: { type: "boolean" },
          maybe: { type: ["string", "null"] },
          either: { anyOf: [{ type: "string" }, { type: "null" }] },
          mode: { enum: ["1", "2"] },
          labels: { type: "array", items: string },
          people: {
            type: "array",
            items: {
              type: "object",
              properties: { name: string, age: { type: "number" } },
            },
          },
          place: {
            type: "object",
            properties: { zip: string, floor: { type: "number" } },
          },
          stop: { anyOf: [string, { type: "array", items: string }] },
          size: { type: ["string", "number"] },
          owner: { $ref: "#/$defs/person" },
          tags: { type: "object", additionalProperties: string },
          grid: {
            type: "array",
            items: { type: "array", items: { type: "integer" } },
          },
          untyped: {},
        },
        ...{
          $defs: { person: { type: "object", properties: { id: string } } },
        },
      },
    },
  },
];

const HTML = '<div class="a">\n  <p>Tom &amp; Jerry</p>\n  <p>2</p>\n</div>';

const CASES: Array<[string, string, Record<string, unknown>]> = [
  ["a leading zero", "<text>01234</text>", { text: "01234" }],
  ["a version", "<text>1.10</text>", { text: "1.10" }],
  ["the word true", "<text>true</text>", { text: "true" }],
  ["spaces around text", "<text>\n  007\n</text>", { text: "\n  007\n" }],
  ["tags in text", `<newString>${HTML}</newString>`, { newString: HTML }],
  ["entities in HTML", `<content>${HTML}</content>`, { content: HTML }],
  [
    "a tag with the parameter's name",
    "<content><page>\n  <content>a</content>\n</page></content>",
    { content: "<page>\n  <content>a</content>\n</page>" },
  ],
  [
    "escaped text",
    "<text>if (a &lt; b &amp;&amp; c &gt; d)</text>",
    { text: "if (a < b && c > d)" },
  ],
  [
    "a generic type in code",
    "<text>const a: Array<string> = b &amp;&amp; c;</text>",
    { text: "const a: Array<string> = b && c;" },
  ],
  [
    "CDATA",
    "<text><![CDATA[<b>1 &amp; 2</b>]]></text>",
    { text: "<b>1 &amp; 2</b>" },
  ],
  ["numbers", "<count>5</count>", { count: 5 }],
  ["booleans", "<on>False</on>", { on: false }],
  ["a number that isn't one", "<count>many</count>", { count: "many" }],
  ["nullable text", "<maybe>12</maybe>", { maybe: "12" }],
  ["null", "<maybe>null</maybe>", { maybe: null }],
  ["anyOf with null", "<either>12</either>", { either: "12" }],
  ["an enum of strings", "<mode>1</mode>", { mode: "1" }],
  [
    "a list of items",
    "<labels><item>a</item><item>2</item></labels>",
    { labels: ["a", "2"] },
  ],
  ["one item", "<labels><item>a</item></labels>", { labels: ["a"] }],
  ["a JSON list", '<labels>["a", "b"]</labels>', { labels: ["a", "b"] }],
  [
    "a repeated parameter",
    "<labels>a</labels><labels>b</labels>",
    { labels: ["a", "b"] },
  ],
  ["one plain value for a list", "<labels>a</labels>", { labels: ["a"] }],
  ["an empty list", "<labels></labels>", { labels: [] }],
  [
    "a list of objects",
    "<people><person><name>1</name><age>1</age></person></people>",
    { people: [{ name: "1", age: 1 }] },
  ],
  [
    "repeated objects",
    "<people><name>A</name><age>1</age></people><people><name>B</name></people>",
    { people: [{ name: "A", age: 1 }, { name: "B" }] },
  ],
  [
    "an object",
    "<place><zip>01234</zip><floor>2</floor></place>",
    { place: { zip: "01234", floor: 2 } },
  ],
  ["a JSON object", '<place>{"zip": "1"}</place>', { place: { zip: "1" } }],
  ["text or a list: text", "<stop><b>1</b></stop>", { stop: "<b>1</b>" }],
  [
    "text or a list: a list",
    "<stop><item>1</item><item>2</item></stop>",
    { stop: ["1", "2"] },
  ],
  ["text or a list: JSON", '<stop>["1"]</stop>', { stop: ["1"] }],
  ["text or a number: a number", "<size>5</size>", { size: 5 }],
  ["text or a number: text", "<size>1.10</size>", { size: "1.10" }],
  ["a $ref", "<owner><id>007</id></owner>", { owner: { id: "007" } }],
  ["free keys", "<tags><a>1</a></tags>", { tags: { a: "1" } }],
  [
    "a list of lists",
    "<grid><item><item>1</item><item>2</item></item><item><item>3</item></item></grid>",
    { grid: [[1, 2], [3]] },
  ],
  [
    "the tool's name in text",
    "<content><p><run>x</run></p></content>",
    { content: "<p><run>x</run></p>" },
  ],
  // Without a declared type, the value still decides.
  ["no type", "<untyped>5</untyped>", { untyped: 5 }],
  ["an unknown parameter", "<other>5</other>", { other: 5 }],
];

const reply = (xml: string): string =>
  `<toolbridge_calls><run>${xml}</run></toolbridge_calls>`;

const backendResponse = (format: RequestFormat, content: string): object =>
  format === "openai"
    ? {
        id: "1",
        object: "chat.completion",
        created: 1,
        model: "m",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content },
            finish_reason: "stop",
          },
        ],
      }
    : {
        model: "m",
        created_at: "2026-01-01T00:00:00Z",
        message: { role: "assistant", content },
        done: true,
      };

const parsed = (value: unknown): unknown =>
  typeof value === "string" ? JSON.parse(value) : value;

async function withoutStreaming(
  client: RequestFormat,
  backend: RequestFormat,
  content: string,
): Promise<unknown> {
  const result = (await handleNonStreamingResponse(
    backendResponse(backend, content),
    client,
    backend,
    ["run"],
    "chat",
    toolSchemasOf(TOOLS),
  )) as {
    choices?: Array<{ message: { tool_calls?: Call[] } }>;
    message?: { tool_calls?: Call[] };
  };
  const message = result.choices?.[0]?.message ?? result.message;
  return parsed(message?.tool_calls?.[0]?.function.arguments);
}

interface Call {
  function: { arguments?: unknown };
}

/** The reply in small pieces, as a backend streams it. */
async function streaming(
  client: RequestFormat,
  backend: RequestFormat,
  content: string,
): Promise<unknown> {
  const source = new PassThrough();
  const sink = new PassThrough();
  let output = "";
  sink.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const res = Object.assign(sink, {
    setHeader: () => res,
    flushHeaders: () => undefined,
    headersSent: false,
  }) as unknown as Response;
  const ended = new Promise((resolve) => sink.on("end", resolve));
  setupStreamHandler(source, res, client, backend, TOOLS);
  const pieces = content.match(/[\s\S]{1,7}/g) ?? [];
  for (const piece of pieces) {
    source.write(
      backend === "openai"
        ? `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`
        : `${JSON.stringify({ model: "m", created_at: "2026-01-01T00:00:00Z", message: { role: "assistant", content: piece }, done: false })}\n`,
    );
  }
  source.end(
    backend === "openai"
      ? 'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
      : `${JSON.stringify({ model: "m", created_at: "2026-01-01T00:00:00Z", message: { role: "assistant", content: "" }, done: true })}\n`,
  );
  await ended;
  const calls = output
    .split("\n")
    .map((line) => line.replace(/^data: /, ""))
    .filter((line) => line.startsWith("{"))
    .flatMap((line) => {
      const chunk = JSON.parse(line) as {
        choices?: Array<{ delta?: { tool_calls?: Call[] } }>;
        message?: { tool_calls?: Call[] };
      };
      return (
        chunk.choices?.[0]?.delta?.tool_calls ?? chunk.message?.tool_calls ?? []
      );
    })
    .map((call) => call.function.arguments)
    .filter(Boolean);
  return typeof calls[0] === "string" ? JSON.parse(calls.join("")) : calls[0];
}

const FORMATS: RequestFormat[] = ["openai", "ollama"];

describe("XML arguments follow the tool's declared types", () => {
  for (const client of FORMATS) {
    for (const backend of FORMATS) {
      describe(`${client} client, ${backend} backend`, () => {
        for (const [name, xml, expected] of CASES) {
          it(name, async () => {
            assert.deepEqual(
              await withoutStreaming(client, backend, reply(xml)),
              expected,
            );
            assert.deepEqual(
              await streaming(client, backend, reply(xml)),
              expected,
              "streaming",
            );
          });
        }
      });
    }
  }
});
