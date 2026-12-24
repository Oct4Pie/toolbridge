import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect, runDoctor } from "../../../doctor/doctor.js";
import { probesFor, type Protocol } from "../../../doctor/probes.js";
import { decode } from "../../../doctor/wire.js";

const asSse = (...frames: unknown[]) =>
  frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");

const judge = (protocol: Protocol, stream: boolean, raw: string) =>
  inspect(protocol, probesFor(protocol)[0]!, decode(protocol, stream, raw));

const oslo = { city: "Oslo" };
const text = JSON.stringify(oslo);

const chat = (args: unknown) => {
  const tool_calls = [
    { index: 0, function: { name: "get_weather", arguments: args } },
  ];
  return {
    json: JSON.stringify({
      choices: [{ message: { tool_calls }, finish_reason: "tool_calls" }],
    }),
    sse:
      asSse(
        { choices: [{ delta: { tool_calls } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ) + "data: [DONE]\n\n",
  };
};

const responses = (args: unknown) => {
  const item = { type: "function_call", name: "get_weather", arguments: args };
  const response = { status: "completed", output: [item] };
  return {
    json: JSON.stringify(response),
    sse: asSse(
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    ),
  };
};

const messages = (input: unknown) => {
  const block = { type: "tool_use", name: "get_weather", input };
  return {
    json: JSON.stringify({ content: [block], stop_reason: "tool_use" }),
    sse: asSse(
      { type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" } },
      { type: "message_stop" },
    ),
  };
};

describe("Doctor: how a server encodes arguments", () => {
  const notString = "function arguments are not encoded as a JSON string";
  const notObject = "tool input is a string instead of a JSON object";
  for (const [protocol, build, right, wrong, detail] of [
    ["chat", chat, text, oslo, notString],
    ["responses", responses, text, oslo, notString],
    ["messages", messages, oslo, text, notObject],
  ] as const) {
    for (const mode of ["json", "sse"] as const) {
      it(`${protocol}/${mode} accepts only the type the API defines`, () => {
        const stream = mode === "sse";
        assert.equal(
          judge(protocol, stream, build(right)[mode]).verdict,
          "pass",
        );
        assert.deepEqual(judge(protocol, stream, build(wrong)[mode]), {
          verdict: "server/parser bug",
          detail,
        });
      });
    }
  }

  it("reports object arguments even if an empty string follows them", () => {
    const call = (fn: object) => ({
      choices: [{ delta: { tool_calls: [{ index: 0, function: fn }] } }],
    });
    const raw =
      asSse(
        call({ name: "get_weather", arguments: oslo }),
        call({ arguments: "" }),
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ) + "data: [DONE]\n\n";
    assert.equal(judge("chat", true, raw).detail, notString);
  });

  it("still leaves malformed JSON in a string to the control", () => {
    const { verdict, detail } = judge("chat", false, chat('{"city":').json);
    assert.equal(verdict, undefined);
    assert.equal(detail, "malformed JSON arguments in a structured call");
  });
});

describe("Doctor: the final event of a Responses stream", () => {
  const item = {
    type: "function_call",
    name: "get_weather",
    arguments: text,
  };
  const stream = (response: object) =>
    asSse(
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    );

  for (const [label, output] of [
    ["empty", []],
    ["missing", undefined],
    ["null", null],
    ["complete", [item]],
  ] as const) {
    it(`reads the streamed items once if its output is ${label}`, () => {
      const response = { status: "completed", output };
      assert.equal(judge("responses", true, stream(response)).verdict, "pass");
    });
  }

  it("trusts its output over the streamed items if they differ", () => {
    const output = [{ ...item, arguments: '{"city":"Lima"}' }];
    assert.equal(
      judge("responses", true, stream({ status: "completed", output })).detail,
      "structured arguments or tool shape mismatch",
    );
  });
});

describe("Doctor: errors in the middle of a stream", () => {
  async function verdicts(protocol: Protocol, frame: object) {
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.setHeader("content-type", "text/event-stream");
        res.end(asSse(frame) + "data: [DONE]\n\n");
      });
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const { port } = server.address() as AddressInfo;
      const { results } = await runDoctor({
        url: `http://127.0.0.1:${port}`,
        model: "fixture",
        protocols: [protocol],
      });
      const found = results
        .filter(({ id }) => id.includes("/sse/"))
        .map(({ verdict, detail }) => `${verdict}: ${detail}`);
      assert.equal(found.length, probesFor(protocol).length);
      assert.equal(new Set(found).size, 1);
      return found[0];
    } finally {
      server.close();
    }
  }
  const reported = "server reported an error after HTTP 200";
  const message = "a private detail";

  it("counts a failed generation as a server/parser bug", async () => {
    const bug = `server/parser bug: ${reported}`;
    const error = { message, type: "server_error", code: null };
    const failed = {
      status: "failed",
      error: { message, code: "server_error" },
    };
    assert.equal(await verdicts("chat", { error }), `${bug} (server_error)`);
    assert.equal(
      await verdicts("chat", { error: { ...error, code: 500 } }),
      `${bug} (500)`,
    );
    assert.equal(
      await verdicts("messages", {
        type: "error",
        error: { message, type: "api_error" },
      }),
      `${bug} (api_error)`,
    );
    assert.equal(
      await verdicts("responses", {
        type: "response.failed",
        response: failed,
      }),
      `${bug} (server_error)`,
    );
    assert.equal(
      await verdicts("responses", {
        ...error,
        type: "error",
        code: "bad_tool",
      }),
      `${bug} (bad_tool)`,
    );
  });

  it("stays inconclusive if the server is only busy", async () => {
    for (const [protocol, frame, code] of [
      ["chat", { error: { message, code: 503 } }, "503"],
      ["chat", { error: { message, code: "429" } }, "429"],
      [
        "messages",
        { type: "error", error: { message, type: "overloaded_error" } },
        "overloaded_error",
      ],
      [
        "responses",
        { type: "error", message, code: "rate_limit_exceeded" },
        "rate_limit_exceeded",
      ],
    ] as const) {
      assert.equal(
        await verdicts(protocol, frame),
        `inconclusive: ${reported} (${code})`,
      );
    }
  });

  it("leaves out a code that isn't a plain identifier", async () => {
    for (const error of [message, { message }, { message, code: message }]) {
      assert.equal(
        await verdicts("chat", { error }),
        `server/parser bug: ${reported}`,
      );
    }
  });
});
