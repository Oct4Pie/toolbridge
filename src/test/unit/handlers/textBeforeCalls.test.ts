import assert from "node:assert/strict";

import {
  FORMAT_OLLAMA,
  FORMAT_OPENAI,
} from "../../../handlers/formatDetector.js";
import { handleNonStreamingResponse } from "../../../handlers/nonStreamingHandler.js";
import { OllamaConverter } from "../../../translation/converters/ollama/index.js";
import { createConversionContext } from "../../../translation/utils/contextFactory.js";

import type { RequestFormat } from "../../../types/index.js";

type Json = Record<string, unknown>;

const CALL = "<get_weather><city>Oslo</city></get_weather>";
const TOOLS = ["get_weather"];

/** A backend's reply with this message. */
const reply = (backend: RequestFormat, message: Json): Json =>
  backend === FORMAT_OLLAMA
    ? { model: "m", created_at: "2026-01-01T00:00:00Z", message, done: true }
    : { model: "m", choices: [{ index: 0, message, finish_reason: "stop" }] };

async function received(
  client: RequestFormat,
  backend: RequestFormat,
  message: Json,
): Promise<{ text: unknown; calls: number }> {
  const response = (await handleNonStreamingResponse(
    reply(backend, { role: "assistant", ...message }),
    client,
    backend,
    TOOLS,
  )) as { message?: Json; choices?: Array<{ message: Json }> };
  const { content, tool_calls: calls } =
    response.message ?? response.choices?.[0]?.message ?? {};
  return {
    text: content,
    calls: (calls as unknown[] | undefined)?.length ?? 0,
  };
}

describe("The text before a call, without streaming", () => {
  for (const client of [FORMAT_OPENAI, FORMAT_OLLAMA]) {
    for (const backend of [FORMAT_OPENAI, FORMAT_OLLAMA]) {
      describe(`${backend} backend, ${client} client`, () => {
        for (const [label, content, text] of [
          ["a sentence", `Let me check.\n\n${CALL}`, "Let me check.\n\n"],
          ["text after it too", `One moment. ${CALL} Done.`, "One moment. "],
          [
            "a call in the wrapper",
            `Sure. <toolbridge_calls>${CALL}</toolbridge_calls>`,
            "Sure. ",
          ],
          ["two calls", `Both: ${CALL} and ${CALL}`, "Both: "],
          [
            "a mention",
            `I'll use <get_weather>. ${CALL}`,
            "I'll use <get_weather>. ",
          ],
          [
            "thinking",
            `<think>${CALL}?</think>Yes. ${CALL}`,
            `<think>${CALL}?</think>Yes. `,
          ],
          [
            "a call in a code block",
            `Here:\n\`\`\`xml\n${CALL}\n\`\`\``,
            "Here:\n",
          ],
          [
            "a code block of its own",
            `Run:\n\`\`\`sh\nls\n\`\`\`\n${CALL}`,
            "Run:\n```sh\nls\n```\n",
          ],
        ] as const) {
          it(`is kept: ${label}`, async () => {
            const result = await received(client, backend, { content });
            assert.equal(result.text, text);
            assert.equal(result.calls, label === "two calls" ? 2 : 1);
          });
        }

        it("is empty if there is none", async () => {
          for (const content of [
            CALL,
            `\n\n${CALL}`,
            `\`\`\`xml\n${CALL}\n\`\`\``,
          ]) {
            const result = await received(client, backend, { content });
            assert.equal(result.text ?? "", "");
            assert.equal(result.calls, 1);
          }
        });

        it("is kept next to a native call", async () => {
          const args = { city: "Oslo" };
          const call = {
            id: "call_1",
            type: "function",
            function: {
              name: "get_weather",
              arguments:
                backend === FORMAT_OPENAI ? JSON.stringify(args) : args,
            },
          };
          const result = await received(client, backend, {
            content: "Let me check.",
            tool_calls: [call],
          });
          assert.deepEqual(result, { text: "Let me check.", calls: 1 });
        });
      });
    }
  }
});

describe("Text next to a native call in a streamed Ollama chunk", () => {
  const translate = async (content: string) => {
    const chunk = await new OllamaConverter().chunkToGeneric(
      {
        model: "m",
        message: {
          role: "assistant",
          content,
          tool_calls: [
            { function: { name: "get_weather", arguments: { city: "Oslo" } } },
          ],
        },
        done: false,
      },
      createConversionContext("ollama", "openai"),
    );
    return chunk?.choices[0]?.delta;
  };

  it("is kept", async () => {
    const delta = await translate("Let me check.");
    assert.equal(delta?.content, "Let me check.");
    assert.equal(delta?.tool_calls?.length, 1);
  });

  it("isn't sent if it is empty", async () => {
    const delta = await translate("");
    assert.ok(delta && !("content" in delta));
    assert.equal(delta.tool_calls?.length, 1);
  });
});
