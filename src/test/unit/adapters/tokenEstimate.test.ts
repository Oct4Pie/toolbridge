import { expect } from "chai";
import { describe, it } from "mocha";

import { toChatRequest } from "../../../handlers/adapters/anthropicRequest.js";
import {
  estimateBackendTokens,
  estimateTokens,
} from "../../../handlers/adapters/tokenEstimate.js";
import { configService } from "../../../services/index.js";

const chatBody = {
  model: "m",
  messages: [{ role: "user", content: "Weather in Paris?" }],
  tools: [
    {
      type: "function",
      function: {
        name: "get_weather",
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
    },
  ],
};
const asSent = Math.ceil(
  JSON.stringify([chatBody.messages, chatBody.tools]).length / 4,
);

describe("estimateBackendTokens", () => {
  it("counts the tool instructions added in XML mode", async () => {
    const xml = await estimateBackendTokens(structuredClone(chatBody), {
      "x-toolbridge-pass-tools": "false",
    });
    expect(xml).to.be.above(asSent + 150);
  });

  it("counts native tools as the client sent them", async () => {
    const native = await estimateBackendTokens(structuredClone(chatBody), {
      "x-toolbridge-pass-tools": "true",
    });
    expect(native).to.be.within(asSent - 10, asSent + 50);
  });
});

describe("Images in token estimates", () => {
  const getBackendMode = configService.getBackendMode;
  const megabyte = "iVBORw0KGgo".padEnd(1024 * 1024, "A");
  const image = (data: string) => ({
    type: "image",
    source: { type: "base64", media_type: "image/png", data },
  });
  const request = (...content: object[]) =>
    toChatRequest({
      model: "m",
      max_tokens: 5,
      messages: [
        { role: "user", content: [{ type: "text", text: "Look" }, ...content] },
      ],
    });

  afterEach(() => {
    configService.getBackendMode = getBackendMode;
  });

  for (const backend of ["openai", "ollama"] as const) {
    it(`count the same whatever their file size, for ${backend}`, async () => {
      configService.getBackendMode = () => backend;
      const count = (...content: object[]) =>
        estimateBackendTokens(request(...content), {});
      const large = await count(image(megabyte));
      expect(large).to.equal(await count(image("iVBORw0KGgo")));
      expect(large).to.be.within(1000, 3000);
      expect(await count(image(megabyte), image(megabyte))).to.be.within(
        large + 1000,
        large + 3000,
      );
    });
  }

  it("count when they are given by address", () => {
    const { messages } = request({
      type: "image",
      source: { type: "url", url: "https://example.com/a.png" },
    });
    expect(estimateTokens(messages, undefined)).to.be.within(1000, 3000);
  });

  it("don't change the estimate of the text", () => {
    const text = "x".repeat(4000);
    const messages = [
      { role: "user", content: text },
      { role: "user", content: [{ type: "text", text }] },
    ];
    expect(estimateTokens(messages, chatBody.tools)).to.equal(
      Math.ceil(JSON.stringify([messages, chatBody.tools]).length / 4),
    );
  });
});
