import { expect } from "chai";
import { describe, it } from "mocha";

import { toMessage } from "../../../handlers/adapters/anthropicResponse.js";
import { MessageStream } from "../../../handlers/adapters/anthropicStream.js";
import { fromChatCompletion } from "../../../handlers/adapters/responses/complete.js";
import { newContext } from "../../../handlers/adapters/responses/response.js";
import { ResponsesStream } from "../../../handlers/adapters/responses/stream.js";

type Data = Record<string, any>;

const INPUT_ESTIMATE = 18;

function dataOf(sent: string): Data[] {
  return sent
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as Data);
}

/** What a backend sends for a reply, whole and in pieces. */
function chat(message: Data, finish: string, usage?: Data) {
  return {
    whole: { choices: [{ message, finish_reason: finish }], usage },
    pieces: [
      { choices: [{ index: 0, delta: message }] },
      { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
      ...(usage ? [{ choices: [], usage }] : []),
    ],
  };
}

type Chat = ReturnType<typeof chat>;

/** The text, stop reason and tokens on `/v1/messages`. */
const messages = {
  whole({ whole }: Chat): Data {
    const message: Data = toMessage(whole, "m", INPUT_ESTIMATE);
    return {
      text: message["content"].map((block: Data) => block["text"]).join(""),
      stop: message["stop_reason"],
      tokens: [
        message["usage"].input_tokens,
        message["usage"].output_tokens,
      ] as unknown,
    };
  },
  streamed({ pieces }: Chat): Data {
    let sent = "";
    const sink = {
      open: () => undefined,
      send: (text: string) => (sent += text),
    };
    const stream = new MessageStream(sink, "m", INPUT_ESTIMATE);
    pieces.forEach((piece) => stream.chunk(piece));
    stream.end();
    const events = dataOf(sent);
    const end = events.find(({ type }) => type === "message_delta");
    return {
      text: events.map(({ delta }) => delta?.text ?? "").join(""),
      stop: end?.["delta"].stop_reason,
      tokens: [end?.["usage"].input_tokens, end?.["usage"].output_tokens],
    };
  },
};

function streamedEvents(pieces: Data[]): Data[] {
  let sent = "";
  const stream = new ResponsesStream(newContext({ model: "m" }, new Map()), {
    send: (text) => {
      sent += text;
      return true;
    },
    sendJson: () => undefined,
    end: () => undefined,
  });
  pieces.forEach((piece) => stream.chunk(piece));
  stream.done();
  return dataOf(sent);
}

/** The status and output on `/v1/responses`. */
const responses = {
  whole: ({ whole }: Chat): Data =>
    fromChatCompletion(newContext({ model: "m" }, new Map()), whole),
  streamed: ({ pieces }: Chat): Data =>
    streamedEvents(pieces).at(-1)?.["response"],
};

for (const mode of ["whole", "streamed"] as const) {
  describe(`${mode} replies`, () => {
    const text = (value: string) => ({ type: "text", text: value });
    const kinds: Array<[string, Data, string]> = [
      ["a refusal", { content: null, refusal: "I can't." }, "refusal"],
      [
        "a refusal in a list",
        { content: [{ type: "refusal", refusal: "I can't." }] },
        "refusal",
      ],
      ["a list", { content: [text("I "), text("can't.")] }, "output_text"],
      ["text", { content: "I can't.", refusal: null }, "output_text"],
    ];

    for (const [name, message, type] of kinds) {
      it(`passes on ${name} to /v1/messages`, () => {
        expect(messages[mode](chat(message, "stop"))).to.include({
          text: "I can't.",
          stop: "end_turn",
        });
      });

      it(`passes on ${name} to /v1/responses`, () => {
        const { output } = responses[mode](chat(message, "stop"));
        expect(output).to.have.length(1);
        const [part, ...rest] = output[0].content;
        expect(rest).to.deep.equal([]);
        expect(part.type).to.equal(type);
        expect(part.text ?? part.refusal).to.equal("I can't.");
      });
    }

    const zeros = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    for (const [name, usage] of [
      ["no", undefined],
      ["0", zeros],
    ] as const) {
      it(`estimates the tokens on /v1/messages if the backend sends ${name} usage`, () => {
        const reply = chat({ content: "x".repeat(40) }, "stop", usage);
        expect(messages[mode](reply)["tokens"]).to.deep.equal([18, 10]);
      });
    }

    it("counts calls in the estimate", () => {
      const call = {
        index: 0,
        id: "c1",
        function: { name: "read", arguments: `{"path":"${"x".repeat(25)}"}` },
      };
      const reply = chat({ content: null, tool_calls: [call] }, "tool_calls");
      expect(messages[mode](reply)["tokens"]).to.deep.equal([18, 10]);
    });

    it("keeps the tokens the backend counted", () => {
      const usage = { prompt_tokens: 5, completion_tokens: 7 };
      const reply = chat({ content: "x".repeat(40) }, "stop", usage);
      expect(messages[mode](reply)["tokens"]).to.deep.equal([5, 7]);
    });

    const call = (index: number, args: string) => ({
      index,
      id: `c${index}`,
      function: { name: "read", arguments: args },
    });
    const statuses = (reply: Chat): string[] => {
      const { status, output } = responses[mode](reply);
      return [status, ...output.map((item: Data) => item["status"])];
    };

    it("marks only the last item on /v1/responses as cut off", () => {
      expect(statuses(chat({ content: "It is" }, "length"))).to.deep.equal([
        "incomplete",
        "incomplete",
      ]);
      const calls = [call(0, '{"path":"a"}'), call(1, '{"pa')];
      expect(
        statuses(chat({ content: "Sure.", tool_calls: calls }, "length")),
      ).to.deep.equal(["incomplete", "completed", "completed", "incomplete"]);
    });

    it("marks every item of a finished reply as completed", () => {
      expect(
        statuses(
          chat({ content: "Sure.", tool_calls: [call(0, "{}")] }, "tool_calls"),
        ),
      ).to.deep.equal(["completed", "completed", "completed"]);
    });
  });
}

describe("streamed /v1/responses events", () => {
  it("sends a refusal piece by piece", () => {
    const events = streamedEvents([
      { choices: [{ index: 0, delta: { refusal: "I " } }] },
      { choices: [{ index: 0, delta: { refusal: "can't." } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]);
    expect(events.map(({ type }) => type)).to.deep.equal([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.refusal.delta",
      "response.refusal.delta",
      "response.refusal.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);
    expect(events[4]).to.include({ delta: "I ", content_index: 0 });
    expect(events[6]).to.include({ refusal: "I can't." });
    expect(events[8]?.["item"]).to.deep.include({
      status: "completed",
      content: [{ type: "refusal", refusal: "I can't." }],
    });
  });

  it("marks what a failed stream left behind as incomplete", () => {
    const events = streamedEvents([
      { choices: [{ index: 0, delta: { content: "It is" } }] },
    ]);
    expect(events.at(-1)?.["type"]).to.equal("response.failed");
    const done = events.find(
      ({ type }) => type === "response.output_item.done",
    );
    expect(done?.["item"].status).to.equal("incomplete");
  });
});
