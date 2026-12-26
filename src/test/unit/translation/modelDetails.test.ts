import { expect } from "chai";
import { describe, it } from "mocha";

import { modelConverter } from "../../../translation/converters/modelConverter.js";

import type {
  OllamaModel,
  OpenAIModel,
} from "../../../translation/types/models.js";

type Fields = Record<string, unknown>;

const listed = (id: string, more: Fields = {}): Fields => ({
  id,
  object: "model",
  created: 1_700_000_000,
  owned_by: "someone",
  ...more,
});

const fromOpenAI = (model: Fields) =>
  modelConverter.fromOpenAI(model as unknown as OpenAIModel);
const forOpenAI = (model: Fields): Fields => ({
  ...modelConverter.toOpenAI(fromOpenAI(model)),
});
const forOllama = (model: Fields): OllamaModel =>
  modelConverter.toOllama(fromOpenAI(model));

describe("model details from an OpenAI-compatible backend", () => {
  for (const field of [
    "context_length",
    "max_input_tokens",
    "max_model_len",
    "context_window",
    "max_context_length",
  ]) {
    it(`reads the context length in ${field}`, () => {
      const model = listed("my-model", { [field]: 40_960 });
      expect(forOpenAI(model)).to.include({ context_length: 40_960 });
    });
  }

  it("gives no context length if the backend doesn't", () => {
    for (const id of ["my-model", "gpt-4o", "claude-sonnet-4-5"]) {
      expect(forOpenAI(listed(id))).not.to.have.property("context_length");
    }
  });

  it("keeps the backend's own fields for OpenAI clients", () => {
    const model = listed("my-model", { root: "/models/my", permission: [] });
    expect(forOpenAI(model)).to.deep.include(model);
  });

  it("gives the creation time in seconds", () => {
    const { created } = forOpenAI({ id: "my-model" });
    expect(created).to.be.closeTo(Date.now() / 1000, 5);
  });

  it("leaves empty for Ollama clients what isn't known", () => {
    const model = forOllama(listed("openai/gpt-4o"));
    expect(model).to.include({
      size: 0,
      modified_at: "2023-11-14T22:13:20.000Z",
    });
    expect(model.details).to.deep.equal({
      format: "",
      family: "gpt",
      families: ["gpt"],
      parameter_size: "",
      quantization_level: "",
    });
  });

  for (const [id, size] of [
    ["qwen3-30b", "30B"],
    ["qwen2.5-1.5b-instruct", "1.5B"],
    ["llama3.1:8b", "8B"],
    ["mixtral-8x7b", "8x7B"],
    ["gpt-oss-120B", "120B"],
    ["qwen3-30b-a3b", "30B"],
    ["phi-4", ""],
    ["v2beta", ""],
  ] as const) {
    it(`reads "${size}" as the size in the name ${id}`, () => {
      expect(forOllama(listed(id)).details.parameter_size).to.equal(size);
    });
  }

  it("gives every model its own digest", () => {
    const digests = ["openai/gpt-4o", "openai/gpt-4o-mini", "openai/gpt-5"].map(
      (id) => forOllama(listed(id)).digest,
    );
    expect(new Set(digests).size).to.equal(3);
    expect(digests[0]).to.match(/^[0-9a-f]{64}$/);
  });
});

describe("model details from an Ollama backend", () => {
  const model = {
    name: "qwen3:8b",
    model: "qwen3:8b",
    modified_at: "2026-01-02T00:00:00Z",
    size: 5_225_388_164,
    digest: "500a1f067a9f",
    details: {
      parent_model: "",
      format: "gguf",
      family: "qwen3",
      families: ["qwen3"],
      parameter_size: "8.2B",
      quantization_level: "Q4_K_M",
    },
  };
  // What Ollama lists for a model in its cloud.
  const cloud = {
    ...model,
    name: "kimi:cloud",
    details: {
      parent_model: "",
      format: "",
      family: "",
      families: null,
      parameter_size: "",
      quantization_level: "",
    },
  };
  const read = (from: object) =>
    modelConverter.fromOllama(from as unknown as OllamaModel);

  it("passes them on to Ollama clients as they are", () => {
    for (const from of [model, cloud]) {
      const { capabilities, ...rest } = modelConverter.toOllama(read(from));
      expect(rest).to.deep.equal(from);
      expect(capabilities).to.include("tools");
    }
  });

  it("keeps the capabilities Ollama lists", () => {
    const from = { ...model, capabilities: ["completion", "thinking"] };
    const { capabilities } = modelConverter.toOllama(read(from));
    expect(capabilities).to.include.members(["thinking", "tools"]);
    expect(capabilities).to.have.length(new Set(capabilities).size);
  });

  it("gives OpenAI clients only what is known", () => {
    const shown: Fields = { ...modelConverter.toOpenAI(read(model)) };
    expect(shown).to.include({
      id: "qwen3:8b",
      object: "model",
      created: 1_767_312_000,
      description: "qwen3 - 8.2B",
    });
    expect(shown).not.to.have.any.keys("context_length", "digest", "details");
    expect(modelConverter.toOpenAI(read(cloud)).description).to.equal(
      "Ollama model: kimi:cloud",
    );
  });
});
