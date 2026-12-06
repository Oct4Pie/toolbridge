import assert from "node:assert/strict";

import { CircuitBreaker, type BreakerState } from "../../gateway/breaker.js";
import { loadGatewaySettings } from "../../gateway/settings.js";
import { usageDays } from "../../gateway/usage.js";

describe("gateway policy boundaries", () => {
  it("requires consecutive failures and gives a cancelled half-open probe a fresh cooldown", () => {
    let now = 0;
    const states: BreakerState[] = [];
    const breaker = new CircuitBreaker(
      2,
      100,
      (state) => states.push(state),
      () => now,
    );
    function permit() {
      const complete = breaker.acquire();
      assert.ok(complete);
      return complete;
    }
    const first = permit();
    first("failure");
    first("failure");
    permit()("success");
    permit()("cancelled");
    permit()("failure");
    permit()("failure");
    now = 99;
    assert.equal(breaker.acquire(), undefined);
    now = 100;
    permit()("cancelled");
    now = 199;
    assert.equal(breaker.acquire(), undefined);
    now = 200;
    permit()("failure");
    now = 299;
    assert.equal(breaker.acquire(), undefined);
    now = 300;
    permit()("success");
    assert.deepEqual(states, [
      "closed",
      "open",
      "half_open",
      "open",
      "half_open",
      "open",
      "half_open",
      "closed",
    ]);
  });

  it("enforces a 31-day inclusive window across a UTC year boundary", () => {
    const days = usageDays("2025-12-15", "2026-01-14");
    assert.equal(days.length, 31);
    assert.equal(days[16], "2025-12-31");
    assert.equal(days[17], "2026-01-01");
    assert.equal(new Set(days).size, days.length);
    assert.throws(() => usageDays("2025-12-15", "2026-01-15"), RangeError);
    assert.throws(() => usageDays("2026-01-01", "2025-12-31"), RangeError);
    assert.deepEqual(
      usageDays(undefined, undefined, Date.parse("2026-01-01T23:00:00-08:00")),
      ["2026-01-02"],
    );
  });

  const provider = { url: "http://127.0.0.1:3100/v1/chat/completions" };
  const models = { demo: ["primary"] };
  const env = {
    GATEWAY_DATABASE_URL: "postgres://127.0.0.1/test",
    GATEWAY_REDIS_URL: "redis://127.0.0.1",
  };
  function settings(providers: object, routes: object, more = {}) {
    return loadGatewaySettings({
      ...env,
      ...more,
      GATEWAY_ROUTES_JSON: JSON.stringify({ providers, models: routes }),
    });
  }
  it("rejects incomplete or ambiguous routes and absent provider credentials at startup", () => {
    assert.throws(
      () => settings({ primary: provider }, { demo: ["missing"] }),
      /Invalid or duplicate target/,
    );
    assert.throws(
      () =>
        settings(
          { primary: provider },
          { demo: ["primary", { provider: "primary", model: "alt" }] },
        ),
      /Invalid or duplicate target/,
    );
    assert.throws(
      () =>
        settings(
          { primary: { ...provider, apiKeyEnv: "ROUTE_TEST_KEY" } },
          models,
        ),
      /Set ROUTE_TEST_KEY/,
    );
    assert.throws(
      () => settings({ primary: provider }, { demo: [] }),
      /1–8 provider targets/,
    );
  });

  it("rejects URL credentials and invalid timing and completion bounds", () => {
    const providers = { primary: provider };
    assert.throws(
      () =>
        settings(
          { primary: { url: "http://fixture:fixture@127.0.0.1/" } },
          models,
        ),
      /without credentials/,
    );
    assert.throws(
      () => settings({ primary: { ...provider, streamIdleMs: 9 } }, models),
      /streamIdleMs/,
    );
    assert.throws(
      () =>
        settings(providers, models, {
          GATEWAY_MAX_COMPLETION_TOKENS: "8",
          GATEWAY_DEFAULT_COMPLETION_TOKENS: "9",
        }),
      /default completion tokens/,
    );
    assert.equal(
      settings(providers, models, { GATEWAY_MAX_COMPLETION_TOKENS: "8" })
        .defaultCompletionTokens,
      8,
    );
  });
});
