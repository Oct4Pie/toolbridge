import { expect } from "chai";
import { describe, it } from "mocha";

import { translate } from "../../../translation/index.js";

import type { LLMProvider } from "../../../translation/types/index.js";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const JPEG = "/9j/4AAQSkZJRgABAQ";

async function toBackend(
  to: LLMProvider,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await translate({
    from: "ollama",
    to,
    request: { model: "m", ...request },
    context: { passTools: true },
  });
  expect(result.success, String(result.error)).to.be.true;
  return result.data as Record<string, unknown>;
}

const firstMessage = (req: Record<string, unknown>): Record<string, unknown> =>
  (req["messages"] as Array<Record<string, unknown>>)[0] ?? {};

describe("Ollama images", () => {
  it("/api/chat images become image_url parts for OpenAI", async () => {
    const out = await toBackend("openai", {
      messages: [
        { role: "user", content: "What is this?", images: [PNG, JPEG] },
      ],
    });
    expect(firstMessage(out)["content"]).to.deep.equal([
      { type: "text", text: "What is this?" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
      {
        type: "image_url",
        image_url: { url: `data:image/jpeg;base64,${JPEG}` },
      },
    ]);
  });

  it("/api/generate top-level images are kept", async () => {
    const out = await toBackend("openai", {
      prompt: "Describe",
      images: [PNG],
    });
    const content = firstMessage(out)["content"] as Array<{ type: string }>;
    expect(content.map((p) => p.type)).to.deep.equal(["text", "image_url"]);
  });

  it("text-only messages stay strings", async () => {
    const out = await toBackend("openai", {
      messages: [{ role: "user", content: "hi", images: [] }],
    });
    expect(firstMessage(out)["content"]).to.equal("hi");
  });

  it("round-trips to an Ollama backend", async () => {
    const out = await toBackend("ollama", {
      messages: [{ role: "user", content: "What is this?", images: [PNG] }],
    });
    expect(firstMessage(out)).to.include({ content: "What is this?" });
    expect(firstMessage(out)["images"]).to.deep.equal([PNG]);
  });
});
