import assert from "node:assert/strict";

import { allowedFields } from "../../gateway/chatFields.js";
import { loadGatewaySettings } from "../../gateway/settings.js";

describe("fields a provider gets", () => {
  const messages = [{ role: "user", content: "hi" }];
  const lookup = { type: "function", function: { name: "lookup" } };

  it("leaves out fields that choose a model, keep the request or cost extra", () => {
    const body = {
      messages,
      tools: [lookup],
      models: ["other"],
      route: "fallback",
      provider: { order: ["other"] },
      plugins: [{ id: "web" }],
      store: true,
      service_tier: "priority",
      web_search_options: {},
    };
    assert.deepEqual(allowedFields(body, []), { messages, tools: [lookup] });
    assert.deepEqual(allowedFields(body, ["store"]), {
      messages,
      tools: [lookup],
      store: true,
    });
  });

  it("refuses the tools of a provider", () => {
    const tool = { type: "provider:other_model", function: { name: "a" } };
    assert.throws(
      () => allowedFields({ messages, tools: [lookup, tool] }, []),
      {
        status: 400,
        message: "Only function and custom tools are supported",
      },
    );
  });

  it("lets the operator allow more fields for a provider", () => {
    const load = (extraFields: unknown) =>
      loadGatewaySettings({
        GATEWAY_DATABASE_URL: "postgres://127.0.0.1/test",
        GATEWAY_REDIS_URL: "redis://127.0.0.1",
        GATEWAY_ROUTES_JSON: JSON.stringify({
          providers: { p: { url: "http://127.0.0.1/", extraFields } },
          models: { demo: ["p"] },
        }),
      }).providers.get("p")?.extraFields;
    assert.deepEqual(load(undefined), []);
    assert.deepEqual(load(["service_tier"]), ["service_tier"]);
    for (const invalid of ["service_tier", [1], {}]) {
      assert.throws(() => load(invalid), /Invalid extraFields for provider p/);
    }
  });
});
