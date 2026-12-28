import { expect } from "chai";
import { describe, it } from "mocha";

import { translate } from "../../../translation/index.js";

const tools = [
  {
    type: "function",
    function: {
      name: "get_weather",
      parameters: { type: "object", properties: { city: { type: "string" } } },
    },
  },
];

const reinjection = {
  enabled: true,
  messageCount: 4,
  tokenCount: 3000,
  type: "system" as const,
};

function conversation(turns: number): Array<{ role: string; content: string }> {
  const messages: Array<{ role: string; content: string }> = [];
  for (let i = 0; i < turns; i++) {
    messages.push(
      { role: "user", content: `question ${i}` },
      { role: "assistant", content: `answer ${i}` },
    );
  }
  messages.push({ role: "user", content: "last question" });
  return messages;
}

async function translateMessages(
  messages: Array<{ role: string; content: string }>,
  options: {
    enabled?: boolean;
    toolChoice?: string;
    type?: "system" | "user";
  } = {},
): Promise<Array<{ role: string; content: string }>> {
  const result = await translate({
    from: "openai",
    to: "openai",
    request: {
      model: "m",
      messages,
      tools,
      ...(options.toolChoice ? { tool_choice: options.toolChoice } : {}),
    },
    context: {
      passTools: false,
      toolReinjection: {
        ...reinjection,
        enabled: options.enabled ?? true,
        type: options.type ?? "system",
      },
    },
  });
  expect(result.success, String(result.error)).to.be.true;
  return (result.data as { messages: Array<{ role: string; content: string }> })
    .messages;
}

const reminders = (messages: Array<{ content: string }>): number =>
  messages.filter((m) => m.content.startsWith("REMINDER: Tools available"))
    .length;

describe("tool reinjection", () => {
  it("adds nothing to short conversations", async () => {
    expect(reminders(await translateMessages(conversation(1)))).to.equal(0);
  });

  it("puts one reminder just before the latest message in long conversations", async () => {
    const out = await translateMessages(conversation(3));
    expect(reminders(out)).to.equal(1);
    expect(out[out.length - 2]?.role).to.equal("system");
    expect(out[out.length - 2]?.content).to.include("get_weather");
    expect(out[out.length - 1]?.content).to.equal("last question");
  });

  it("keeps the results of parallel calls together", async () => {
    const calls = ["Oslo", "Rome", "Lima"].map((city, i) => ({
      id: `call_${i}`,
      type: "function",
      function: { name: "get_weather", arguments: JSON.stringify({ city }) },
    }));
    const results = calls.map(({ id }) => ({
      role: "tool",
      tool_call_id: id,
      content: `result of ${id}`,
    }));
    for (const count of [1, 3]) {
      const out = await translateMessages([
        ...conversation(3),
        {
          role: "assistant",
          content: "",
          tool_calls: calls.slice(0, count),
        } as { role: string; content: string },
        ...results.slice(0, count),
      ]);
      expect(reminders(out)).to.equal(1);
      expect(out.slice(-3).map(({ role }) => role)).to.deep.equal([
        "assistant",
        "system",
        "user",
      ]);
      expect(out.at(-1)?.content.match(/result of call_\d/g)).to.deep.equal(
        results.slice(0, count).map(({ content }) => content),
      );
    }
  });

  it("uses the configured role", async () => {
    const out = await translateMessages(conversation(3), { type: "user" });
    expect(out[out.length - 2]?.role).to.equal("user");
  });

  it("does nothing when disabled or tool_choice is none", async () => {
    expect(
      reminders(await translateMessages(conversation(3), { enabled: false })),
    ).to.equal(0);
    expect(
      reminders(
        await translateMessages(conversation(3), { toolChoice: "none" }),
      ),
    ).to.equal(0);
  });
});
