import { expect } from "chai";
import { describe, it } from "mocha";

import { translate, translateResponse } from "../../../translation/index.js";

import type { LLMProvider } from "../../../translation/types/index.js";

type Json = Record<string, unknown>;

async function request(
  from: LLMProvider,
  to: LLMProvider,
  body: Json,
  passTools = true,
): Promise<Json> {
  const result = await translate({
    from,
    to,
    request: body,
    context: { passTools },
  });
  expect(result.success, String(result.error)).to.be.true;
  return result.data as Json;
}

const user = [{ role: "user", content: "hi" }];

describe("OpenAI -> OpenAI request fields", () => {
  it("keeps backend-specific fields it does not map", async () => {
    const extras = {
      top_k: 40,
      min_p: 0.05,
      reasoning: { effort: "high" },
      provider: { order: ["groq"] },
      include_reasoning: true,
      chat_template_kwargs: { enable_thinking: false },
      prompt_cache_options: { ttl: "30m" },
      moderation: { model: "omni-moderation-latest" },
    };
    const out = await request("openai", "openai", {
      model: "m",
      messages: user,
      ...extras,
    });
    expect(out).to.deep.include(extras);
  });

  it("drops n=1, a null reasoning_effort and stream_options without stream", async () => {
    const out = await request("openai", "openai", {
      model: "m",
      messages: user,
      n: 1,
      reasoning_effort: null,
      stream: false,
      stream_options: { include_usage: true },
    });
    expect(out).to.not.have.any.keys("n", "reasoning_effort", "stream_options");
  });

  it("keeps reasoning and provider data on assistant history", async () => {
    const assistant = {
      role: "assistant",
      content: null,
      reasoning_content: "thought",
      reasoning_details: [{ type: "reasoning.text", text: "t", index: 0 }],
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "f", arguments: "{}" },
          extra_content: { google: { thought_signature: "sig" } },
        },
      ],
    };
    const out = await request("openai", "openai", {
      model: "m",
      messages: [
        ...user,
        assistant,
        { role: "tool", tool_call_id: "c1", content: "ok" },
      ],
      tools: [{ type: "function", function: { name: "f" } }],
    });
    expect((out["messages"] as Json[])[1]).to.deep.include({
      reasoning_content: "thought",
      reasoning_details: assistant.reasoning_details,
      tool_calls: assistant.tool_calls,
    });
  });
});

describe("Reasoning effort and think", () => {
  const effortToThink: Array<[string, unknown]> = [
    ["none", false],
    ["minimal", "low"],
    ["medium", "medium"],
    ["xhigh", "max"],
    ["max", "max"],
  ];
  for (const [effort, think] of effortToThink) {
    it(`maps reasoning_effort ${effort} to think ${String(think)}`, async () => {
      const out = await request("openai", "ollama", {
        model: "m",
        messages: user,
        reasoning_effort: effort,
      });
      expect(out["think"]).to.equal(think);
    });
  }

  it("maps think false to reasoning_effort none and leaves true unset", async () => {
    const off = await request("ollama", "openai", {
      model: "m",
      messages: user,
      think: false,
    });
    const on = await request("ollama", "openai", {
      model: "m",
      messages: user,
      think: true,
    });
    expect(off["reasoning_effort"]).to.equal("none");
    expect(on).to.not.have.key("reasoning_effort");
  });

  it("keeps think, thinking and every option on Ollama -> Ollama", async () => {
    const out = await request("ollama", "ollama", {
      model: "m",
      think: "high",
      options: { min_p: 0.1, mirostat: 2, num_gpu: 1, temperature: 0.3 },
      messages: [
        ...user,
        { role: "assistant", content: "a", thinking: "why" },
        { role: "user", content: "more" },
      ],
    });
    expect(out["think"]).to.equal("high");
    expect(out["options"]).to.deep.include({
      min_p: 0.1,
      mirostat: 2,
      num_gpu: 1,
      temperature: 0.3,
    });
    expect((out["messages"] as Json[])[1]).to.deep.include({ thinking: "why" });
  });
});

describe("OpenAI -> Ollama messages", () => {
  it("sends developer as system, reasoning as thinking and tool ids", async () => {
    const out = await request("openai", "ollama", {
      model: "m",
      messages: [
        { role: "developer", content: "be brief" },
        ...user,
        {
          role: "assistant",
          content: "",
          reasoning: "check",
          tool_calls: [
            {
              id: "c9",
              type: "function",
              function: { name: "f", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "c9", content: "42" },
      ],
      tools: [{ type: "function", function: { name: "f" } }],
    });
    const messages = out["messages"] as Json[];
    expect(messages[0]).to.include({ role: "system", content: "be brief" });
    expect(messages[2]).to.include({ thinking: "check" });
    expect(messages[3]).to.include({
      role: "tool",
      tool_name: "f",
      tool_call_id: "c9",
    });
  });
});

async function response(
  body: Json,
  from: LLMProvider,
  to: LLMProvider,
): Promise<Json> {
  const result = await translateResponse(body, from, to);
  expect(result.success, String(result.error)).to.be.true;
  return result.data as Json;
}

describe("Non-streaming reasoning and finish reasons", () => {
  it("maps Ollama thinking and length to an OpenAI response", async () => {
    const out = (await response(
      {
        model: "m",
        created_at: "2026-01-01T00:00:00Z",
        message: { role: "assistant", content: "cut", thinking: "hmm" },
        done: true,
        done_reason: "length",
      },
      "ollama",
      "openai",
    )) as Json;
    const choice = (out["choices"] as Json[])[0];
    expect(choice?.["finish_reason"]).to.equal("length");
    expect(choice?.["message"]).to.include({
      content: "cut",
      reasoning_content: "hmm",
    });
  });

  it("maps OpenAI reasoning and length to an Ollama response", async () => {
    const out = (await response(
      {
        id: "x",
        object: "chat.completion",
        created: 1,
        model: "m",
        choices: [
          {
            index: 0,
            finish_reason: "length",
            message: { role: "assistant", content: "cut", reasoning: "hmm" },
          },
        ],
      },
      "openai",
      "ollama",
    )) as Json;
    expect(out["done_reason"]).to.equal("length");
    expect(out["message"]).to.include({ content: "cut", thinking: "hmm" });
  });
});
