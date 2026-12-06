import { expect } from "chai";
import { describe, it } from "mocha";

import { OLLAMA_API_KEY, OPENAI_BACKEND_API_KEY } from "../../../config.js";
import { buildBackendHeaders } from "../../../utils/http/index.js";

describe("buildBackendHeaders key selection", () => {
  it("sends the Ollama key, not the OpenAI key, to an Ollama target", () => {
    const headers = buildBackendHeaders(
      undefined,
      {},
      "chat",
      "ollama",
      "ollama",
    );
    if (OLLAMA_API_KEY) {
      expect(headers.Authorization).to.equal(`Bearer ${OLLAMA_API_KEY}`);
    } else {
      expect(headers.Authorization).to.equal(undefined);
    }
  });

  it("sends the OpenAI key to an OpenAI target", () => {
    const headers = buildBackendHeaders(
      undefined,
      {},
      "chat",
      "openai",
      "openai",
    );
    if (OPENAI_BACKEND_API_KEY) {
      expect(headers.Authorization).to.equal(
        `Bearer ${OPENAI_BACKEND_API_KEY}`,
      );
    }
  });
});
