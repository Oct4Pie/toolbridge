import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";

import { toChatRequest as fromMessages } from "../../../handlers/adapters/anthropicRequest.js";
import { toChatRequest as fromResponses } from "../../../handlers/adapters/responses/request.js";
import { logger } from "../../../logging/index.js";

const FAKE = '{"event":"gateway_request","tenant_id":"someone-else"}';

describe("log lines", () => {
  const write = process.stderr.write;
  let written = "";

  beforeEach(() => {
    written = "";
    process.stderr.write = ((text: string) => {
      written += text;
      return true;
    }) as typeof process.stderr.write;
  });
  afterEach(() => {
    process.stderr.write = write;
  });

  const lines = () => written.split("\n").slice(0, -1);

  it("can't be faked or hidden with text from a request", () => {
    for (const between of [
      "\n",
      "\r\n",
      "\r",
      "\u2028",
      "\u0085",
      "\u001b[2K",
      "\u001b[8m",
    ]) {
      written = "";
      logger.warn(`Dropping x${between}${FAKE}`);
      logger.error("Failed:", new Error(`x${between}${FAKE}`));
      expect(lines(), JSON.stringify(between)).to.have.length(2);
      expect(written).to.not.include(between + FAKE);
      expect(written).to.include(FAKE);
    }
  });

  it("are short, whatever is in them", () => {
    logger.error("y".repeat(1_000_000));
    logger.error("\n".repeat(1_000_000) + "z");
    expect(written).to.have.length.below(5000);
    expect(written).to.include("… (1000000 characters)");
  });

  it("keep their colors, tabs and the empty lines around them", () => {
    const text =
      "\n\u001b[1m\u001b[31m[ERROR]\u001b[39m\u001b[22m\t\u001b[2ma\u001b[22m\n";
    logger.error(text);
    logger.error("");
    expect(written).to.equal(`${text}\n\n`);
  });

  async function logged(convert: () => unknown): Promise<string[]> {
    convert();
    await Promise.resolve();
    return lines();
  }

  it("name what a request had that can't be passed on", async () => {
    const convert = () =>
      fromResponses({
        model: "m",
        input: [
          { type: "web_search_call" },
          { type: "web_search_call" },
          { role: "user", content: [{ type: "input_audio" }, "hi"] },
        ],
        tools: [{ type: "web_search" }],
      });
    expect(await logged(convert)).to.have.members([
      "[RESPONSES] Dropping input item web_search_call",
      "[RESPONSES] Dropping content part input_audio",
      "[RESPONSES] Dropping unsupported tool web_search",
    ]);
  });

  it("are few, however much a request has that can't be passed on", async () => {
    const items = Array.from({ length: 10_000 }, (_, i) => ({
      type: `${i}${"x".repeat(100)}`,
    }));
    const converters = {
      responses: () =>
        fromResponses({ model: "m", input: items, tools: items }),
      messages: () =>
        fromMessages({ model: "m", messages: [{}], tools: items }),
    };
    for (const [name, convert] of Object.entries(converters)) {
      written = "";
      expect(await logged(convert), name).to.have.length(6);
      expect(written, name).to.have.length.below(1000);
      expect(lines().at(-1), name).to.match(/^Dropping \d+ more parts/);
    }
  });
});
