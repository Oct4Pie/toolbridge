import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";

import { expect } from "chai";
import express, { type ErrorRequestHandler } from "express";
import { describe, it } from "mocha";

import chatCompletionsHandler from "../../../handlers/chatHandler.js";

import type { ManagedChat } from "../../../gateway/chatContext.js";
import type { AddressInfo } from "node:net";

describe("a request that fails after the provider has started to answer", () => {
  it("closes the provider's stream", async () => {
    const stream = new Readable({ read: () => undefined });
    const managed: ManagedChat = {
      dispatch: async () => ({ body: stream, format: "openai" }),
      serverTiming: () => {
        throw new Error("a mistake in our code");
      },
      streamError: () => undefined,
    };
    const app = express();
    app.post("/v1/chat/completions", express.json(), async (req, res) => {
      res.locals["managedChat"] = managed;
      await chatCompletionsHandler(req, res);
    });
    const failed: ErrorRequestHandler = (_error, _req, res, _next) => {
      res.status(500).end();
    };
    app.use(failed);
    const server = createServer(app).listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      const response = await fetch(
        `http://127.0.0.1:${port}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "m",
            stream: true,
            messages: [{ role: "user", content: "hi" }],
          }),
        },
      );
      expect(response.status).to.equal(500);
      expect(stream.destroyed).to.equal(true);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});
