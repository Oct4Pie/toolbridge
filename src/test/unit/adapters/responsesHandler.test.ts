import { once } from "node:events";

import { expect } from "chai";
import express, { type Request, type Response } from "express";
import { after, before, describe, it } from "mocha";

import { responsesHandler } from "../../../handlers/adapters/responses/index.js";

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

function cutStream(_req: Request, res: Response): void {
  res.setHeader("Content-Type", "text/event-stream");
  const delta = { content: "partial" };
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
  // what handleStreamingBackendError does once headers are sent
  res.end();
}

function emptyCompletion(_req: Request, res: Response): void {
  res.json({ id: "chatcmpl-1", object: "chat.completion", choices: [] });
}

function post(
  base: string,
  path: string,
  body: object,
): Promise<globalThis.Response> {
  return fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("Responses handler", () => {
  let server: Server;
  let base = "";

  before(async () => {
    const app = express();
    app.use(express.json());
    app.post("/cut", responsesHandler(cutStream));
    app.post("/empty", responsesHandler(emptyCompletion));
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.close();
  });

  it("fails a chat stream that ends without finishing", async () => {
    const res = await post(base, "/cut", {
      model: "m",
      input: "hi",
      stream: true,
    });
    const events = (await res.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
    const last = events.at(-1);
    expect(last?.["type"]).to.equal("response.failed");
    expect(
      (last?.["response"] as Record<string, unknown>)["error"],
    ).to.deep.equal({
      code: "server_error",
      message: "Backend stream ended unexpectedly",
    });
    expect(events.some((e) => e["type"] === "response.completed")).to.equal(
      false,
    );
  });

  it("returns a server error for a completion without choices", async () => {
    const res = await post(base, "/empty", { model: "m", input: "hi" });
    expect(res.status).to.equal(502);
    const body = (await res.json()) as { error: Record<string, unknown> };
    expect(body.error).to.include({
      type: "server_error",
      code: "server_error",
      message: "Backend returned no choices",
    });
  });
});
