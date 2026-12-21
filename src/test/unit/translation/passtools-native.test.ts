import { expect } from "chai";
import { describe, it } from "mocha";

import { PASS_TOOLS } from "../../../config.js";
import { configService } from "../../../services/configService.js";
import { translate } from "../../../translation/index.js";

import type { LLMProvider } from "../../../translation/types/index.js";

const tools = [
  {
    type: "function",
    function: {
      name: "get_weather",
      parameters: { type: "object", properties: { city: { type: "string" } } },
    },
  },
];

async function toBackend(
  from: LLMProvider,
  to: LLMProvider,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const result = await translate({
    from,
    to,
    request: {
      model: "m",
      messages: [{ role: "user", content: "Weather in Paris?" }],
      tools,
      ...extra,
    },
    context: { knownToolNames: ["get_weather"], passTools: true },
  });
  expect(result.success, String(result.error)).to.be.true;
  return result.data as Record<string, unknown>;
}

const systemText = (req: Record<string, unknown>): string =>
  (req["messages"] as Array<{ role: string; content: unknown }>)
    .filter((m) => m.role === "system")
    .map((m) => String(m.content))
    .join("\n");

describe("passTools=true sends native tools", () => {
  for (const from of ["openai", "ollama"] as const) {
    for (const to of ["openai", "ollama"] as const) {
      it(`${from} -> ${to}: tools passed, no XML instructions`, async () => {
        const out = await toBackend(from, to);
        expect(out["tools"]).to.deep.equal(tools);
        expect(systemText(out)).to.not.include("toolbridge_calls");
      });
    }
  }

  it("ollama backend gets no tools for tool_choice none", async () => {
    const out = await toBackend("openai", "ollama", { tool_choice: "none" });
    expect(out).to.not.have.property("tools");
  });
});

describe("shouldPassTools header override", () => {
  it("uses the configured default without a header", () => {
    expect(configService.shouldPassTools({})).to.equal(PASS_TOOLS);
  });

  it("honors true/false/1/0 and ignores other values", () => {
    expect(configService.shouldPassTools({ "x-toolbridge-pass-tools": "true" }))
      .to.be.true;
    expect(configService.shouldPassTools({ "x-toolbridge-pass-tools": "1" })).to
      .be.true;
    expect(
      configService.shouldPassTools({ "x-toolbridge-pass-tools": "FALSE" }),
    ).to.be.false;
    expect(configService.shouldPassTools({ "x-toolbridge-pass-tools": "0" })).to
      .be.false;
    expect(
      configService.shouldPassTools({ "x-toolbridge-pass-tools": "maybe" }),
    ).to.equal(PASS_TOOLS);
  });
});
