import { expect } from "chai";
import { describe, it } from "mocha";

import { translate } from "../../../translation/index.js";

import type { LLMProvider } from "../../../translation/types/index.js";
import type { OllamaRequest } from "../../../types/ollama.js";
import type { OpenAIRequest } from "../../../types/openai.js";

const tools = [
  {
    type: "function" as const,
    function: {
      name: "run_bash",
      description: "Run a shell command",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_time",
      description: "Get the time",
      parameters: { type: "object", properties: {} },
    },
  },
];

const ollamaHistory = {
  model: "llama3.2",
  messages: [
    { role: "user", content: "List files and tell me the time" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { function: { name: "run_bash", arguments: { command: "ls" } } },
        { function: { name: "get_time", arguments: {} } },
      ],
    },
    { role: "tool", tool_name: "get_time", content: "12:00" },
    { role: "tool", tool_name: "run_bash", content: "a.txt\nb.txt" },
  ],
  tools,
  stream: false,
} as unknown as OllamaRequest;

async function translateFromOllama(
  to: LLMProvider,
  passTools: boolean,
): Promise<unknown> {
  const result = await translate({
    from: "ollama",
    to,
    request: ollamaHistory,
    context: {
      knownToolNames: ["run_bash", "get_time"],
      enableXMLToolParsing: true,
      passTools,
    },
  });
  expect(result.success, String(result.error)).to.be.true;
  return result.data;
}

describe("Ollama tool history", () => {
  it("flattens Ollama tool calls and results when passTools=false", async () => {
    const out = (await translateFromOllama("ollama", false)) as OllamaRequest;
    const messages = out.messages ?? [];
    const serialized = JSON.stringify(messages);

    expect(serialized).to.not.include('"tool_calls"');
    expect(messages.map((m) => m.role)).to.not.include("tool");

    const assistant = messages.find((m) => m.role === "assistant");
    expect(assistant?.content).to.include("<toolbridge_calls>");
    expect(assistant?.content).to.include("<command>ls</command>");

    const last = messages[messages.length - 1];
    expect(last?.role).to.equal("user");
    expect(last?.content).to.include("12:00");
    expect(last?.content).to.include("a.txt\nb.txt");
  });

  it("passes native history to an OpenAI backend with matching ids when passTools=true", async () => {
    const out = (await translateFromOllama("openai", true)) as OpenAIRequest;
    const assistant = out.messages.find((m) => m.role === "assistant");
    const calls = assistant?.tool_calls ?? [];
    expect(calls).to.have.length(2);
    expect(calls[0]?.function.arguments).to.equal('{"command":"ls"}');
    expect(new Set(calls.map((c) => c.id)).size).to.equal(2);

    const results = out.messages.filter((m) => m.role === "tool");
    expect(results).to.have.length(2);
    expect(results[0]?.tool_call_id).to.equal(calls[1]?.id);
    expect(results[1]?.tool_call_id).to.equal(calls[0]?.id);
  });

  it("synthesizes the same ids for the same history", async () => {
    const first = (await translateFromOllama("openai", true)) as OpenAIRequest;
    const second = (await translateFromOllama("openai", true)) as OpenAIRequest;
    const ids = (r: OpenAIRequest): string[] =>
      r.messages.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []);
    expect(ids(first)).to.deep.equal(ids(second));
  });

  it("keeps Ollama-native history when passTools=true", async () => {
    const out = (await translateFromOllama("ollama", true)) as OllamaRequest;
    const messages = out.messages ?? [];
    const assistant = messages.find((m) => m.role === "assistant");
    expect(assistant?.tool_calls?.[0]?.function).to.deep.include({
      name: "run_bash",
      arguments: { command: "ls" },
    });

    const results = messages.filter((m) => m.role === "tool");
    expect(results.map((m) => m.tool_name)).to.deep.equal([
      "get_time",
      "run_bash",
    ]);
    expect(results[1]?.content).to.equal("a.txt\nb.txt");
  });
});
