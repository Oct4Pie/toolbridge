import assert from "node:assert/strict";

import { describe, it } from "mocha";

import { toMessage } from "../../../handlers/adapters/anthropicResponse.js";
import { MessageStream } from "../../../handlers/adapters/anthropicStream.js";

type Usage = Record<string, unknown>;

const ESTIMATE = 5;

function whole(usage?: Usage): unknown {
  const message = { role: "assistant", content: "Hello there" };
  const choices = [{ index: 0, message, finish_reason: "stop" }];
  return toMessage({ choices, usage }, "m", ESTIMATE)["usage"];
}

function streamed(usage?: Usage): unknown {
  let text = "";
  const send = (part: string): void => {
    text += part;
  };
  const stream = new MessageStream({ open: () => {}, send }, "m", ESTIMATE);
  const delta = { content: "Hello there" };
  stream.chunk({ choices: [{ index: 0, delta, finish_reason: "stop" }] });
  if (usage) {
    stream.chunk({ choices: [], usage });
  }
  stream.end();
  const events = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
  return events.find((event) => event.type === "message_delta").usage;
}

const counted = (input: number, cached: number): Usage => ({
  input_tokens: input,
  output_tokens: 3,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: cached,
});

describe("Cached tokens on /v1/messages", () => {
  const base = { prompt_tokens: 5000, completion_tokens: 3 };
  const cases: [string, Usage, Usage][] = [
    [
      "reports them, and leaves them out of input_tokens",
      { ...base, prompt_tokens_details: { cached_tokens: 4000 } },
      counted(1000, 4000),
    ],
    [
      "reports none when the backend has none",
      { ...base, prompt_tokens_details: { cached_tokens: 0 } },
      counted(5000, 0),
    ],
    [
      "reports none when the backend doesn't say",
      { ...base, prompt_tokens_details: null },
      counted(5000, 0),
    ],
    [
      "never counts more than the whole prompt",
      { ...base, prompt_tokens_details: { cached_tokens: 9000 } },
      counted(0, 5000),
    ],
    [
      "ignores them without a count of the prompt",
      { completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4000 } },
      counted(ESTIMATE, 0),
    ],
  ];
  for (const [name, usage, expected] of cases) {
    it(name, () => {
      assert.deepEqual(whole(usage), expected);
      assert.deepEqual(streamed(usage), expected);
    });
  }
});
