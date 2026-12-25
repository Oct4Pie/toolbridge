import assert from "node:assert/strict";

import { after, before, describe, it } from "mocha";

import {
  startProxy,
  USAGE,
  type BackendMode,
  type Proxy,
  type Reply,
} from "./backend.js";
import { ask, CLIENTS, type Outcome } from "./clients.js";
import { REPLIES, TOOLS } from "./replies.js";

const expected = ({ text = "", calls = [], cutOff }: Reply): Outcome => ({
  text,
  calls,
  end: cutOff ? "cut off" : calls.length > 0 ? "calls" : "done",
  usage: USAGE,
});

for (const backend of ["openai", "ollama"] satisfies BackendMode[]) {
  describe(`Every client with an ${backend} backend gets`, function () {
    this.timeout(20_000);
    let proxy: Proxy;

    before(async () => {
      proxy = await startProxy(backend, new Map(Object.entries(REPLIES)));
    });
    after(() => proxy.stop());

    for (const [name, reply] of Object.entries(REPLIES)) {
      for (const client of CLIENTS) {
        it(`${name}, on ${client.path}`, async () => {
          for (const native of [true, false]) {
            for (const stream of [false, true]) {
              const got = await ask(proxy.base, client, {
                model: name,
                tools: TOOLS,
                stream,
                native,
              });
              const how = `${stream ? "streamed" : "whole"}, passTools ${native}`;
              assert.deepEqual({ how, ...got }, { how, ...expected(reply) });
            }
          }
        });
      }
    }
  });
}
