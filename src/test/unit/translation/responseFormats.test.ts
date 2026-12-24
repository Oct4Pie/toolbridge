import { expect } from "chai";
import express from "express";
import { after, before, describe, it } from "mocha";

import chatCompletionsHandler from "../../../handlers/chatHandler.js";
import { backendService } from "../../../services/backendService.js";
import { translationService } from "../../../services/index.js";

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

type Provider = "openai" | "ollama";

const schema = { type: "object", properties: { city: { type: "string" } } };

async function sent(
  responseFormat: unknown,
  to: Provider,
): Promise<Record<string, unknown>> {
  const request = {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    response_format: responseFormat,
  };
  return (await translationService.translateRequest(
    request,
    "openai",
    to,
    [],
    true,
  )) as Record<string, unknown>;
}

describe("response_format", () => {
  for (const format of [
    { type: "text" },
    { type: "json_object" },
    { type: "json_object", schema },
    { type: "json_schema", json_schema: { name: "city", schema } },
    { type: "grammar", grammar: 'root ::= "yes" | "no"' },
    { type: "regex", pattern: "[a-z]+" },
    { type: "structural_tag", structures: [], triggers: ["<call"] },
  ]) {
    it(`reaches an OpenAI-compatible backend as it was sent: ${JSON.stringify(format)}`, async () => {
      expect((await sent(format, "openai"))["response_format"]).to.deep.equal(
        format,
      );
    });
  }

  for (const [format, expected] of [
    [{ type: "text" }, undefined],
    [{ type: "json_object" }, "json"],
    [{ type: "json_object", schema }, schema],
    [{ type: "json_schema", json_schema: { name: "city", schema } }, schema],
    // Only the gateway converts these for Ollama, for the other providers' sake.
    [{ type: "grammar", grammar: 'root ::= "yes"' }, undefined],
  ] as const) {
    it(`becomes Ollama's format: ${JSON.stringify(format)}`, async () => {
      expect((await sent(format, "ollama"))["format"]).to.deep.equal(expected);
    });
  }
});

describe("response_format that Ollama doesn't support", () => {
  const original = backendService.sendRequest.bind(backendService);
  let server: Server;
  let formats: unknown[] = [];

  before(async () => {
    backendService.sendRequest = ((payload: { format?: unknown }) => {
      formats.push(payload.format);
      return Promise.resolve({
        model: "m",
        message: { role: "assistant", content: "{}" },
        done: true,
      });
    }) as typeof backendService.sendRequest;
    const app = express();
    app.use(express.json());
    app.post("/v1/chat/completions", chatCompletionsHandler);
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
  });

  after(() => {
    backendService.sendRequest = original;
    server.close();
  });

  const post = (responseFormat: unknown): Promise<Response> => {
    formats = [];
    const { port } = server.address() as AddressInfo;
    return fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-backend-format": "ollama",
      },
      body: JSON.stringify({
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        response_format: responseFormat,
      }),
    });
  };

  it("is an error that says what to use", async () => {
    const response = await post({ type: "grammar", grammar: 'root ::= "yes"' });
    expect(response.status).to.equal(400);
    expect(await response.text()).to.include(
      'Ollama doesn\'t support response_format \\"grammar\\". Use \\"json_schema\\" or \\"json_object\\".',
    );
    expect(formats).to.deep.equal([]);
  });

  it("doesn't affect the ones it has", async () => {
    expect((await post({ type: "json_object", schema })).status).to.equal(200);
    expect(formats).to.deep.equal([schema]);
  });
});
