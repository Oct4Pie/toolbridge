import { once } from "node:events";
import { Readable } from "node:stream";

import { expect } from "chai";
import express from "express";
import { after, afterEach, before, describe, it } from "mocha";

import chatCompletionsHandler from "../../../handlers/chatHandler.js";
import { backendService } from "../../../services/backendService.js";

import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

type Json = Record<string, unknown>;

interface Sent {
  payload: Json;
  stream: boolean;
  format: string;
}

const original = backendService.sendRequest.bind(backendService);
let sent: Sent | undefined;
let reply: (payload: Json) => unknown = () => ({});

const openaiReply = (content: string): Json => ({
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1,
  model: "m",
  choices: [
    {
      index: 0,
      finish_reason: "stop",
      message: { role: "assistant", content },
    },
  ],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

const patchTool = {
  type: "custom",
  custom: {
    name: "apply_patch",
    description: "Apply a patch",
    format: {
      type: "grammar",
      grammar: { syntax: "lark", definition: 'start: "*** Begin Patch"' },
    },
  },
};

const searchTool = {
  type: "function",
  function: {
    name: "search",
    parameters: { type: "object", properties: { q: { type: "string" } } },
  },
};

const user = [{ role: "user", content: "fix it" }];

describe("chat handler compatibility", () => {
  let server: Server;
  let base = "";

  before(async () => {
    backendService.sendRequest = (async (
      payload: unknown,
      stream: boolean,
      format: string,
    ) => {
      sent = { payload: payload as Json, stream, format };
      await Promise.resolve();
      return reply(payload as Json);
    }) as typeof backendService.sendRequest;
    const app = express();
    app.use(express.json());
    app.post("/v1/chat/completions", chatCompletionsHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    backendService.sendRequest = original;
    server.close();
  });

  afterEach(() => {
    sent = undefined;
  });

  const post = (body: Json, headers: Record<string, string> = {}) =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  it("routes to the backend format named in x-backend-format", async () => {
    reply = () => ({
      model: "m",
      created_at: "2026-01-01T00:00:00Z",
      message: { role: "assistant", content: "hi" },
      done: true,
    });
    const res = await post(
      { model: "m", messages: user },
      { "x-backend-format": "ollama" },
    );
    const body = (await res.json()) as Json;
    expect(sent?.format).to.equal("ollama");
    expect(sent?.payload).to.not.have.key("max_tokens");
    const choice = (body["choices"] as Json[])[0];
    expect(choice?.["message"]).to.include({ content: "hi" });
  });

  it("emulates custom tools in XML mode and returns custom calls", async () => {
    reply = () =>
      openaiReply("<apply_patch><input>*** Begin Patch</input></apply_patch>");
    const res = await post(
      { model: "m", messages: user, tools: [patchTool] },
      { "x-toolbridge-pass-tools": "false" },
    );
    expect(res.status).to.equal(200);
    const prompt = JSON.stringify(sent?.payload["messages"]);
    expect(sent?.payload).to.not.have.key("tools");
    expect(prompt).to.contain("apply_patch").and.contain("lark grammar");
    const body = (await res.json()) as Json;
    const message = (body["choices"] as Json[])[0]?.["message"] as Json;
    expect(message["tool_calls"]).to.deep.equal([
      {
        id: ((message["tool_calls"] as Json[])[0] as Json)["id"],
        type: "custom",
        custom: { name: "apply_patch", input: "*** Begin Patch" },
      },
    ]);
  });

  it("streams custom calls back in XML mode", async () => {
    const xml = "<apply_patch><input>*** Begin Patch</input></apply_patch>";
    reply = () =>
      Readable.from([
        `data: ${JSON.stringify({
          id: "c",
          object: "chat.completion.chunk",
          created: 1,
          model: "m",
          choices: [{ index: 0, delta: { content: xml }, finish_reason: null }],
        })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    const res = await post(
      { model: "m", messages: user, tools: [patchTool], stream: true },
      { "x-toolbridge-pass-tools": "false" },
    );
    const text = await res.text();
    const calls = text
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .flatMap((l) => {
        const chunk = JSON.parse(l.slice(6)) as {
          choices: Array<{ delta: { tool_calls?: Json[] } }>;
        };
        return chunk.choices[0]?.delta.tool_calls ?? [];
      });
    expect(calls).to.have.length(1);
    expect(calls[0]).to.deep.include({
      type: "custom",
      custom: { name: "apply_patch", input: "*** Begin Patch" },
    });
  });

  it("passes custom tools through natively with passTools", async () => {
    reply = () => openaiReply("ok");
    const res = await post(
      { model: "m", messages: user, tools: [patchTool] },
      { "x-toolbridge-pass-tools": "true" },
    );
    expect(res.status).to.equal(200);
    expect(sent?.payload["tools"]).to.deep.equal([patchTool]);
  });

  it("narrows tools for allowed_tools", async () => {
    reply = () => openaiReply("ok");
    await post(
      {
        model: "m",
        messages: user,
        tools: [searchTool, patchTool],
        tool_choice: {
          type: "allowed_tools",
          allowed_tools: {
            mode: "required",
            tools: [{ type: "function", function: { name: "search" } }],
          },
        },
      },
      { "x-toolbridge-pass-tools": "true" },
    );
    expect(sent?.payload["tools"]).to.deep.equal([searchTool]);
    expect(sent?.payload["tool_choice"]).to.equal("required");
  });
});
