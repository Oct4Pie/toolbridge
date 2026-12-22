import assert from "node:assert/strict";
import { Readable } from "node:stream";

import axios, { AxiosError, AxiosHeaders } from "axios";

import { backendService } from "../../../services/backendService.js";

describe("legacy backend retry cleanup", () => {
  it("destroys a rejected response stream before retrying", async () => {
    const failure = new Readable({ read() {} });
    const success = Readable.from(["ok"]);
    const adapter = axios.defaults.adapter;
    let attempts = 0;
    try {
      axios.defaults.adapter = async (config) => {
        attempts++;
        if (attempts === 1) {
          const response = {
            config,
            data: failure,
            headers: { "retry-after": "0" },
            status: 503,
            statusText: "Unavailable",
          };
          throw new AxiosError(
            "Unavailable",
            undefined,
            config,
            undefined,
            response,
          );
        }
        assert.equal(failure.destroyed, true);
        return {
          config,
          data: success,
          headers: new AxiosHeaders(),
          status: 200,
          statusText: "OK",
        };
      };
      assert.equal(
        await backendService.sendRequest({}, true, "openai", "openai"),
        success,
      );
      assert.equal(attempts, 2);
    } finally {
      if (adapter) {
        axios.defaults.adapter = adapter;
      } else {
        delete axios.defaults.adapter;
      }
      failure.destroy();
      success.destroy();
    }
  });
});

describe("legacy backend error message", () => {
  async function refusal(payload: Record<string, unknown>): Promise<Error> {
    const adapter = axios.defaults.adapter;
    try {
      axios.defaults.adapter = async (config) => {
        throw new AxiosError("Not Found", undefined, config, undefined, {
          config,
          data: { error: { message: "model not found" } },
          headers: {},
          status: 404,
          statusText: "Not Found",
        });
      };
      await backendService.sendRequest(payload, false, "openai", "openai");
    } catch (error: unknown) {
      return error as Error;
    } finally {
      if (adapter) {
        axios.defaults.adapter = adapter;
      } else {
        delete axios.defaults.adapter;
      }
    }
    throw new Error("sendRequest did not fail");
  }

  it("names the model the backend refused", async () => {
    const error = await refusal({ model: "Qwen/Qwen3-8B", messages: [] });
    assert.match(error.message, /request for Qwen\/Qwen3-8B failed/);
    assert.match(error.message, /Status 404: model not found/);
  });

  it("keeps the message unchanged when the request has no model", async () => {
    const error = await refusal({ messages: [] });
    assert.match(error.message, /^Backend OPENAI request failed\. Status 404/);
  });
});
