import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { mock } from "node:test";

import axios, { AxiosError, AxiosHeaders } from "axios";
import express from "express";

import { messagesHandler } from "../../../handlers/adapters/messages.js";

import type { AddressInfo } from "node:net";

const PING_MS = 10_000;
const TOO_LONG = "prompt is too long: 300000 tokens > 131072 maximum";

/** The events of a streamed reply, without the pings. */
async function eventsOf(reply: Response): Promise<Array<Record<string, any>>> {
  return (await reply.text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice("data: ".length)))
    .filter((event) => event.type !== "ping");
}

describe("Backend errors that come after the first ping", () => {
  const adapter = axios.defaults.adapter;
  let server: Server;
  let base = "";

  const ask = (stream: boolean): Promise<Response> =>
    fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "m",
        max_tokens: 5,
        stream,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

  /** Makes the backend refuse each request after `waitMs`. */
  const refuseAfter = (waitMs: number, status: number): void => {
    axios.defaults.adapter = async (config) => {
      mock.timers.tick(waitMs);
      throw new AxiosError("Refused", undefined, config, undefined, {
        config,
        data: { error: { message: TOO_LONG } },
        headers: new AxiosHeaders(),
        status,
        statusText: "Refused",
      });
    };
  };

  before(async () => {
    const app = express();
    app.post("/v1/messages", express.json(), messagesHandler);
    server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    mock.timers.enable({ apis: ["setInterval"] });
  });

  afterEach(() => {
    mock.timers.reset();
    if (adapter) {
      axios.defaults.adapter = adapter;
    } else {
      delete axios.defaults.adapter;
    }
  });

  after(() => {
    server.close();
    server.closeAllConnections();
  });

  for (const [status, type] of [
    [400, "invalid_request_error"],
    [429, "rate_limit_error"],
  ] as const) {
    it(`sends a ${status} as an error event`, async () => {
      refuseAfter(PING_MS, status);
      const reply = await ask(true);
      assert.equal(reply.status, 200);
      const events = await eventsOf(reply);
      assert.deepEqual(
        events.map((event) => event["type"]),
        ["message_start", "error"],
      );
      assert.equal(events[1]?.["error"].type, type);
      assert.ok(events[1]?.["error"].message.includes(TOO_LONG));
    });
  }

  it("keeps the status of an error that comes before it", async () => {
    refuseAfter(PING_MS - 1, 400);
    const reply = await ask(true);
    assert.equal(reply.status, 400);
    const body = (await reply.json()) as Record<string, any>;
    assert.equal(body["error"].type, "invalid_request_error");
    assert.ok(body["error"].message.includes(TOO_LONG));
  });

  it("keeps the status of a reply that isn't streamed", async () => {
    refuseAfter(PING_MS, 400);
    assert.equal((await ask(false)).status, 400);
  });
});
