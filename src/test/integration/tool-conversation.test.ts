import assert from "node:assert/strict";

import { after, before, describe, it } from "mocha";

import { findToolCalls } from "../../parsers/callDetector.js";
import { toolSchemasOf } from "../../parsers/xml/index.js";
import {
  startProxy,
  type BackendMode,
  type ChatRequest,
  type Proxy,
} from "../unit/table/backend.js";
import { ask, CLIENTS, type Client } from "../unit/table/clients.js";
import { REPLIES, TOOLS } from "../unit/table/replies.js";

type Json = Record<string, any>;

const CALLS = "three calls, with text";
const ANSWER = "text only";
const { calls = [] } = REPLIES[CALLS] ?? {};
const RESULTS = ["2 cats", "<b>none</b> & ]]> nothing", '{"time": "12:00"}'];

const text = (role: string, content: string): Json => ({ role, content });
const functions = TOOLS.map((tool) => ({ type: "function", function: tool }));
const names = TOOLS.map(({ name }) => name);

/** How a client puts a reply and the results of its calls in the history. */
const HISTORIES: Record<string, (reply: Json) => Json[]> = {
  "/v1/chat/completions": ({ choices: [{ message }] }) => [
    message,
    ...message.tool_calls.map(({ id }: Json, i: number) => ({
      role: "tool",
      tool_call_id: id,
      content: RESULTS[i],
    })),
  ],
  "/v1/messages": ({ role, content }) => [
    { role, content },
    {
      role: "user",
      content: content
        .filter(({ type }: Json) => type === "tool_use")
        .map(({ id }: Json, i: number) => ({
          type: "tool_result",
          tool_use_id: id,
          content: RESULTS[i],
        })),
    },
  ],
  "/v1/responses": ({ output }) => [
    ...output,
    ...output
      .filter(({ type }: Json) => type === "function_call")
      .map(({ call_id }: Json, i: number) => ({
        type: "function_call_output",
        call_id,
        output: RESULTS[i],
      })),
  ],
  "/api/chat": ({ message }) => [
    message,
    ...message.tool_calls.map((call: Json, i: number) => ({
      role: "tool",
      tool_name: call["function"].name,
      content: RESULTS[i],
    })),
  ],
};

/** Earlier turns, enough of them for a reminder about the tools. */
const EARLIER = Array.from({ length: 6 }, (_, i) => [
  text("user", `question ${i}`),
  text("assistant", `answer ${i}`),
]).flat();

const isReminder = ({ content }: Json): boolean =>
  String(content).startsWith("REMINDER");

const parsed = (args: unknown): unknown =>
  typeof args === "string" ? JSON.parse(args) : args;

/** The turn with the calls, as a model with native tools gets it. */
function checkNative(turn: Json[], backend: BackendMode): void {
  const [reply, ...results] = turn;
  const sent = (reply?.["tool_calls"] ?? []) as Json[];
  assert.equal(reply?.["content"].trim(), "Three things.");
  assert.deepEqual(
    sent.map(({ function: { name, arguments: args } }) => ({
      name,
      arguments: parsed(args),
    })),
    calls,
  );
  assert.deepEqual(
    results.map(({ role, content }) => [role, content]),
    RESULTS.map((result) => ["tool", result]),
  );
  if (backend === "openai") {
    const ids = sent.map(({ id }) => id);
    assert.equal(new Set(ids).size, calls.length);
    assert.deepEqual(
      results.map((result) => result["tool_call_id"]),
      ids,
    );
  }
}

const RESULT =
  /<tool_result name="([^"]*)"[^>]*>\n([\s\S]*?)\n<\/tool_result>/g;
const plain = (xml: string): string =>
  xml.startsWith("<![CDATA[")
    ? xml.slice(9, -3).replaceAll("]]]]><![CDATA[>", "]]>")
    : xml;

