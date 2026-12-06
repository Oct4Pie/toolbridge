import { EventEmitter } from "events";

import { expect } from "chai";
import { describe, it } from "mocha";

import {
  normalizeLegacyFunctions,
  toLegacyFunctionResponse,
  useLegacyFunctionStream,
} from "../../../utils/legacyFunctions.js";

import type { Response } from "express";

const fn = {
  name: "get_weather",
  parameters: { type: "object", properties: {} },
};

describe("legacy functions", () => {
  it("maps functions and function_call to tools and tool_choice", () => {
    const body: Record<string, unknown> = {
      functions: [fn],
      function_call: { name: "get_weather" },
    };
    expect(normalizeLegacyFunctions(body)).to.be.true;
    expect(body).to.deep.equal({
      tools: [{ type: "function", function: fn }],
      tool_choice: { type: "function", function: { name: "get_weather" } },
    });
  });

  it("leaves requests with tools alone", () => {
    const body: Record<string, unknown> = { functions: [fn], tools: [] };
    expect(normalizeLegacyFunctions(body)).to.be.false;
    expect(body).to.have.property("functions");
  });

  it("maps a tool call response to function_call", () => {
    const out = toLegacyFunctionResponse({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "a",
                type: "function",
                function: {
                  name: "get_weather",
                  arguments: '{"city":"Paris"}',
                },
              },
              {
                id: "b",
                type: "function",
                function: { name: "get_weather", arguments: "{}" },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    });
    expect(out.choices[0]).to.deep.equal({
      message: {
        role: "assistant",
        content: null,
        function_call: { name: "get_weather", arguments: '{"city":"Paris"}' },
      },
      finish_reason: "function_call",
    });
  });

  it("rewrites streamed tool_call deltas", () => {
    const written: string[] = [];
    const res = Object.assign(new EventEmitter(), {
      write: (chunk: string) => {
        written.push(chunk);
        return true;
      },
      end: () => undefined,
    }) as unknown as Response;
    useLegacyFunctionStream(res);

    const event = (delta: unknown, finish: string | null = null): string =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const full =
      event({
        tool_calls: [
          {
            index: 0,
            id: "a",
            type: "function",
            function: { name: "get_weather", arguments: "" },
          },
        ],
      }) +
      event({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] }) +
      event({}, "tool_calls");
    res.write(full.slice(0, 40));
    res.write(full.slice(40));
    res.write("data: [DONE]\n\n");
    res.end();

    const chunks = written
      .join("")
      .split("\n\n")
      .filter((e) => e.startsWith("data: {"))
      .map(
        (e) =>
          JSON.parse(e.slice(6)) as {
            choices: Array<{
              delta: Record<string, unknown>;
              finish_reason: string | null;
            }>;
          },
      );
    expect(chunks.map((c) => c.choices[0]?.delta)).to.deep.equal([
      { function_call: { name: "get_weather", arguments: "" } },
      { function_call: { arguments: "{}" } },
      {},
    ]);
    expect(chunks[2]?.choices[0]?.finish_reason).to.equal("function_call");
    expect(written.join("")).to.include("data: [DONE]\n\n");
  });
});
