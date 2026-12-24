import assert from "node:assert/strict";

import axios, { AxiosHeaders } from "axios";

import ollamaGenerateHandler from "../../../handlers/ollamaGenerateHandler.js";
import { configService } from "../../../services/index.js";

import type { Request, Response } from "express";

const PNG = "iVBORw0KGgoAAAANSUhEUg==";

type Backend = "openai" | "ollama";

const REPLIES: Record<Backend, unknown> = {
  openai: {
    id: "c1",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "ok" },
        finish_reason: "stop",
      },
    ],
  },
  ollama: {
    model: "m",
    created_at: "2026-01-01T00:00:00Z",
    message: { role: "assistant", content: "ok" },
    done: true,
    done_reason: "stop",
  },
};

/** Posts to the /api/generate handler and returns the messages the backend got. */
async function sentToBackend(
  backend: Backend,
  body: Record<string, unknown>,
): Promise<unknown[]> {
  const adapter = axios.defaults.adapter;
  const getBackendMode = configService.getBackendMode;
  let sent: string | undefined;
  const res = {
    headersSent: false,
    setHeader: () => res,
    status: () => res,
    json: () => res,
    once: () => res,
  };
  try {
    configService.getBackendMode = () => backend;
    axios.defaults.adapter = async (config) => {
      sent = String(config.data);
      return {
        data: REPLIES[backend],
        status: 200,
        statusText: "OK",
        headers: new AxiosHeaders(),
        config,
      };
    };
    await ollamaGenerateHandler(
      {
        body: { model: "m", stream: false, ...body },
        headers: {},
        url: "/api/generate",
      } as unknown as Request,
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
  assert.ok(sent, "nothing was sent to the backend");
  return (JSON.parse(sent) as { messages: unknown[] }).messages;
}

describe("/api/generate request", () => {
  it("sends images to an OpenAI backend as image_url parts", async () => {
    assert.deepEqual(
      await sentToBackend("openai", { prompt: "Describe", images: [PNG] }),
      [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe" },
            {
              type: "image_url",
              image_url: { url: `data:image/png;base64,${PNG}` },
            },
          ],
        },
      ],
    );
  });

  it("sends images to an Ollama backend as images", async () => {
    assert.deepEqual(
      await sentToBackend("ollama", { prompt: "Describe", images: [PNG] }),
      [{ role: "user", content: "Describe", images: [PNG] }],
    );
  });

  for (const backend of ["openai", "ollama"] as const) {
    it(`sends the system prompt to an ${backend} backend`, async () => {
      assert.deepEqual(
        await sentToBackend(backend, {
          prompt: "Hi",
          system: "Answer in French",
        }),
        [
          { role: "system", content: "Answer in French" },
          { role: "user", content: "Hi" },
        ],
      );
    });
  }

  it("sends a bare prompt, or an empty system prompt, as one message", async () => {
    const hi = [{ role: "user", content: "Hi" }];
    assert.deepEqual(await sentToBackend("openai", { prompt: "Hi" }), hi);
    assert.deepEqual(
      await sentToBackend("openai", { prompt: "Hi", system: "" }),
      hi,
    );
  });
});
