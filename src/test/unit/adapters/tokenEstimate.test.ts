import { expect } from "chai";
import { describe, it } from "mocha";

import { estimateBackendTokens } from "../../../handlers/adapters/tokenEstimate.js";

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
