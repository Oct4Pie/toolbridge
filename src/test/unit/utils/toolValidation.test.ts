import { expect } from "chai";
import { describe, it } from "mocha";

import { validateTools } from "../../../utils/toolValidation.js";

const tool = (name: unknown): unknown => ({
  type: "function",
  function: { name, parameters: {} },
});

describe("validateTools", () => {
  it("accepts missing tools and common names", () => {
    expect(validateTools(undefined)).to.equal(null);
    expect(
      validateTools([
        tool("get_weather"),
        tool("mcp__fs__read-file"),
        tool("ns.tool:v1"),
      ]),
    ).to.equal(null);
  });

  it("rejects regex metacharacters and markup", () => {
    for (const name of ["(a+)+$", "x|y", "a b", "<tool>", "", 42]) {
      expect(validateTools([tool(name)]), String(name)).to.be.a("string");
    }
  });

  it("accepts custom tools only where they are supported", () => {
    const custom = { type: "custom", custom: { name: "patch" } };
    expect(validateTools([custom], true)).to.equal(null);
    expect(validateTools([tool("a"), custom])).to.match(/OpenAI endpoints/);
  });

  it("rejects non-arrays and oversized lists", () => {
    expect(validateTools({})).to.be.a("string");
    expect(
      validateTools(Array.from({ length: 257 }, (_, i) => tool(`t${i}`))),
    ).to.be.a("string");
  });
});
