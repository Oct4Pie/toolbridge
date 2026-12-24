import assert from "node:assert/strict";

import { translate } from "../../../translation/index.js";

const MODELS = [
  "llama3.2",
  "llama3.2:3b",
  "llama3.2:latest",
  "llama3.1",
  "codellama",
  "mistral",
  "gpt-4o",
  "gpt-4o-mini",
];

describe("model names", () => {
  for (const from of ["openai", "ollama"] as const) {
    for (const to of ["openai", "ollama"] as const) {
      it(`are sent as they are: ${from} client, ${to} backend`, async () => {
        const sent = await Promise.all(
          MODELS.map(async (model) => {
            const result = await translate({
              from: from,
              to: to,
              request: { model, messages: [{ role: "user", content: "Hi" }] },
            });
            return (result.data as { model: string }).model;
          }),
        );
        assert.deepEqual(sent, MODELS);
      });
    }
  }
});
