import assert from "node:assert/strict";

import axios, { AxiosHeaders } from "axios";

import ollamaShowHandler from "../../../handlers/ollamaShowHandler.js";
import { configService } from "../../../services/index.js";
import { modelFormatter } from "../../../services/model/ModelFormatter.js";
import { modelConverter } from "../../../translation/converters/modelConverter.js";

import type { OpenAIModel } from "../../../translation/types/models.js";
import type { Request, Response } from "express";

/** Posts to /api/show, and returns the name that Ollama was asked for. */
async function show(body: Record<string, unknown>): Promise<{
  status: number;
  asked: unknown;
}> {
  const { getBackendMode } = configService;
  const adapter = axios.defaults.adapter;
  const result = { status: 200, asked: undefined as unknown };
  const res = {
    status: (status: number) => {
      result.status = status;
      return res;
    },
    json: () => res,
  };
  try {
    configService.getBackendMode = () => "ollama";
    axios.defaults.adapter = async (config) => {
      result.asked = (JSON.parse(String(config.data)) as { name: string }).name;
      return {
        data: { details: { family: "llama" }, capabilities: [] },
        status: 200,
        statusText: "OK",
        headers: new AxiosHeaders(),
        config,
      };
    };
    await ollamaShowHandler(
      { body, headers: {} } as Request,
      res as unknown as Response,
    );
  } finally {
    configService.getBackendMode = getBackendMode;
    if (adapter) {
      axios.defaults.adapter = adapter;
    } else {
      delete axios.defaults.adapter;
    }
  }
  return result;
}

describe("/api/show", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["model", { model: "qwen3" }],
    ["name, the older field", { name: "qwen3" }],
    ["model next to an empty name", { name: "", model: "qwen3" }],
    ["name next to an empty model", { name: "qwen3", model: "" }],
    ["model if both are set, as Ollama does", { name: "old", model: "qwen3" }],
  ];
  for (const [name, body] of cases) {
    it(`reads ${name}`, async () => {
      assert.deepEqual(await show(body), { status: 200, asked: "qwen3" });
    });
  }

  it("refuses a request that names no model", async () => {
    const refused = { status: 400, asked: undefined };
    assert.deepEqual(await show({}), refused);
    assert.deepEqual(await show({ name: "", model: "" }), refused);
  });
});

describe("/api/tags", () => {
  it("lists the names that chat requests take", () => {
    const model = {
      id: "acme/fast-1",
      name: "Acme: Fast 1",
      created: 1,
    } as unknown as OpenAIModel;
    const { models } = modelFormatter.formatAsOllamaResponse([
      modelConverter.fromOpenAI(model),
    ]);
    assert.deepEqual(
      models.map((listed) => [listed.name, listed.model]),
      [["acme/fast-1", "acme/fast-1"]],
    );
  });
});
