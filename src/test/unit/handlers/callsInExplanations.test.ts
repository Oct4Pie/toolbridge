import assert from "node:assert/strict";

import { streamedCalls } from "../../utils/toolCalls.js";

const tools = ["get_time", "get_weather"];
const paris = { name: "get_weather", arguments: { city: "Paris" } };
const utc = { name: "get_time", arguments: { zone: "UTC" } };
const call = 'get_weather({"city":"Paris"})';

const readIn = (size: number) => (reply: string) =>
  streamedCalls(reply, size, tools);

const ways = [
  ["in pieces", readIn(4)],
  ["whole", readIn(10_000)],
] as const;

describe("A call written as name({...})", () => {
  for (const [name, read] of ways) {
    describe(name, () => {
      for (const reply of [
        `You can call \`${call}\` for that.`,
        `You can call it like this:\n\n\`\`\`python\n${call}\n\`\`\``,
        `${call} returns the weather in Paris.`,
        `I called ${call} earlier.`,
        `<b>Example:</b> ${call}`,
        `The <get_weather> tool takes a city, as in ${call}.`,
        `forget_weather({"city":"Paris"})`,
        `Put calls in <toolbridge_calls>, such as ${call}.`,
        `<toolbridge_calls><get_time><zone>${call}`,
      ]) {
        it(`is text in ${JSON.stringify(reply)}`, () => {
          assert.deepEqual(read(reply), []);
        });
      }

      it("is a call in the wrapper", () => {
        const wrapped = (content: string): string =>
          `<toolbridge_calls>\n${content}\n</toolbridge_calls>`;
        assert.deepEqual(read(wrapped(call)), [paris]);
        assert.deepEqual(read(wrapped(`${call}\nget_time({"zone":"UTC"})`)), [
          paris,
          utc,
        ]);
        assert.deepEqual(read(`Sure. <toolbridge_calls>\n${call}\n`), [paris]);
      });

      it("is a call if it is the whole reply", () => {
        for (const reply of [
          call,
          `\n${call};\n`,
          `\`${call}\``,
          `\`\`\`python\n${call}\n\`\`\``,
          `<think>Weather, then.</think>${call}`,
          'get_weather {"city":"Paris"}',
          "get_weather({city: 'Paris'})",
        ]) {
          assert.deepEqual(read(reply), [paris], reply);
        }
        const two = `${call}\nget_time({"zone":"UTC"})`;
        assert.deepEqual(read(two), [paris, utc]);
      });
    });
  }

  it("keeps valid JSON as it is written", () => {
    const args = { note: "it's at 10:30", url: "https://a.b/c" };
    assert.deepEqual(readIn(4)(`get_time(${JSON.stringify(args)})`), [
      { name: "get_time", arguments: args },
    ]);
  });
});
