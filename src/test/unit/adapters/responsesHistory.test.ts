import { expect } from "chai";
import { describe, it } from "mocha";

import { toChatRequest } from "../../../handlers/adapters/responses/request.js";

type Item = Record<string, any>;

const user = { role: "user", content: "hi" };
const say = (text: string): Item => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text }],
});
const call = (id: string, extra: Item = {}): Item => ({
  type: "function_call",
  call_id: id,
  name: "read",
  arguments: "{}",
  ...extra,
});
const result = (id: string): Item => ({
  type: "function_call_output",
  call_id: id,
  output: `result ${id}`,
});

/** The chat messages for `input`, in short. */
function history(input: Item[]): string[] {
  const { body } = toChatRequest({ model: "m", input });
  return (body["messages"] as Item[]).map((message) => {
    const ids = (message["tool_calls"] ?? []).map((c: Item) => c["id"]);
    return [
      message["role"],
      ...(ids.length > 0 ? [`[${ids.join()}]`] : []),
      message["content"],
    ].join(" ");
  });
}

describe("the history on /v1/responses", () => {
  it("puts text after a call in the message with the call", () => {
    expect(
      history([user, call("c1"), say("Reading."), result("c1")]),
    ).to.deep.equal(["user hi", "assistant [c1] Reading.", "tool result c1"]);
    expect(
      history([user, say("Sure."), call("c1"), say("Reading."), result("c1")]),
    ).to.deep.equal([
      "user hi",
      "assistant [c1] Sure.\n\nReading.",
      "tool result c1",
    ]);
  });

  it("puts a result right after its call", () => {
    expect(
      history([user, call("c1"), { ...user, content: "wait" }, result("c1")]),
    ).to.deep.equal([
      "user hi",
      "assistant [c1] ",
      "tool result c1",
      "user wait",
    ]);
  });

  it("keeps parallel calls and their results together", () => {
    expect(
      history([
        user,
        call("c1"),
        say("And"),
        call("c2"),
        result("c1"),
        { ...user, content: "wait" },
        result("c2"),
        say("Done."),
      ]),
    ).to.deep.equal([
      "user hi",
      "assistant [c1,c2] And",
      "tool result c1",
      "tool result c2",
      "user wait",
      "assistant Done.",
    ]);
  });

  it("uses the last call if an ID is used again", () => {
    expect(
      history([user, call("c1"), result("c1"), user, call("c1"), result("c1")]),
    ).to.deep.equal([
      "user hi",
      "assistant [c1] ",
      "tool result c1",
      "user hi",
      "assistant [c1] ",
      "tool result c1",
    ]);
  });

  it("keeps a result without a call where it is", () => {
    expect(history([user, result("c1"), say("Done.")])).to.deep.equal([
      "user hi",
      "tool result c1",
      "assistant Done.",
    ]);
  });
});

describe("tool names on /v1/responses", () => {
  const tool = (name: string): Item => ({ type: "function", name });
  const tools = [
    { type: "namespace", name: "a", tools: [tool("b__c")] },
    { type: "namespace", name: "a__b", tools: [tool("c")] },
  ];
  const second = { name: "c", namespace: "a__b" };

  it("gives tools of different namespaces different names", () => {
    const { body, tools: map } = toChatRequest({
      model: "m",
      tools,
      tool_choice: { type: "function", ...second },
      input: [user, call("c1", second), result("c1")],
    });
    expect(
      (body["tools"] as Item[]).map((t) => t["function"].name),
    ).to.deep.equal(["a__b__c", "a__b__c_2"]);
    expect(map.get("a__b__c")).to.include({ name: "b__c", namespace: "a" });
    expect(map.get("a__b__c_2")).to.include(second);
    expect((body["messages"] as Item[])[1]?.["tool_calls"][0]).to.deep.include({
      function: { name: "a__b__c_2", arguments: "{}" },
    });
    expect(body["tool_choice"]).to.deep.equal({
      type: "function",
      function: { name: "a__b__c_2" },
    });
  });

  it("keeps only the allowed one", () => {
    const { body } = toChatRequest({
      model: "m",
      tools,
      tool_choice: {
        type: "allowed_tools",
        mode: "auto",
        tools: [{ type: "function", ...second }],
      },
      input: "hi",
    });
    expect(
      (body["tools"] as Item[]).map((t) => t["function"].name),
    ).to.deep.equal(["a__b__c_2"]);
  });
});
