import assert from "node:assert/strict";
import { detail, home } from "../../../doctor/view.js";
import type { Verdict } from "../../../doctor/doctor.js";
import type { PublicRun } from "../../../doctor/store.js";

function run(
  version: string,
  verdict: Verdict,
  profile = "Test macOS profile",
): PublicRun {
  return {
    id: (version + verdict[0]).padEnd(64, "0"),
    origin: "reference",
    report: {
      suite: "doctor/1",
      model: "test-model",
      startedAt: "2026-01-01T00:00:00.000Z",
      runtime: {
        server: "llama.cpp",
        version,
        quant: "Q4_K_M",
        weightsHash: "a".repeat(64),
        templateHash: "b".repeat(64),
        profile,
      },
      results: [
        {
          id: "chat/json/required",
          verdict,
          detail: "Fixture observation",
          control: "unneeded",
          ms: 5,
        },
      ],
    },
  };
}

describe("Doctor matrix history", () => {
  it("highlights a pass-to-fail transition and links the last passing version", () => {
    const earlier = run("b99", "pass");
    const later = run("b100", "server/parser bug");
    const all = [earlier, later];
    assert.match(home(all, null, null), /1 regression/);
    const page = detail(later, all, "http://localhost");
    assert.match(page, /Compared with.*b99/);
    assert.match(page, /Last good/);
    assert.match(page, /2 runs/);
  });

  it("surfaces newly passing checks when a later release fixes a failure", () => {
    const earlier = run("b99", "server/parser bug");
    const later = run("b100", "pass");
    assert.match(home([earlier, later], null, null), /\+1 passing/);
  });

  it("keeps different runtime profiles and inconclusive outcomes out of regression counts", () => {
    const earlier = run("b99", "pass");
    const mixed = run("b101", "server/parser bug", "Different flags");
    const unclear = run("b100", "inconclusive");
    assert.doesNotMatch(
      home([earlier, mixed, unclear], null, null),
      />1 regression</,
    );
  });
});
