import assert from "node:assert/strict";
import { once } from "node:events";
import { request, type Server } from "node:http";

import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";

import { jsonBody } from "../../../server/jsonBody.js";

import type { AddressInfo } from "node:net";

const BODY = JSON.stringify({ model: "m" });
const FORM = "application/x-www-form-urlencoded";

describe("jsonBody", () => {
  let server: Server;

  before(async () => {
    const app = express();
    app.post("/", jsonBody, (req: Request, res: Response) => {
      res.json(req.body);
    });
    app.use(
      (
        error: Error & { status?: number },
        _req: Request,
        res: Response,
        _next: NextFunction,
      ) => {
        res.status(error.status ?? 500).send(error.message);
      },
    );
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
  });

  after(() => {
    server.close();
  });

  // fetch adds a content type of its own, so this uses node:http.
  async function post(
    headers: Record<string, string>,
    body = BODY,
  ): Promise<{ status: number | undefined; text: string }> {
    const { port } = server.address() as AddressInfo;
    const req = request({ host: "127.0.0.1", port, method: "POST", headers });
    req.end(body);
    const [res] = (await once(req, "response")) as [
      AsyncIterable<Buffer> & { statusCode?: number },
    ];
    let text = "";
    for await (const chunk of res) {
      text += chunk.toString();
    }
    return { status: res.statusCode, text };
  }

  const accepted: Array<[string, Record<string, string>]> = [
    ["JSON", { "content-type": "application/json" }],
    [
      "JSON with a charset",
      { "content-type": "application/json; charset=utf-8" },
    ],
    ["curl -d", { "content-type": FORM }],
    ["plain text", { "content-type": "text/plain" }],
    ["no content type", {}],
    [
      "JSON from a web page",
      { "content-type": "application/json", origin: "https://example.com" },
    ],
  ];
  for (const [name, headers] of accepted) {
    it(`reads a body sent as: ${name}`, async () => {
      assert.deepEqual(await post(headers), { status: 200, text: BODY });
    });
  }

  for (const type of [FORM, "text/plain"]) {
    it(`refuses ${type} from a web page`, async () => {
      const headers = { "content-type": type, origin: "https://example.com" };
      const { status, text } = await post(headers);
      assert.equal(status, 400);
      assert.equal(text, "Missing JSON request body");
    });
  }

  it("refuses a sandboxed page, whose origin is null", async () => {
    const headers = { "content-type": "text/plain", origin: "null" };
    assert.equal((await post(headers)).status, 400);
  });

  it("says why a body is not JSON", async () => {
    const { status, text } = await post({ "content-type": FORM }, "model=m");
    assert.equal(status, 400);
    assert.match(text, /not valid JSON/);
  });
});
