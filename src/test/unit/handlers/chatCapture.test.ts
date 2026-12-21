import { once } from "node:events";

import { expect } from "chai";
import express, { type Request, type Response } from "express";
import { after, before, describe, it } from "mocha";

import { captureChatOutput } from "../../../handlers/adapters/chatCapture.js";

import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

function relay(res: Response): void {
  const seen: unknown[] = [];
  const out = captureChatOutput(res, {
    json: (status, body) => out.sendJson(status, { wrapped: body, status }),
    chunk: (chunk) => {
      seen.push(chunk);
      out.send(`event: piece\ndata: ${JSON.stringify(chunk)}\n\n`);
    },
    done: () => {
      out.send(`event: end\ndata: ${seen.length}\n\n`);
      out.end();
    },
  });
}

describe("captureChatOutput", () => {
  let server: Server;
  let base = "";

  before(async () => {
    const app = express();
    app.get("/json", (_req: Request, res: Response) => {
      relay(res);
      res.status(429).json({ error: "slow down" });
    });
    app.get("/sse", (_req: Request, res: Response) => {
      relay(res);
      res.setHeader("Content-Type", "text/event-stream");
      res.write(': keep-alive\n\ndata: {"a":1}\n\ndata: {"b"');
      res.write(":2}\n\ndata: not json\n\n");
      res.write("data: [DONE]\n\n");
      res.end();
    });
    app.get("/cut", (_req: Request, res: Response) => {
      relay(res);
      res.write('data: {"a":1}\n\n');
      res.end();
    });
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.close();
  });

  it("hands JSON bodies to the adapter with the status", async () => {
    const res = await fetch(`${base}/json`);
    expect(res.status).to.equal(429);
    expect(await res.json()).to.deep.equal({
      wrapped: { error: "slow down" },
      status: 429,
    });
  });

  it("parses SSE data split across writes and skips comments", async () => {
    const text = await (await fetch(`${base}/sse`)).text();
    expect(text).to.equal(
      'event: piece\ndata: {"a":1}\n\n' +
        'event: piece\ndata: {"b":2}\n\n' +
        "event: end\ndata: 2\n\n",
    );
  });

  it("finishes once when the stream ends without [DONE]", async () => {
    const text = await (await fetch(`${base}/cut`)).text();
    expect(text).to.equal(
      'event: piece\ndata: {"a":1}\n\nevent: end\ndata: 1\n\n',
    );
  });
});
