/**
 * passTools=false must also remove native tool-calling *history*.
 * Providers without tool support (e.g. DeepSeek on DeepInfra, issue #1) reject any request
 * containing assistant `tool_calls` or `role: "tool"` messages, not just `tools`.
 */

import { expect } from "chai";
import { describe, it } from "mocha";

import { translate } from "../../../translation/index.js";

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
];

const historyRequest = {
  model: "deepseek-ai/DeepSeek-V3.1",
  messages: [
    { role: "user", content: "List files and show the date" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "run_bash", arguments: '{"command":"ls"}' },
        },
        {
          id: "call_2",
          type: "function",
          function: { name: "run_bash", arguments: '{"command":"date"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "a.txt\nb.txt" },
    { role: "tool", tool_call_id: "call_2", content: "Thu Oct 9" },
  ],
  tools,
  stream: false,
} as unknown as OpenAIRequest;

async function translateWith(passTools: boolean): Promise<OpenAIRequest> {
  const result = await translate({
    from: "openai",
    to: "openai",
    request: historyRequest,
    context: {
      knownToolNames: ["run_bash"],
      enableXMLToolParsing: true,
      passTools,
    },
  });
  expect(result.success, String(result.error)).to.be.true;
  return result.data as OpenAIRequest;
}

describe("passTools=false: tool call history", () => {
  it("removes every native tool field from the backend payload", async () => {
    const out = await translateWith(false);
    const serialized = JSON.stringify(out);

    expect(out.tools).to.be.undefined;
    expect(serialized).to.not.include('"tool_calls"');
    expect(serialized).to.not.include('"tool_call_id"');
    expect(out.messages.map((m) => m.role)).to.not.include("tool");
  });

  it("renders prior calls as toolbridge XML and results as one user turn", async () => {
    const out = await translateWith(false);
    const assistant = out.messages.find((m) => m.role === "assistant");
    expect(assistant?.content).to.include("<toolbridge_calls>");
    expect(assistant?.content).to.include("<command>ls</command>");
    expect(assistant?.content).to.include("<command>date</command>");

    const last = out.messages[out.messages.length - 1];
    expect(last?.role).to.equal("user");
    expect(last?.content).to.include(
      '<tool_result name="run_bash" id="call_1">\na.txt\nb.txt\n</tool_result>',
    );
    expect(last?.content).to.include("Thu Oct 9");
  });

  it("tags each rendered call and result with its call id", async () => {
    const result = await translate({
      from: "openai",
      to: "openai",
      request: {
        ...historyRequest,
        messages: [
          ...historyRequest.messages.slice(0, 2),
          { role: "tool", tool_call_id: "call_2", content: "Thu Oct 9" },
          { role: "tool", tool_call_id: "call_1", content: "a.txt" },
        ],
      },
      context: { knownToolNames: ["run_bash"], passTools: false },
    });
    const out = result.data as OpenAIRequest;
    const assistant = out.messages.find((m) => m.role === "assistant");
    expect(assistant?.content).to.include(
      '<run_bash id="call_1">\n    <command>ls</command>\n  </run_bash>',
    );
    expect(assistant?.content).to.include('<run_bash id="call_2">');

    const last = out.messages[out.messages.length - 1]?.content as string;
    expect(
      last.indexOf('<tool_result name="run_bash" id="call_2">\nThu Oct 9'),
    ).to.equal(0);
    expect(last).to.include(
      '<tool_result name="run_bash" id="call_1">\na.txt\n</tool_result>',
    );
  });

  it("wraps values containing markup in CDATA", async () => {
    const result = await translate({
      from: "openai",
      to: "openai",
      request: {
        model: "m",
        messages: [
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: {
                  name: "run_bash",
                  arguments: JSON.stringify({
                    command: "echo '</command>' && a]]>b",
                  }),
                },
              },
            ],
          },
          {
            role: "tool",
            tool_call_id: "call_1",
            content: "<html></tool_result>",
          },
        ],
      },
      context: { passTools: false },
    });
    const out = result.data as OpenAIRequest;
    expect(out.messages[0]?.content).to.include(
      "<command><![CDATA[echo '</command>' && a]]]]><![CDATA[>b]]></command>",
    );
    expect(out.messages[1]?.content).to.equal(
      '<tool_result name="run_bash" id="call_1">\n<![CDATA[<html></tool_result>]]>\n</tool_result>',
    );
  });

  it("flattens legacy function_call history", async () => {
    const result = await translate({
      from: "openai",
      to: "openai",
      request: {
        model: "m",
        messages: [
          { role: "user", content: "List files" },
          {
            role: "assistant",
            content: null,
            function_call: { name: "run_bash", arguments: '{"command":"ls"}' },
          },
          { role: "function", name: "run_bash", content: "a.txt" },
        ],
      },
      context: { passTools: false },
    });
    expect(result.success, String(result.error)).to.be.true;
    const out = result.data as OpenAIRequest;
    const serialized = JSON.stringify(out.messages);
    expect(serialized).to.not.include("function_call");
    expect(out.messages.map((m) => m.role)).to.deep.equal([
      "user",
      "assistant",
      "user",
    ]);
    expect(out.messages[1]?.content).to.match(
      /<run_bash id="[^"]+">\n {4}<command>ls<\/command>/,
    );
    expect(out.messages[2]?.content).to.match(
      /^<tool_result name="run_bash" id="[^"]+">\na\.txt\n<\/tool_result>$/,
    );
  });

  it("keeps native history untouched when passTools=true", async () => {
    const out = await translateWith(true);
    expect(out.messages.some((m) => m.role === "tool")).to.be.true;
  });
});
