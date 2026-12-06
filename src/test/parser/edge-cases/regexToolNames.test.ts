import { expect } from "chai";
import { describe, it } from "mocha";

import {
  attemptPartialToolCallExtraction,
  extractToolCall,
  extractToolCallUnified,
} from "../../../parsers/xml/index.js";
import { detectPotentialToolCall } from "../../../parsers/xml/utils/toolCallDetection.js";

describe("Tool names with regex metacharacters", () => {
  it("does not throw on names that are invalid regex syntax", () => {
    const names = ["c++", "a(b", "x[y", "*star"];
    const text = "some text <c++><q>1</q></c++> more";
    expect(() => extractToolCall(text, names)).to.not.throw();
    expect(() => extractToolCallUnified(text, names)).to.not.throw();
    expect(() =>
      attemptPartialToolCallExtraction(text, names, null),
    ).to.not.throw();
    expect(() => detectPotentialToolCall("<c++>hi</c++", names)).to.not.throw();
  });

  it("does not backtrack catastrophically on a hostile name", () => {
    const names = ["(a+)+$"];
    const text = `hi <${"a".repeat(25)}!`;
    const start = Date.now();
    extractToolCall(text, names);
    attemptPartialToolCallExtraction(text, names, null);
    detectPotentialToolCall(text, names);
    expect(Date.now() - start).to.be.lessThan(200);
  });

  it("treats a dot in a name literally", () => {
    const text = "prefix <getXweather><city>x</city></getXweather>";
    expect(extractToolCall(text, ["get.weather"])).to.equal(null);

    const ok = extractToolCall(
      "prefix <get.weather><city>Paris</city></get.weather>",
      ["get.weather"],
    );
    expect(ok?.name).to.equal("get.weather");
    expect(ok?.arguments).to.deep.equal({ city: "Paris" });
  });
});
