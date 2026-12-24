import { expect } from "chai";

import { MessageStream } from "../../../handlers/adapters/anthropicStream.js";

type Piece = Record<string, unknown> | string;

const start = (
  index: number,
  name: string,
  args = "",
  id = `call_${name}`,
) => ({
  index,
  id,
  type: "function",
  function: { name, arguments: args },
});
const more = (index: number, args: string) => ({
  index,
  function: { arguments: args },
});

/** Reads the events as a client does, which has one block open at a time. */
function read(sent: string) {
  const blocks: { name: string; id?: string; content: string }[] = [];
  let open = false;
  for (const line of sent.split("\n")) {
    if (!line.startsWith("data: ")) {
      continue;
    }
    const event = JSON.parse(line.slice(6));
    if (event.type === "content_block_start") {
      expect(open, "a block started inside another").to.equal(false);
      expect(event.index).to.equal(blocks.length);
      open = true;
      const { name = "text", id } = event.content_block;
      blocks.push({ name, id, content: "" });
    } else if (event.type === "content_block_delta") {
      expect(open && event.index === blocks.length - 1).to.equal(true);
      const block = blocks.at(-1);
      if (block) {
        block.content += event.delta.text ?? event.delta.partial_json;
      }
    } else if (event.type === "content_block_stop") {
      expect(open && event.index === blocks.length - 1).to.equal(true);
      open = false;
    }
  }
  return {
    open,
    ids: blocks.map(({ id }) => id),
    blocks: blocks.map(({ name, content }) => [name, content]),
  };
}

function stream() {
  let sent = "";
  const messages = new MessageStream(
    { open: () => undefined, send: (text) => (sent += text) },
    "m",
    1,
  );
  return {
    push(...pieces: Piece[]) {
      const calls = pieces.filter((piece) => typeof piece !== "string");
      const text = pieces.filter((piece) => typeof piece === "string").join("");
      const delta = {
        ...(text && { content: text }),
        ...(calls.length > 0 && { tool_calls: calls }),
      };
      messages.chunk({ choices: [{ index: 0, delta, finish_reason: null }] });
    },
    end() {
      messages.chunk({
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      });
      messages.end();
      expect(sent).to.include('"stop_reason":"tool_use"');
      expect(read(sent).open).to.equal(false);
    },
    get sent() {
      return read(sent);
    },
  };
}

function reply(chunks: Piece[][]) {
  const out = stream();
  chunks.forEach((chunk) => out.push(...chunk));
  out.end();
  return out.sent;
}

describe("Parallel calls on /v1/messages whose pieces are mixed", () => {
  const expected = [
    ["a", '{"x":"1"}'],
    ["b", '{"y":"2"}'],
  ];

  it("keeps the calls whole when their pieces take turns", () => {
    const { blocks, ids } = reply([
      [start(0, "a")],
      [start(1, "b")],
      [more(0, '{"x":')],
      [more(1, '{"y":')],
      [more(0, '"1"}')],
      [more(1, '"2"}')],
    ]);
    expect(blocks).to.deep.equal(expected);
    expect(ids).to.deep.equal(["call_a", "call_b"]);
  });

  it("keeps the calls whole when one chunk has a piece of each", () => {
    const { blocks } = reply([
      [start(0, "a"), start(1, "b")],
      [more(0, '{"x":"1"}'), more(1, '{"y":"2"}')],
    ]);
    expect(blocks).to.deep.equal(expected);
  });

  it("keeps the order of the calls when a later one is finished first", () => {
    const { blocks } = reply([
      [start(0, "a", '{"x":')],
      [start(1, "b", '{"y":"2"}')],
      [more(0, '"1"}')],
    ]);
    expect(blocks).to.deep.equal(expected);
  });

  it("isn't misled by a brace inside a string", () => {
    const { blocks } = reply([
      [start(0, "a", '{"x":"{}')],
      [start(1, "b", '{"y":"2"}')],
      [more(0, '"}')],
    ]);
    expect(blocks).to.deep.equal([["a", '{"x":"{}"}'], expected[1]]);
  });

  it("gives the same calls for any order of the pieces", () => {
    const calls = [0, 1, 2].map((n) => {
      const args = JSON.stringify({ text: `}{"${n}`, list: [{ n }, {}] });
      return { name: `tool${n}`, args, pieces: args.match(/.{1,4}/g) ?? [] };
    });
    let seed = 7;
    const random = (max: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % max;
    };
    for (let round = 0; round < 200; round++) {
      const chunks = calls.map(({ name }, index) => [start(index, name)]);
      const left = calls.map(({ pieces }) => [...pieces]);
      while (left.some((pieces) => pieces.length > 0)) {
        const index = random(left.length);
        const piece = left[index]?.shift();
        if (piece !== undefined) {
          chunks.push([more(index, piece) as ReturnType<typeof start>]);
        }
      }
      expect(reply(chunks).blocks).to.deep.equal(
        calls.map(({ name, args }) => [name, args]),
      );
    }
  });

  it("still sends calls that come one after another piece by piece", () => {
    const out = stream();
    out.push(start(0, "a"));
    out.push(more(0, '{"x":'));
    expect(out.sent.blocks).to.deep.equal([["a", '{"x":']]);
    out.push(more(0, '"1"}'));
    out.push(start(1, "b"));
    out.push(more(1, '{"y":'));
    expect(out.sent.blocks).to.deep.equal([expected[0], ["b", '{"y":']]);
    out.push(more(1, '"2"}'));
    out.end();
    expect(out.sent.blocks).to.deep.equal(expected);
  });

  it("sends a call without arguments, and one that is cut off", () => {
    const { blocks } = reply([
      [start(0, "a")],
      [start(1, "b", '{"y":')],
      [start(2, "c", "{}")],
    ]);
    expect(blocks).to.deep.equal([
      ["a", ""],
      ["b", '{"y":'],
      ["c", "{}"],
    ]);
  });

  it("keeps text around and between the pieces", () => {
    const { blocks } = reply([
      ["Let me "],
      ["look."],
      [start(0, "a", '{"x":')],
      ["And "],
      ["then."],
      [more(0, '"1"}')],
      [start(1, "b", '{"y":"2"}')],
    ]);
    expect(blocks).to.deep.equal([
      ["text", "Let me look."],
      expected[0],
      ["text", "And then."],
      expected[1],
    ]);
  });

  for (const [between, extra] of [
    ["", []],
    [" with text in between", [["and"]]],
  ] as const) {
    it(`separates calls that all have index 0${between}`, () => {
      const { blocks, ids } = reply([
        [start(0, "a", '{"x":"1"}')],
        ...extra.map((chunk) => [...chunk]),
        [start(0, "b", '{"y":"2"}')],
      ]);
      expect(blocks.filter(([name]) => name !== "text")).to.deep.equal(
        expected,
      );
      expect(ids.filter(Boolean)).to.deep.equal(["call_a", "call_b"]);
    });
  }

  it("keeps one call when each piece repeats its name or has a new id", () => {
    const { blocks } = reply([
      [start(0, "a", '{"x":')],
      [start(0, "a", '"1"}')],
      [{ ...more(1, '{"y":'), ...start(1, "b", '{"y":') }],
      [{ ...more(1, '"2"}'), id: "call_other" }],
    ]);
    expect(blocks).to.deep.equal(expected);
  });
});