/** The same turn, for a model that only gets text. */
function checkWritten(turn: Json[]): void {
  assert.deepEqual(
    turn.map(({ role }) => role),
    ["assistant", "user"],
    "the results have to stay in one message",
  );
  const [reply, results] = turn;
  const read = findToolCalls(
    reply?.["content"],
    names,
    toolSchemasOf(functions),
  );
  assert.deepEqual([read.text.trim(), read.calls], ["Three things.", calls]);
  assert.deepEqual(
    [...results?.["content"].matchAll(RESULT)].map(([, name, xml]) => [
      name,
      plain(xml),
    ]),
    calls.map(({ name }, i) => [name, RESULTS[i]]),
  );
}

/** The client with a history instead of its first request. */
const withHistory = (client: Client, history: Json[]): Client => ({
  ...client,
  request: (tools) => ({
    ...client.request(tools),
    [client.path === "/v1/responses" ? "input" : "messages"]: history,
  }),
});

describe("Thinking before parallel calls, from Ollama to an Ollama client", function () {
  this.timeout(20_000);
  const thinking = "Cats first. Is <search> right?";
  let proxy: Proxy;

  before(async () => {
    const reply = { ...REPLIES[CALLS], thinking };
    proxy = await startProxy("ollama", new Map([[CALLS, reply]]));
  });
  after(() => proxy.stop());

  for (const path of ["/api/chat", "/api/generate"]) {
    it(`arrives apart from the text on ${path}`, async () => {
      const client = CLIENTS.find((item) => item.path === path);
      assert.ok(client);
      for (const native of [true, false]) {
        const response: Response = await fetch(proxy.base + path, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-toolbridge-pass-tools": String(native),
          },
          body: JSON.stringify({
            ...client.request(TOOLS),
            model: CALLS,
            stream: true,
          }),
        });
        const lines: string[] = (await response.text()).trim().split("\n");
        const events: Json[] = lines.map((line) => JSON.parse(line));
        const got = events.map((event) => event["message"] ?? event);
        assert.equal(got.map((part) => part.thinking ?? "").join(""), thinking);
        const outcome = client.streamed(events);
        assert.deepEqual(
          [outcome.text, outcome.calls],
          ["Three things.\n", calls],
        );
      }
    });
  }
});

for (const backend of ["openai", "ollama"] satisfies BackendMode[]) {
  describe(`A conversation with parallel calls, ${backend} backend`, function () {
    this.timeout(20_000);
    let proxy: Proxy;

    before(async () => {
      proxy = await startProxy(backend, new Map(Object.entries(REPLIES)));
    });
    after(() => proxy.stop());

    async function post(client: Client, native: boolean): Promise<Json> {
      const response = await fetch(proxy.base + client.path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-toolbridge-pass-tools": String(native),
        },
        body: JSON.stringify({
          ...client.request(TOOLS),
          stream_options: undefined,
          model: CALLS,
          stream: false,
        }),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as Json;
    }

    const lastRequest = (): ChatRequest => {
      const request = proxy.requests.at(-1);
      assert.ok(request);
      return request;
    };

    for (const client of CLIENTS) {
      const historyOf = HISTORIES[client.path];
      if (!historyOf) {
        continue; // /api/generate has no history.
      }
      for (const native of [true, false]) {
        for (const isLong of [false, true]) {
          const how = `${isLong ? "long" : "short"}, passTools ${native}`;

          it(`keeps calls and results together on ${client.path}, ${how}`, async () => {
            const earlier = isLong ? EARLIER : [];
            const turn = historyOf(await post(client, native));
            for (const stream of [false, true]) {
              const got = await ask(
                proxy.base,
                withHistory(client, [...earlier, text("user", "Go."), ...turn]),
                { model: ANSWER, tools: TOOLS, stream, native },
              );
              assert.deepEqual([got.text, got.calls], ["All done.", []]);

              const { tools, messages = [] } = lastRequest();
              assert.equal(tools !== undefined, native);
              assert.equal(
                messages.filter(isReminder).length,
                isLong && !native ? 1 : 0,
              );
              const go = messages.findIndex(({ content }) => content === "Go.");
              const rest = messages
                .slice(go + 1)
                .filter((message) => !isReminder(message));
              if (native) {
                checkNative(rest, backend);
              } else {
                checkWritten(rest);
              }
            }
          });
        }
      }
    }
  });
}
