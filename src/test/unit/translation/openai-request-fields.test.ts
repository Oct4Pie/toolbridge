import { expect } from "chai";
import { describe, it } from "mocha";

import { translate } from "../../../translation/index.js";

import type { LLMProvider } from "../../../translation/types/index.js";
import type { OllamaRequest } from "../../../types/ollama.js";
import type { OpenAIRequest } from "../../../types/openai.js";

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk";

const tools = [
  {
    type: "function" as const,
    function: {
      name: "lookup",
      description: "Look up",
      parameters: { type: "object", properties: { q: { type: "string" } } },
    },
  },
];

const schemaFormat = {
  type: "json_schema",
  json_schema: {
    name: "answer",
    schema: {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
    },
    strict: true,
  },
};

const fullRequest = {
  model: "gpt-4o",
  messages: [
    { role: "system", content: [{ type: "text", text: "Be terse." }] },
    {
      role: "user",
      content: [
        { type: "text", text: "What is in this image?" },
        {
          type: "image_url",
          image_url: { url: `data:image/png;base64,${PNG_B64}`, detail: "low" },
        },
        {
          type: "image_url",
          image_url: { url: "https://example.com/cat.png" },
        },
      ],
    },
  ],
  tools,
  stream: true,
  stream_options: { include_usage: true },
  response_format: schemaFormat,
  seed: 7,
  top_p: 0.9,
  stop: ["END"],
  frequency_penalty: 0.5,
  presence_penalty: 0.25,
  logit_bias: { "50256": -100 },
  user: "user-123",
  max_completion_tokens: 300,
  parallel_tool_calls: false,
  logprobs: true,
  top_logprobs: 2,
  n: 2,
} as unknown as OpenAIRequest;

async function translateFromOpenAI(
  to: LLMProvider,
  passTools: boolean,
): Promise<Record<string, unknown>> {
  const result = await translate({
    from: "openai",
    to,
    request: fullRequest,
    context: { knownToolNames: ["lookup"], passTools },
  });
  expect(result.success, String(result.error)).to.be.true;
  return result.data as Record<string, unknown>;
}

describe("OpenAI request fields through translation", () => {
  it("preserves standard fields on OpenAI -> OpenAI", async () => {
    const out = await translateFromOpenAI("openai", true);

    expect(out["response_format"]).to.deep.equal(schemaFormat);
    expect(out["stream_options"]).to.deep.equal({ include_usage: true });
    expect(out).to.include({
      seed: 7,
      top_p: 0.9,
      frequency_penalty: 0.5,
      presence_penalty: 0.25,
      user: "user-123",
      max_completion_tokens: 300,
      parallel_tool_calls: false,
      logprobs: true,
      top_logprobs: 2,
      n: 2,
    });
    expect(out["max_tokens"]).to.be.undefined;
    expect(out["stop"]).to.deep.equal(["END"]);
    expect(out["logit_bias"]).to.deep.equal({ "50256": -100 });
  });

  it("keeps image content parts on OpenAI -> OpenAI", async () => {
    const out = (await translateFromOpenAI(
      "openai",
      true,
    )) as unknown as OpenAIRequest;
    const user = out.messages.find((m) => m.role === "user");
    expect(user?.content).to.deep.equal(fullRequest.messages[1]?.content);
  });

  it("still applies tool transformations when passTools=false", async () => {
    const out = (await translateFromOpenAI(
      "openai",
      false,
    )) as unknown as OpenAIRequest;
    expect(out.tools).to.be.undefined;
    expect(out["parallel_tool_calls"]).to.be.undefined;
    expect(out["response_format"]).to.deep.equal(schemaFormat);

    const system = out.messages.find((m) => m.role === "system");
    expect(system?.content).to.be.a("string");
    expect(system?.content).to.include("Be terse.");
    expect(system?.content).to.include("<toolbridge_calls>");

    const user = out.messages.find((m) => m.role === "user");
    expect(user?.content).to.deep.equal(fullRequest.messages[1]?.content);
  });

  it("collapses text-only content arrays to a string", async () => {
    const result = await translate({
      from: "openai",
      to: "openai",
      request: {
        model: "m",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "a" },
              { type: "text", text: "b" },
            ],
          },
        ],
      },
      context: { passTools: false },
    });
    expect((result.data as OpenAIRequest).messages[0]?.content).to.equal(
      "a\nb",
    );
  });

  it("uses max_tokens when the client sent max_tokens", async () => {
    const result = await translate({
      from: "openai",
      to: "openai",
      request: {
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 50,
      },
      context: { passTools: false },
    });
    const out = result.data as Record<string, unknown>;
    expect(out["max_tokens"]).to.equal(50);
    expect(out["max_completion_tokens"]).to.be.undefined;
  });

  it("maps what Ollama supports on OpenAI -> Ollama", async () => {
    const out = (await translateFromOpenAI(
      "ollama",
      false,
    )) as unknown as OllamaRequest & Record<string, unknown>;

    const user = out.messages?.find((m) => m.role === "user");
    expect(user?.content).to.equal(
      "What is in this image?\n[1 image omitted: Ollama takes image data, not links]",
    );
    expect(user?.images).to.deep.equal([PNG_B64]);

    const system = out.messages?.find((m) => m.role === "system");
    expect(system?.content).to.include("Be terse.");

    expect(out.format).to.deep.equal(schemaFormat.json_schema.schema);
    expect(out.options).to.deep.include({
      seed: 7,
      top_p: 0.9,
      num_predict: 300,
      stop: ["END"],
    });

    for (const key of [
      "response_format",
      "stream_options",
      "logit_bias",
      "user",
      "n",
      "logprobs",
      "parallel_tool_calls",
    ]) {
      expect(out[key], key).to.be.undefined;
    }
  });

  it("maps json_object to format json on OpenAI -> Ollama", async () => {
    const result = await translate({
      from: "openai",
      to: "ollama",
      request: {
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        response_format: { type: "json_object" },
      },
      context: { passTools: false },
    });
    expect((result.data as OllamaRequest).format).to.equal("json");
  });

  it("keeps an Ollama format schema on Ollama -> Ollama", async () => {
    const schema = schemaFormat.json_schema.schema;
    const result = await translate({
      from: "ollama",
      to: "ollama",
      request: {
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        format: schema,
      },
      context: { passTools: false },
    });
    expect((result.data as OllamaRequest).format).to.deep.equal(schema);
  });
});
