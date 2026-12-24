import assert from "node:assert/strict";

import { translate } from "../../../translation/index.js";

type Format = "openai" | "ollama";
type Fields = Record<string, unknown>;

/** The fields the backend gets, without the model and the messages. */
async function sent(from: Format, to: Format, fields: Fields): Promise<Fields> {
  const result = await translate({
    from,
    to,
    request: {
      model: "m",
      messages: [{ role: "user", content: "Hi" }],
      ...fields,
    },
  });
  assert.equal(result.success, true);
  const { model, messages, ...rest } = result.data as Fields;
  assert.ok(model && messages);
  return rest;
}

describe("options of an Ollama client, for an OpenAI backend", () => {
  const cases: Array<[string, Fields, Fields]> = [
    ["a list of stop texts", { stop: ["END", "\n"] }, { stop: ["END", "\n"] }],
    ["one stop text", { stop: "END" }, { stop: "END" }],
    ["presence_penalty", { presence_penalty: 0.5 }, { presence_penalty: 0.5 }],
    [
      "frequency_penalty",
      { frequency_penalty: 0.25 },
      { frequency_penalty: 0.25 },
    ],
    ["num_predict", { num_predict: 300 }, { max_tokens: 300 }],
    ["num_predict: -1, no limit", { num_predict: -1 }, {}],
    ["num_predict: -2, the whole context", { num_predict: -2 }, {}],
  ];

  for (const [name, options, expected] of cases) {
    it(`sends ${name}`, async () => {
      assert.deepEqual(await sent("ollama", "openai", { options }), {
        ...expected,
        response_format: { type: "text" },
      });
    });
  }

  it("still reads stop outside of options", async () => {
    assert.deepEqual(
      (await sent("ollama", "openai", { stop: ["END"] }))["stop"],
      ["END"],
    );
  });
});

describe("options for an Ollama backend", () => {
  it("sends one stop text of an OpenAI client as a list", async () => {
    assert.deepEqual(await sent("openai", "ollama", { stop: "END" }), {
      options: { stop: ["END"] },
    });
  });

  it("sends a list of stop texts as it is", async () => {
    assert.deepEqual(await sent("openai", "ollama", { stop: ["A", "B"] }), {
      options: { stop: ["A", "B"] },
    });
  });

  it("leaves out stop: null", async () => {
    assert.deepEqual(await sent("openai", "ollama", { stop: null }), {});
  });

  it("keeps the options of an Ollama client", async () => {
    const options = {
      stop: ["END"],
      num_predict: -1,
      presence_penalty: 0.5,
      frequency_penalty: 0.25,
      repeat_penalty: 1.1,
      min_p: 0.05,
    };
    assert.deepEqual(await sent("ollama", "ollama", { options }), { options });
  });

  it("sends one stop text of an Ollama client as a list", async () => {
    assert.deepEqual(
      await sent("ollama", "ollama", { options: { stop: "END" } }),
      { options: { stop: ["END"] } },
    );
  });
});
