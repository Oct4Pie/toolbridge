import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { endpoint, runDoctor } from "../../../doctor/doctor.js";

describe("Doctor HTTP attribution", () => {
  it("accepts an origin or /v1 base without duplicating the version", () => {
    assert.equal(
      endpoint("http://127.0.0.1:5555/inference/v1/", "/models").pathname,
      "/inference/v1/models",
    );
    assert.throws(() => endpoint("http://u:p@localhost/", "/models"));
  });

  it("distinguishes a matching control, a repeated wrong call and missing evidence", async () => {
    async function respond(req: IncomingMessage, res: ServerResponse) {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") {
        res.end('{"data":[{"id":"fixture-model"}]}');
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const request = JSON.parse(Buffer.concat(chunks).toString());
      const prompt = request.messages[0].content as string;
      if (request.stream) {
        res.writeHead(404);
        res.end("{}");
      } else if (prompt.startsWith("Call get_weather")) {
        const call = { name: "get_weather", arguments: { city: "Oslo" } };
        const message = request.tools
          ? {
              tool_calls: [
                { function: { ...call, arguments: '{"city":oops}' } },
              ],
            }
          : { content: JSON.stringify([call]) };
        res.end(
          JSON.stringify({
            choices: [
              { message, finish_reason: request.tools ? "tool_calls" : "stop" },
            ],
          }),
        );
      } else if (prompt.startsWith("Call plan_route")) {
        const wrong = {
          name: "plan_route",
          arguments: { route: { stops: ["Rome"], express: false } },
        };
        const message = request.tools
          ? {
              tool_calls: [
                {
                  function: {
                    ...wrong,
                    arguments: JSON.stringify(wrong.arguments),
                  },
                },
              ],
            }
          : { content: JSON.stringify([wrong]) };
        res.end(
          JSON.stringify({
            choices: [
              { message, finish_reason: request.tools ? "tool_calls" : "stop" },
            ],
          }),
        );
      } else {
        res.end(
          '{"choices":[{"message":{"content":""},"finish_reason":"stop"}]}',
        );
      }
    }
    const server = createServer((req, res) => {
      respond(req, res).catch((error) => res.destroy(error));
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const port = (server.address() as AddressInfo).port;
      const report = await runDoctor({
        url: `http://127.0.0.1:${port}`,
        protocols: ["chat"],
      });
      assert.equal(report.model, "fixture-model");
      const result = (id: string) =>
        report.results.find((item) => item.id === id);
      assert.equal(result("chat/json/required")?.verdict, "server/parser bug");
      assert.equal(result("chat/json/required")?.control, "pass");
      assert.equal(result("chat/json/nested")?.verdict, "model failure");
      assert.equal(result("chat/json/parallel")?.verdict, "inconclusive");
      assert.equal(result("chat/sse/required")?.verdict, "unsupported");
    } finally {
      server.close();
    }
  });
});
